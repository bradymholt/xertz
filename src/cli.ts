import { Builder } from "./builder";
import * as path from "path";
import * as fse from "fs-extra";
import * as chokidar from "chokidar";
import { execSync } from "child_process";
import express = require("express");
import currentPackageInfo from "../package.json";
import { getCurrentDateInISOFormat } from "./dateHelper";

function escapeHtml(text: string) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function buildingPageHtml(error?: string) {
  const body = error
    ? `<h1>Build failed</h1><pre>${escapeHtml(error)}</pre>`
    : `<h1>Building&hellip;</h1><p>This page reloads when the site is ready.</p>`;
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
${error ? "" : `<meta http-equiv="refresh" content="1">`}
<title>xertz</title>
<style>body{font-family:system-ui,sans-serif;margin:3rem;color:#333}pre{white-space:pre-wrap;color:#b00}</style>
</head>
<body>${body}</body>
</html>`;
}

async function fetchLatestPackageInfo(
  name: string
): Promise<{ version: string }> {
  const response = await fetch(`https://registry.npmjs.org/${name}/latest`);
  if (!response.ok) {
    throw new Error(`npm registry returned ${response.status} for ${name}`);
  }
  return (await response.json()) as { version: string };
}

export default class cli {
  readonly scaffoldDirectoryName = "scaffold";
  readonly scaffoldContentExampleFileName = "YYYY-MM-DD-my-first-post.md";

  cwd: string;
  args: Array<string>;

  constructor(cwd: string, args: Array<string>) {
    this.cwd = cwd;
    this.args = args;
  }

  printHelp() {
    console.log(`\
Usage:
  xertz COMMAND

Commands:
  init
  new 
  build
  serve
  update
  help
`);
  }

  async run() {
    console.log(
      `${currentPackageInfo.name} - Version: ${currentPackageInfo.version}`
    );

    this.watchSignal();

    const command = this.args[0] || "build";

    switch (command) {
      case "init":
        this.initCommand(this.args[1]);
        break;
      case "new":
        await this.checkForUpdates();
        this.newCommand(this.args[1]);
        break;
      case "build":
        await this.checkForUpdates();
        await this.build();
        break;
      case "serve":
        await this.checkForUpdates();
        this.serveCommand(this.args[1]);
        break;
      case "update":
        await this.updateCommand();
        break;
      default:
        await this.checkForUpdates();
        this.printHelp();
    }
  }

  /* Commands */
  async initCommand(targetDirectoryName: string) {
    if (!targetDirectoryName) {
      this.exitWithError("ERROR: target directory is required!");
      return;
    }

    console.log(`[init] Start`);

    const targetDirectoryPath = path.resolve(this.cwd, targetDirectoryName);

    if (fse.pathExistsSync(targetDirectoryPath)) {
      this.exitWithError(`ERROR: ${targetDirectoryPath} already exists.`);
    }

    const scaffoldDirectory = path.resolve(
      __dirname,
      "../",
      this.scaffoldDirectoryName
    );

    fse.copySync(scaffoldDirectory, targetDirectoryPath, {
      filter: (src: string, dest: string) => {
        const name = path.parse(src).name;
        return name != "_dist";
      }
    });

    // Add today's date in the example content file
    fse.renameSync(
      path.join(
        targetDirectoryPath,
        "posts",
        this.scaffoldContentExampleFileName
      ),
      path.join(
        targetDirectoryPath,
        "posts",
        this.scaffoldContentExampleFileName.replace(
          "YYYY-MM-DD",
          getCurrentDateInISOFormat()
        )
      )
    );

    // Configure package.json file with name of latest version of xertz specified
    const scaffoldFile = path.join(scaffoldDirectory, "package.json");
    const scaffoldPackageContent = JSON.parse(
      fse.readFileSync(scaffoldFile, "utf8")
    );
    scaffoldPackageContent.name = targetDirectoryName;
    const latestPackageInfo = await fetchLatestPackageInfo(currentPackageInfo.name);
    scaffoldPackageContent.dependencies.xertz = latestPackageInfo.version;
    fse.writeFileSync(scaffoldFile, JSON.stringify(scaffoldPackageContent));

    // Run npm install
    console.log(`[init]: Installing packages...`);
    execSync(`npm install --silent`, { cwd: targetDirectoryPath, env: {} });

    console.log(
      `[init]: Done! Run \`cd ${targetDirectoryName} && npx xertz serve\` and start blogging.`
    );    
  }

  newCommand(title: string) {
    console.log(`[new]: Start`);

    const postsPath = path.join(this.cwd, "posts");
    if (!title) {
      title = "My New Post";
    }
    const postSlug = title.toLocaleLowerCase().replace(/\s/g, "-");
    const postPath = path.join(
      postsPath,
      `${getCurrentDateInISOFormat()}-${postSlug}`
    );

    fse.ensureDirSync(postPath);
    fse.writeFileSync(
      path.join(postPath, "index.md"),
      `\
---
title: ${title}
---

This is a new post.
`,
      {
        encoding: "utf-8"
      }
    );

    console.log(`[new]: Done! Created ${postPath}`);
  }

  async build(exit = true, builder = new Builder(this.cwd)) {
    console.log(`[build]: Start`);

    await builder.start();

    console.log(`[build]: Success!`);

    if (exit) {
      process.exit();
    }
  }

  async serveCommand(preferredPortNumber: string) {
    console.log(`[serve]: Start`);

    const builder = new Builder(this.cwd);
    const distFolder = path.join(this.cwd, Builder.distDirectoryName);

    let initialBuildDone = false;
    let initialBuildError: string | undefined;

    const expressApp = express();
    expressApp.use((req, res, next) => {
      if (initialBuildDone) {
        return next();
      }
      res
        .status(503)
        .set("Cache-Control", "no-store")
        .type("html")
        .send(buildingPageHtml(initialBuildError));
    });
    expressApp.use(express.static(distFolder));
    const portNumber = Number(preferredPortNumber) || 8080;
    expressApp.listen(portNumber);

    console.log(`[serve]: Listening on http://localhost:${portNumber}`);

    try {
      await this.build(false, builder);
    } catch (err) {
      initialBuildError = String(err);
      console.error(`[serve]: Build failed - ${err}`);
      return;
    }
    initialBuildDone = true;

    const changedFilePaths = new Set<string>();
    let fullBuildRequired = false;
    let rebuildTimer: NodeJS.Timeout | undefined;
    let rebuilding = Promise.resolve();

    chokidar
      .watch([path.join(this.cwd)], {
        ignoreInitial: true,
        ignored: [
          distFolder,
          path.join(this.cwd, "node_modules"),
          path.join(this.cwd, ".git")
        ]
      })
      .on("all", (event, changedPath) => {
        if (event == "add" || event == "change") {
          changedFilePaths.add(changedPath);
        } else {
          // Deletes and new directories can leave stale output, so start clean
          fullBuildRequired = true;
        }

        // Editors often emit several events per save; batch them into one rebuild
        clearTimeout(rebuildTimer);
        rebuildTimer = setTimeout(() => {
          const filePaths = [...changedFilePaths];
          const fullBuild = fullBuildRequired;
          changedFilePaths.clear();
          fullBuildRequired = false;
          rebuilding = rebuilding.then(() =>
            this.rebuild(builder, filePaths, fullBuild)
          );
        }, 100);
      });
  }

  async rebuild(
    builder: Builder,
    changedFilePaths: string[],
    fullBuild: boolean
  ) {
    console.log(`[serve]: Change detected`);
    const startTime = Date.now();
    try {
      let incremental = false;
      if (fullBuild) {
        await builder.start();
      } else {
        incremental = await builder.rebuild(changedFilePaths);
      }
      console.log(
        `[serve]: ${incremental ? "Incremental" : "Full"} rebuild done in ${
          Date.now() - startTime
        }ms`
      );
    } catch (err) {
      console.error(`[serve]: Build failed - ${err}`);
    }
  }

  async updateCommand() {
    console.log(`[update]: Start`);

    // Update xertz depedency to latest version in package.json
    const latestNpmPackageInfo = await fetchLatestPackageInfo(currentPackageInfo.name);
    const packageFile = path.join(this.cwd, "package.json");
    const sitePackageInfo = JSON.parse(fse.readFileSync(packageFile, "utf8"));
    sitePackageInfo.dependencies[currentPackageInfo.name] =
      latestNpmPackageInfo.version;
    fse.writeFileSync(packageFile, JSON.stringify(sitePackageInfo, null, 2));

    execSync(`npm install --silent`, { cwd: this.cwd });

    console.log(
      `[update]: Successfully updated ${currentPackageInfo.name} to version ${latestNpmPackageInfo.version}.`
    );
  }

  /* Misc */

  watchSignal() {
    process.on("SIGINT", function() {
      process.exit();
    });
  }

  async checkForUpdates() {
    const latestNpmPackageInfo = await fetchLatestPackageInfo(currentPackageInfo.name);
    const sitePackageInfo = JSON.parse(
      fse.readFileSync(path.join(this.cwd, "package.json"), "utf8")
    );

    if (
      latestNpmPackageInfo.version !=
      sitePackageInfo.dependencies[currentPackageInfo.name]
    ) {
      console.log(
        "\x1b[33m%s",
        `New version is available (${latestNpmPackageInfo.version}).  Run \`npx ${currentPackageInfo.name} update\` to update.`,
        "\x1b[0m"
      );
    }
  }

  exitWithError(errorMessage: string) {
    console.error(errorMessage);
    process.exit(1);
  }
}

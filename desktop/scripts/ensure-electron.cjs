// Ensures the Electron runtime binary is present after `npm install`.
// Newer electron npm packages no longer ship a postinstall script, so we run
// their bundled installer ourselves when dist/electron.exe is missing.
"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..", "..");
const electronDir = path.join(root, "node_modules", "electron");
const installer = path.join(electronDir, "install.js");

if (!fs.existsSync(installer)) {
  process.exit(0);
}

const platformPath = process.platform === "win32"
  ? "dist/electron.exe"
  : process.platform === "darwin"
    ? "dist/Electron.app/Contents/MacOS/Electron"
    : "dist/electron";
const versionFile = path.join(electronDir, "dist", "version");
let expectedVersion = "";
try {
  expectedVersion = require(path.join(electronDir, "package.json")).version;
} catch {
  /* ignore */
}
const installedVersion = fs.existsSync(versionFile)
  ? fs.readFileSync(versionFile, "utf8").trim().replace(/^v/, "")
  : "";

if (fs.existsSync(path.join(electronDir, platformPath)) && installedVersion === expectedVersion) {
  process.exit(0);
}

console.log("[postinstall] Downloading the Electron runtime (first run only)…");
const result = spawnSync(process.execPath, [installer], {
  cwd: electronDir,
  stdio: "inherit",
});
if (result.status !== 0) {
  console.error("[postinstall] Electron runtime download failed. Run `node node_modules/electron/install.js` manually.");
}
process.exit(result.status ?? 1);

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

/**
 * Resolve persistent app data directory.
 * Honors an explicit dataDir argument, POCKET_CLOUD_DATA_DIR/<appName>,
 * APP_DATA_DIR, or ~/.cluster/<appName>.
 */
function resolveAppDataDir(appName, explicitDir = null) {
  if (explicitDir) return path.resolve(String(explicitDir));
  const envData = process.env.POCKET_CLOUD_DATA_DIR && process.env.POCKET_CLOUD_DATA_DIR.trim();
  if (envData) {
    return path.resolve(envData, String(appName || "app"));
  }
  const appSpecific = process.env.APP_DATA_DIR && process.env.APP_DATA_DIR.trim();
  if (appSpecific) return path.resolve(appSpecific);
  return path.join(process.env.HOME || os.homedir() || os.tmpdir(), ".cluster", String(appName || "app"));
}

/**
 * Resolve Pocket Cloud CLUSTER_TOKEN from environment or ~/.cluster/node.env.
 */
function resolveClusterToken() {
  if (process.env.CLUSTER_TOKEN) return String(process.env.CLUSTER_TOKEN).trim();
  const envFile = path.join(process.env.HOME || os.homedir() || os.tmpdir(), ".cluster", "node.env");
  try {
    if (fs.existsSync(envFile)) {
      for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
        const m = line.match(/^CLUSTER_TOKEN=(.+)$/);
        if (m) return m[1].trim().replace(/^["']|["']$/g, "");
      }
    }
  } catch {}
  return "";
}

module.exports = {
  resolveAppDataDir,
  resolveClusterToken,
};

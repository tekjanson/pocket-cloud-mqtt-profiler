"use strict";

const path = require("path");

function loadShared(pkgName) {
  const sdkDir = process.env.POCKET_CLOUD_SDK_DIR && process.env.POCKET_CLOUD_SDK_DIR.trim();
  const candidates = [
    sdkDir ? path.resolve(sdkDir, pkgName) : null,
    path.join(__dirname, "..", "_shared", pkgName),
    path.join(__dirname, "_shared", pkgName),
    path.join(__dirname, "..", "vendor", "pocket-cloud-sdk", pkgName),
    path.resolve(__dirname, "..", "..", "..", "shared", pkgName),
    `@pocket-cloud/sdk/${pkgName}`,
    path.resolve(__dirname, "..", "..", "pocket-cloud-public", "shared", pkgName),
  ].filter(Boolean);

  for (const p of candidates) {
    try {
      return require(p);
    } catch (err) {
      if (err && err.code !== "MODULE_NOT_FOUND") throw err;
    }
  }
  throw new Error(`Unable to load shared library: ${pkgName}`);
}

module.exports = {
  loadShared,
};

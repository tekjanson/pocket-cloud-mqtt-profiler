"use strict";

const kodiDriver = require("./kodi-driver");
const vlcDesktopDriver = require("./vlc-desktop-driver");
const androidBridgeDriver = require("./android-bridge-driver");
const castDriver = require("./cast-driver");
const { createBrowserDriver } = require("./browser-driver");

function createDriverSet() {
  const browser = createBrowserDriver();
  const android = {
    ...androidBridgeDriver,
    stop: (target) => androidBridgeDriver.stop(target, { pushPlayerCommand: browser.pushPlayerCommand }),
  };

  function getDriver(kind) {
    if (kind === "kodi") return kodiDriver;
    if (kind === "desktop") return vlcDesktopDriver;
    if (kind === "android") return android;
    if (kind === "cast") return castDriver;
    if (kind === "crostini" || kind === "browser") return browser;
    return null;
  }

  return {
    kodi: kodiDriver,
    desktop: vlcDesktopDriver,
    android,
    cast: castDriver,
    crostini: browser,
    browser,
    getDriver,
  };
}

module.exports = {
  createDriverSet,
  kodiDriver,
  vlcDesktopDriver,
  androidBridgeDriver,
  castDriver,
  createBrowserDriver,
};

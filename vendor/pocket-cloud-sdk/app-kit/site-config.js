"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

/**
 * Runtime site-configuration loader with purely generic public defaults.
 * Personal house profiles, LAN/Tailscale endpoints, node names, and voice
 * target maps live in ~/.cluster/site-config.json (git-ignored) and are
 * merged on top at runtime.
 */
const DEFAULT_SITE_CONFIG = Object.freeze({
  ownerName: "Owner",
  wifiSsid: "",
  endpoints: {
    mqttPrimaryHost: "127.0.0.1",
    mqttFallbackHost: "127.0.0.1",
    mqttPort: 1883,
    haUrl: "http://127.0.0.1:8123",
    haFallbackUrl: "",
    frigateUrl: "http://127.0.0.1:5000",
    frigateFallbackUrl: "",
    z2mUrl: "http://127.0.0.1:8081",
    noderedUrl: "http://127.0.0.1:1880",
    wifiRootIp: "",
    discCasterUrl: "http://127.0.0.1:8095/disc-caster",
    cadStudioUrl: "http://127.0.0.1:3500/cad-studio",
    soundCasterUrl: "http://127.0.0.1:3600/sound-caster",
    soundCasterStreamHost: "127.0.0.1",
    gameCasterUrl: "http://127.0.0.1:3400/game-caster",
    homeHubUrl: "http://127.0.0.1:3100/home-hub",
    sjcamBridgeUrl: "http://127.0.0.1:3720",
    sunshineHostIp: "127.0.0.1",
    workstationIp: "127.0.0.1",
    upstreamIp: "",
    upstreamGateway: "",
    gameHostIp: "127.0.0.1",
    epaperFallbackIp: "",
    espBleScoutMac: "",
    waymarkRedirectUri: "",
  },
  nodes: {
    workstation: "workstation-1",
    server: "server-1",
    tvDownstairs: "media-box-1",
    tvUpstairs: "media-box-2",
    gameHost: "game-host-1",
    macHost: "mac-host-1",
    mqttNode: "node-1",
    z2mNode: "node-2",
    nodeRedNode: "node-3",
    mobilePreferred: "node-4",
    tablet: "tablet-1",
  },
  wifiPuckHints: {},
  houseProfile: {
    floors: [
      { id: "upstairs", name: "Upstairs", level: 2 },
      { id: "downstairs", name: "Downstairs", level: 1 },
      { id: "basement", name: "Basement", level: -1 },
      { id: "outdoors", name: "Outdoors & Utility", level: 0 },
    ],
    rooms: [
      { id: "bedroom", name: "Master Bedroom", floorId: "upstairs", aliases: ["bedroom", "master bedroom"] },
      { id: "bedroom_2", name: "Bedroom 2", floorId: "upstairs", aliases: ["bedroom 2", "guest room"] },
      { id: "upstairs_bathroom", name: "Upstairs Bathroom", floorId: "upstairs", aliases: ["upstairs bathroom", "upstairs_bathroom"] },
      { id: "kitchen", name: "Kitchen", floorId: "downstairs", aliases: ["kitchen"] },
      { id: "dining_room", name: "Dining Room", floorId: "downstairs", aliases: ["dining room", "dining_room"] },
      { id: "sitting_room", name: "Living Room", floorId: "downstairs", aliases: ["sitting room", "sitting_room", "living room", "living_room"] },
      { id: "office", name: "Office", floorId: "downstairs", aliases: ["office", "home office"] },
      { id: "media_room", name: "Media Room", floorId: "downstairs", aliases: ["media room", "media_room"] },
      { id: "foyer", name: "Foyer & Entry", floorId: "downstairs", aliases: ["foyer", "foyer & entry", "entryway"] },
      { id: "downstairs_bathroom", name: "Downstairs Bathroom", floorId: "downstairs", aliases: ["downstairs bathroom", "downstairs_bathroom"] },
      { id: "stairs", name: "Stairs & Laundry", floorId: "downstairs", aliases: ["stairs", "laundry", "stairs & laundry"] },
      { id: "garage", name: "Garage", floorId: "downstairs", aliases: ["garage"] },
      { id: "basement", name: "Basement", floorId: "basement", aliases: ["basement"] },
      { id: "shed", name: "Shed", floorId: "outdoors", aliases: ["shed"] },
      { id: "patio", name: "Patio", floorId: "outdoors", aliases: ["patio", "outdoors"] },
      { id: "utility", name: "Utility Plugs", floorId: "outdoors", aliases: ["utility", "power remote"] },
    ],
    criticalDevices: [
      ["cluster-power", "Cluster Power — turning this off will cut power to the compute cluster!"],
      ["freezer-power", "Garage Freezer Power — turning this off risks thawing frozen food!"],
      ["workstation-power", "Home Office Power — supplies workstation & office equipment."],
    ],
    doorLockNames: ["front door lock", "back door lock", "garage door lock"],
    z2mExactRoom: {},
    houseLandmarks: [
      { id: "landmark-pocket-cloud", name: "Pocket Cloud Cluster", roomId: "office", level: 1, category: "landmark", subtype: "cluster", detail: "Android web/compute nodes", offsetX: 3.5, offsetY: 2.2, zFt: 3.0 },
      { id: "landmark-server", name: "Home Server + Coordinator", roomId: "office", level: 1, category: "landmark", subtype: "server", detail: "Home Assistant, Frigate NVR & Zigbee Coordinator", offsetX: -3.2, offsetY: 2.2, zFt: 2.8 },
    ],
    haIntegrations: [
      { name: "Zigbee2MQTT", domain: "mqtt", host: "cluster", summary: "Zigbee devices & groups" },
      { name: "Home Assistant", domain: "homeassistant", host: "LAN", summary: "Entities, climate, locks & automations" },
      { name: "Frigate NVR", domain: "frigate", host: "LAN", summary: "Local NVR + object detection" },
      { name: "Google Cast", domain: "cast", host: "LAN", summary: "Cast speakers & displays" },
    ],
    houseAutomations: [],
    profilerRooms: null,
    profilerZ2mExactRoom: {},
    applianceSignatures: {},
    featuredRoomId: "bedroom_2",
    featuredRoomLabel: "Bedroom 2",
    featuredRoomCamera: "",
    roomMatchers: [],
    vehicleKeywords: ["ev_charger", "vehicle", "car"],
    printerKeywords: ["3d_printer", "printer"],
    serverHosts: ["127.0.0.1", "localhost"],
    clusterBrokerHosts: ["127.0.0.1", "localhost"],
  },
  voiceLights: {
    lightTargets: null,
    lockTargets: null,
    extraProtectedWords: [],
  },
  gamepadTargets: {},
  kgHints: {
    cameras: [],
    automations: {},
  },
});

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function cloneVal(v) {
  if (Array.isArray(v)) return v.map(cloneVal);
  if (isPlainObject(v)) {
    const out = {};
    for (const k of Object.keys(v)) out[k] = cloneVal(v[k]);
    return out;
  }
  return v;
}

function deepMerge(base, over) {
  if (!isPlainObject(over)) return cloneVal(base);
  const out = cloneVal(base);
  for (const k of Object.keys(over)) {
    const ov = over[k];
    if (ov === undefined) continue;
    if (isPlainObject(ov) && isPlainObject(out[k])) {
      out[k] = deepMerge(out[k], ov);
    } else {
      out[k] = cloneVal(ov);
    }
  }
  return out;
}

function resolveSiteConfigPath(explicitPath) {
  const raw = explicitPath !== undefined ? explicitPath : process.env.POCKET_CLOUD_SITE_CONFIG;
  if (raw === "none" || raw === "0" || raw === false) return null;
  if (typeof raw === "string" && raw.trim()) {
    const resolved = path.resolve(raw.trim());
    return fs.existsSync(resolved) ? resolved : null;
  }

  const homeDir = process.env.HOME || os.homedir() || "";
  if (homeDir) {
    const userCfg = path.join(homeDir, ".cluster", "site-config.json");
    if (fs.existsSync(userCfg)) return userCfg;
  }

  const repoCfg = path.resolve(__dirname, "..", "..", ".cluster", "site-config.json");
  if (fs.existsSync(repoCfg)) return repoCfg;

  const cwdCfg = path.resolve(process.cwd(), ".cluster", "site-config.json");
  if (fs.existsSync(cwdCfg)) return cwdCfg;

  return null;
}

let cachedPath = null;
let cachedMtimeMs = -1;
let cachedConfig = null;

function loadSiteConfig(opts = {}) {
  const o = opts && typeof opts === "object" ? opts : {};
  if (o.configPath === "none" || o.configPath === "0") {
    return cloneVal(DEFAULT_SITE_CONFIG);
  }
  const envRaw = process.env.POCKET_CLOUD_SITE_CONFIG;
  if (o.configPath === undefined && (envRaw === "none" || envRaw === "0")) {
    return cloneVal(DEFAULT_SITE_CONFIG);
  }

  const cfgPath = resolveSiteConfigPath(o.configPath);
  if (!cfgPath) {
    return cloneVal(DEFAULT_SITE_CONFIG);
  }

  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(cfgPath).mtimeMs || 0;
  } catch {
    return cloneVal(DEFAULT_SITE_CONFIG);
  }

  if (!o.forceReload && cachedConfig && cachedPath === cfgPath && cachedMtimeMs === mtimeMs) {
    return cloneVal(cachedConfig);
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const merged = deepMerge(DEFAULT_SITE_CONFIG, parsed);
    cachedPath = cfgPath;
    cachedMtimeMs = mtimeMs;
    cachedConfig = merged;
    return cloneVal(merged);
  } catch {
    return cloneVal(DEFAULT_SITE_CONFIG);
  }
}

function getEndpoint(key, fallback = "", opts = {}) {
  const cfg = loadSiteConfig(opts);
  const val = cfg.endpoints && cfg.endpoints[key];
  if (val !== undefined && val !== null && String(val).trim() !== "") {
    return val;
  }
  return fallback;
}

function getNodeId(roleKey, fallback = "", opts = {}) {
  const cfg = loadSiteConfig(opts);
  const val = cfg.nodes && cfg.nodes[roleKey];
  if (val !== undefined && val !== null && String(val).trim() !== "") {
    return val;
  }
  return fallback;
}

function getSiteSection(sectionKey, fallback = null, opts = {}) {
  const cfg = loadSiteConfig(opts);
  const val = cfg[sectionKey];
  return val !== undefined ? val : fallback;
}

module.exports = {
  DEFAULT_SITE_CONFIG,
  resolveSiteConfigPath,
  loadSiteConfig,
  getEndpoint,
  getNodeId,
  getSiteSection,
};

"use strict";

const GRAPH_VERSION = 1;

const NODE_TYPES = Object.freeze([
  "host",
  "singleton",
  "app",
  "shared_lib",
  "docker_container",
  "floor",
  "room",
  "device",
  "device_group",
  "bim_asset",
  "media_target",
  "media_provider",
  "mqtt_topic",
  "automation",
  "integration",
  "tool",
]);

const EDGE_TYPES = Object.freeze([
  "HOSTS",
  "STANDBY_FOR",
  "LOCATED_IN",
  "MOUNTED_ON",
  "POWERS",
  "DEPENDS_ON",
  "PUBLISHES_TO",
  "SUBSCRIBES_TO",
  "CASTS_TO",
  "CONTROLLED_BY",
  "TRANSITIONS_TO",
  "MEMBER_OF",
  "OPERATES_ON",
  "ADJACENT_TO",
  "CO_OCCURS_WITH",
  "TRIGGERS",
  "USES_LIB",
]);

const SAFETY_LEVELS = Object.freeze(["read", "mutate", "critical_confirm"]);

const DEFAULT_CRITICAL_PLUG_IDS = Object.freeze({
  "cluster-power": "Pocket Cloud Cluster Power — turning this off will cut power to the compute cluster!",
  "switch.cluster_power": "Pocket Cloud Cluster Power — turning this off will cut power to the compute cluster!",
  "freezer-power": "Garage Freezer Power — turning this off risks thawing frozen food!",
  "switch.freezer_power": "Garage Freezer Power — turning this off risks thawing frozen food!",
  "garage freezer power": "Garage Freezer Power — turning this off risks thawing frozen food!",
  "switch.garage_freezer_power": "Garage Freezer Power — turning this off risks thawing frozen food!",
  "ev charger": "EV Charger — actively supplies EV charging power.",
  "switch.ev_charger": "EV Charger — actively supplies EV charging power.",
  "workstation-power": "Home Office Power — supplies workstation & office equipment.",
  "switch.workstation_power": "Home Office Power — supplies workstation & office equipment.",
});

function getMergedCriticalPlugIds() {
  const merged = { ...DEFAULT_CRITICAL_PLUG_IDS };
  try {
    const { loadSiteConfig } = require("../app-kit/site-config");
    const hp = (loadSiteConfig().houseProfile) || {};
    if (Array.isArray(hp.criticalDevices)) {
      for (const pair of hp.criticalDevices) {
        if (!Array.isArray(pair) || !pair[0]) continue;
        const k = String(pair[0]).trim().toLowerCase();
        const reason = String(pair[1] || "Critical cluster device");
        merged[k] = reason;
        merged[`switch.${k.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")}`] = reason;
      }
    }
  } catch {}
  return merged;
}

const CRITICAL_PLUG_IDS = DEFAULT_CRITICAL_PLUG_IDS;

function slugify(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function isCriticalDeviceTarget(nameOrId) {
  const raw = String(nameOrId || "").trim().toLowerCase();
  if (!raw) return { critical: false, reason: null };
  const map = getMergedCriticalPlugIds();
  const stripped = raw.replace(/^device:/, "");
  if (map[raw]) return { critical: true, reason: map[raw] };
  if (map[stripped]) return { critical: true, reason: map[stripped] };
  const compact = stripped.replace(/[\s_]+/g, "-");
  for (const [k, reason] of Object.entries(map)) {
    if (k.replace(/[\s_]+/g, "-") === compact || compact.includes(k.replace(/[\s_]+/g, "-"))) {
      return { critical: true, reason };
    }
  }
  return { critical: false, reason: null };
}

module.exports = {
  GRAPH_VERSION,
  NODE_TYPES,
  EDGE_TYPES,
  SAFETY_LEVELS,
  CRITICAL_PLUG_IDS,
  slugify,
  isCriticalDeviceTarget,
};

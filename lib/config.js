"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { loadShared } = require("./shared-loader");

const { loadSiteConfig, resolveAppDataDir } = loadShared("app-kit");

const HOME = process.env.HOME || os.homedir() || "/tmp";
const CLUSTER_DIR = path.join(HOME, ".cluster");
const DEFAULT_DATA_DIR = process.env.DATA_DIR || resolveAppDataDir("mqtt-profiler");
const DEFAULT_CONFIG_PATH = process.env.MQTT_PROFILER_CONFIG_FILE || path.join(DEFAULT_DATA_DIR, "config.json");

const DEFAULT_RETENTION_DAYS = {
  bridge_log: 2,
  discovery: 3,
  media_state: 1,
  app_event: 3,
  telemetry: 14,
  system_meta: 14,
  other: 14,
  human_action: 30,
  state_change: 30,
  command: 30,
  frigate_event: 7,
  semantic_events: 180,
};

function normalizeBasePath(val) {
  const s = String(val === undefined || val === null ? "/mqtt-profiler" : val).trim();
  if (!s || s === "/") return "";
  return "/" + s.replace(/^\/+|\/+$/g, "");
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
}

function validateTimeZone(tz) {
  const candidate = String(tz || "").trim();
  if (!candidate) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: candidate }).format(0);
    return candidate;
  } catch {
    return null;
  }
}

function getDefaults() {
  const ep = (loadSiteConfig().endpoints) || {};
  const sysTopics = process.env.CAPTURE_SYS_TOPICS === "true";
  const tz = validateTimeZone(process.env.TIMEZONE) || "America/New_York";
  return {
    port: parseInt(process.env.PORT || "3200", 10) || 3200,
    basePath: normalizeBasePath(process.env.BASE_PATH || "/mqtt-profiler"),
    dataDir: path.resolve(process.env.DATA_DIR || DEFAULT_DATA_DIR),
    mqttHost: (process.env.MQTT_HOST || ep.mqttPrimaryHost || "127.0.0.1").trim(),
    mqttFallbackHost: (process.env.MQTT_FALLBACK_HOST || ep.mqttFallbackHost || "").trim(),
    mqttPort: parseInt(process.env.MQTT_PORT || String(ep.mqttPort || 1883), 10) || 1883,
    z2mUrl: (process.env.Z2M_URL || ep.z2mUrl || "http://127.0.0.1:8081").trim().replace(/\/+$/, ""),
    noderedUrl: (process.env.NODERED_URL || ep.noderedUrl || "http://127.0.0.1:1880").trim().replace(/\/+$/, ""),
    haUrl: (process.env.HA_URL || ep.haUrl || "http://127.0.0.1:8123").trim().replace(/\/+$/, ""),
    subscribeTopics: sysTopics ? ["#", "$SYS/broker/load/#"] : ["#"],
    captureBridgeLogs: process.env.CAPTURE_BRIDGE_LOGS !== "false",
    captureSysTopics: sysTopics,
    timeZone: tz,
    clusterAgentUrl: (process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080").trim().replace(/\/+$/, ""),
    retentionDays: { ...DEFAULT_RETENTION_DAYS },
    maxDbMB: Math.max(64, parseInt(process.env.MAX_DB_MB || "1024", 10) || 1024),
    flushIntervalMs: Math.max(200, parseInt(process.env.FLUSH_INTERVAL_MS || "1000", 10) || 1000),
    maxBatchSize: Math.max(10, parseInt(process.env.MAX_BATCH_SIZE || "150", 10) || 150),
  };
}

function sanitizePatch(patch = {}) {
  const out = {};
  if (typeof patch.mqttHost === "string" && patch.mqttHost.trim()) {
    out.mqttHost = patch.mqttHost.trim();
  }
  if (typeof patch.mqttFallbackHost === "string" && patch.mqttFallbackHost.trim()) {
    out.mqttFallbackHost = patch.mqttFallbackHost.trim();
  }
  if (patch.mqttPort !== undefined) {
    const p = parseInt(patch.mqttPort, 10);
    if (p > 0 && p < 65536) out.mqttPort = p;
  }
  if (typeof patch.z2mUrl === "string" && /^https?:\/\//i.test(patch.z2mUrl.trim())) {
    out.z2mUrl = patch.z2mUrl.trim().replace(/\/+$/, "");
  }
  if (typeof patch.noderedUrl === "string" && /^https?:\/\//i.test(patch.noderedUrl.trim())) {
    out.noderedUrl = patch.noderedUrl.trim().replace(/\/+$/, "");
  }
  if (typeof patch.haUrl === "string" && /^https?:\/\//i.test(patch.haUrl.trim())) {
    out.haUrl = patch.haUrl.trim().replace(/\/+$/, "");
  }
  if (typeof patch.captureBridgeLogs === "boolean") {
    out.captureBridgeLogs = patch.captureBridgeLogs;
  }
  if (typeof patch.captureSysTopics === "boolean") {
    out.captureSysTopics = patch.captureSysTopics;
    out.subscribeTopics = patch.captureSysTopics ? ["#", "$SYS/broker/load/#"] : ["#"];
  }
  if (Array.isArray(patch.subscribeTopics)) {
    const topics = patch.subscribeTopics.map((t) => String(t || "").trim()).filter(Boolean);
    if (topics.length) out.subscribeTopics = Array.from(new Set(topics));
  }
  if (typeof patch.timeZone === "string") {
    const validTz = validateTimeZone(patch.timeZone);
    if (validTz) out.timeZone = validTz;
  }
  if (patch.retentionDays && typeof patch.retentionDays === "object") {
    const nextRet = {};
    for (const [k, defVal] of Object.entries(DEFAULT_RETENTION_DAYS)) {
      if (patch.retentionDays[k] !== undefined) {
        const n = parseInt(patch.retentionDays[k], 10);
        if (Number.isFinite(n) && n >= 1 && n <= 3650) {
          nextRet[k] = n;
        } else {
          nextRet[k] = defVal;
        }
      }
    }
    if (Object.keys(nextRet).length) out.retentionDays = nextRet;
  }
  if (patch.maxDbMB !== undefined) {
    const mb = parseInt(patch.maxDbMB, 10);
    if (Number.isFinite(mb) && mb >= 64 && mb <= 32768) out.maxDbMB = mb;
  }
  if (patch.flushIntervalMs !== undefined) {
    const ms = parseInt(patch.flushIntervalMs, 10);
    if (Number.isFinite(ms) && ms >= 100 && ms <= 30000) out.flushIntervalMs = ms;
  }
  if (patch.maxBatchSize !== undefined) {
    const b = parseInt(patch.maxBatchSize, 10);
    if (Number.isFinite(b) && b >= 10 && b <= 2000) out.maxBatchSize = b;
  }
  return out;
}

function loadConfig(configPath = DEFAULT_CONFIG_PATH) {
  const def = getDefaults();
  const saved = readJsonSafe(configPath, {});
  const merged = {
    ...def,
    retentionDays: { ...def.retentionDays },
  };
  if (saved && typeof saved === "object") {
    const clean = sanitizePatch(saved);
    const { retentionDays, ...rest } = clean;
    Object.assign(merged, rest);
    if (retentionDays) {
      merged.retentionDays = { ...merged.retentionDays, ...retentionDays };
    }
  }
  if (!Array.isArray(merged.subscribeTopics) || !merged.subscribeTopics.length) {
    merged.subscribeTopics = merged.captureSysTopics ? ["#", "$SYS/broker/load/#"] : ["#"];
  }
  return merged;
}

function saveConfig(patch, configPath = DEFAULT_CONFIG_PATH) {
  const existing = readJsonSafe(configPath, {});
  const clean = sanitizePatch(patch);
  const existingRet = existing && existing.retentionDays && typeof existing.retentionDays === "object" ? existing.retentionDays : {};
  const nextSaved = {
    ...(existing && typeof existing === "object" ? existing : {}),
    ...clean,
    retentionDays: {
      ...DEFAULT_RETENTION_DAYS,
      ...existingRet,
      ...(clean.retentionDays || {}),
    },
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(configPath, nextSaved);
  return loadConfig(configPath);
}

function getPublicConfig(cfg) {
  return {
    port: cfg.port,
    basePath: cfg.basePath,
    dataDir: cfg.dataDir,
    mqttHost: cfg.mqttHost,
    mqttFallbackHost: cfg.mqttFallbackHost,
    mqttPort: cfg.mqttPort,
    z2mUrl: cfg.z2mUrl,
    noderedUrl: cfg.noderedUrl,
    haUrl: cfg.haUrl,
    subscribeTopics: cfg.subscribeTopics,
    captureBridgeLogs: cfg.captureBridgeLogs,
    captureSysTopics: cfg.captureSysTopics,
    timeZone: cfg.timeZone,
    clusterAgentUrl: cfg.clusterAgentUrl,
    retentionDays: cfg.retentionDays,
    maxDbMB: cfg.maxDbMB,
    flushIntervalMs: cfg.flushIntervalMs,
    maxBatchSize: cfg.maxBatchSize,
  };
}

function readPeersList(clusterDir = CLUSTER_DIR) {
  const raw = readJsonSafe(path.join(clusterDir, "peers.json"), []);
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.nodes)) return raw.nodes;
  return [];
}

async function replicateJsonToPeers(apiRelPath, payload, cfg, opts = {}) {
  const clusterToken = (opts.clusterToken !== undefined ? opts.clusterToken : process.env.CLUSTER_TOKEN || "").trim();
  const selfNodeId = (opts.nodeId !== undefined ? opts.nodeId : process.env.NODE_ID || "").trim();
  const clusterDir = opts.clusterDir || CLUSTER_DIR;
  const peers = readPeersList(clusterDir);
  if (!clusterToken || !peers.length) return { replicated: 0, totalTargets: 0, skipped: true };

  const basePath = cfg.basePath || "";
  const port = cfg.port || 3200;
  const cleanRel = apiRelPath.startsWith("/") ? apiRelPath : `/${apiRelPath}`;

  const targets = peers.filter((p) => {
    const id = String(p.nodeId || p.id || "").trim();
    if (!id || id === selfNodeId) return false;
    if (p.platform && p.platform !== "android") return false;
    const roles = Array.isArray(p.roles) ? p.roles : [];
    if (roles.length && !roles.includes("web")) return false;
    return Boolean((p.lanIp && p.lanIp !== "unknown") || p.tailscaleIp);
  });

  const results = await Promise.allSettled(
    targets.map(async (peer) => {
      const host = peer.lanIp && peer.lanIp !== "unknown" ? peer.lanIp : peer.tailscaleIp;
      const res = await fetch(`http://${host}:${port}${basePath}${cleanRel}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Cluster-Token": clusterToken,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(4000),
      });
      return { nodeId: peer.nodeId || peer.id, ok: res.ok };
    })
  );

  return {
    replicated: results.filter((r) => r.status === "fulfilled" && r.value.ok).length,
    totalTargets: targets.length,
  };
}

module.exports = {
  CLUSTER_DIR,
  DEFAULT_DATA_DIR,
  DEFAULT_CONFIG_PATH,
  DEFAULT_RETENTION_DAYS,
  normalizeBasePath,
  readJsonSafe,
  writeJsonAtomic,
  validateTimeZone,
  getDefaults,
  sanitizePatch,
  loadConfig,
  saveConfig,
  getPublicConfig,
  readPeersList,
  replicateJsonToPeers,
};

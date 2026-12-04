"use strict";

const fs = require("fs");
const path = require("path");
const { DEFAULT_TARGET_ROOMS } = require("../media-model");
const { HOME, AGENT_PORT, CLUSTER_TOKEN, SELF_NODE_ID, httpJsonRequest } = require("./node-rpc");
const { DEFAULT_CAST_CACHE_FILE, loadCachedCastDevices } = require("./cast-discovery");

const DEFAULT_PEERS_FILE = path.join(HOME, ".cluster", "peers.json");
const DEFAULT_TARGET_ROOMS_FILE = path.join(HOME, ".cluster", "media-targets.json");

function loadRoomOverrides(filePath = DEFAULT_TARGET_ROOMS_FILE) {
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function classifyNodeTarget(node, roomOverrides = null) {
  if (!node || !node.nodeId) return null;
  const overrides = roomOverrides || loadRoomOverrides();
  const roomId = overrides[node.nodeId] || node.roomId || DEFAULT_TARGET_ROOMS[node.nodeId] || null;
  const caps = Array.isArray(node.capabilities) ? node.capabilities : [];
  const roles = Array.isArray(node.roles) ? node.roles : [];
  const platform = node.platform || ((node.nodeId || "").startsWith("android-") ? "android" : "linux");
  const isKodi = caps.includes("kodi") || caps.includes("tv") || roles.includes("tv");

  if (isKodi) {
    const isDownstairs = /downstairs/i.test(node.nodeId) || /mediabox$/i.test(node.nodeId);
    const isUpstairs = /upstairs/i.test(node.nodeId);
    const label = isDownstairs
      ? `Living Room TV (${node.nodeId})`
      : isUpstairs
        ? `Upstairs TV (${node.nodeId})`
        : `${node.nodeId} (Kodi TV)`;
    const subtitle = isDownstairs
      ? "Kodi · HDMI 1080p60 (Downstairs)"
      : isUpstairs
        ? "Kodi · HDMI 1080p60 (Upstairs)"
        : "Kodi · HDMI TV";
    return {
      id: node.nodeId,
      label,
      subtitle,
      group: "tv",
      kind: "kodi",
      platform,
      roomId,
      online: Boolean(node.online),
      lanIp: node.lanIp || null,
      playerStreamKind: "hls",
      requiresTranscode: true,
      supportsTransport: true,
      supportsVolume: true,
      sortRank: isDownstairs ? 0 : isUpstairs ? 1 : 2,
      _node: node,
    };
  }

  if (platform === "macos" || roles.includes("workstation") || caps.includes("crostini")) {
    const isMac = platform === "macos" || node.nodeId === SELF_NODE_ID;
    const isCrostini = caps.includes("crostini");
    return {
      id: node.nodeId,
      label: isMac ? "This Workstation (VLC)" : isCrostini ? `Tablet (${node.nodeId})` : `Desktop (${node.nodeId})`,
      subtitle: isMac ? "macOS · VLC Fullscreen" : isCrostini ? "ChromeOS · Auto Player Tab" : "Linux Desktop · VLC Fullscreen",
      group: "desktop",
      kind: isCrostini ? "crostini" : "desktop",
      platform,
      roomId,
      online: Boolean(node.online),
      lanIp: node.lanIp || null,
      playerStreamKind: isCrostini ? "hls" : "ts",
      requiresTranscode: isCrostini,
      supportsTransport: true,
      supportsVolume: true,
      sortRank: isMac ? 11 : isCrostini ? 12 : 10,
      _node: node,
    };
  }

  if (platform === "android") {
    return {
      id: node.nodeId,
      label: node.model ? `${node.model} (${node.nodeId})` : node.nodeId,
      subtitle: "Android · Fullscreen Force-Play",
      group: "android",
      kind: "android",
      platform,
      roomId,
      online: Boolean(node.online),
      lanIp: node.lanIp || null,
      playerStreamKind: "hls",
      requiresTranscode: true,
      supportsTransport: true,
      supportsVolume: true,
      sortRank: 20,
      _node: node,
    };
  }

  return null;
}

function createTargetRegistry({
  bus = null,
  agentPort = AGENT_PORT,
  clusterToken = CLUSTER_TOKEN,
  peersFile = DEFAULT_PEERS_FILE,
  targetRoomsFile = DEFAULT_TARGET_ROOMS_FILE,
  castTargetsFile = DEFAULT_CAST_CACHE_FILE,
} = {}) {
  let cachedNodes = [];
  let cachedNodesAt = 0;

  function readPeersMetadata() {
    const map = new Map();
    const list = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(peersFile, "utf8"));
      const arr = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed.peers)
          ? parsed.peers
          : Array.isArray(parsed.nodes)
            ? parsed.nodes
            : [];
      for (const p of arr) {
        if (!p) continue;
        const nodeId = String(p.nodeId || p.id || "").trim();
        if (!nodeId) continue;
        const norm = {
          nodeId,
          platform: p.platform || (nodeId.startsWith("android-") ? "android" : "linux"),
          model: p.model || p.osName || null,
          lanIp: p.lanIp || null,
          tailscaleIp: p.tailscaleIp || null,
          hostname: p.hostname || p.mdnsHost || null,
          port: p.port || p.agentPort || 8080,
          roles: Array.isArray(p.roles) ? p.roles : [],
          capabilities: Array.isArray(p.capabilities) ? p.capabilities : [],
          online: true,
        };
        map.set(nodeId, norm);
        list.push(norm);
      }
    } catch {}
    return { map, list };
  }

  async function fetchClusterNodes({ forceRefresh = false } = {}) {
    if (!forceRefresh && cachedNodes.length > 0 && Date.now() - cachedNodesAt < 15000) {
      return cachedNodes;
    }
    const { map: peerMeta, list: peerList } = readPeersMetadata();
    const headers = {};
    if (clusterToken) headers["X-Cluster-Token"] = clusterToken;

    try {
      const r = await httpJsonRequest({
        hostname: "127.0.0.1",
        port: agentPort,
        path: "/api/cluster/overview",
        method: "GET",
        headers,
        timeoutMs: 10000,
      });
      if (r.ok && r.data && Array.isArray(r.data.nodes) && r.data.nodes.length > 0) {
        const enriched = r.data.nodes.map((n) => {
          const meta = peerMeta.get(n.nodeId);
          return meta ? { ...n, model: n.model || meta.model } : n;
        });
        cachedNodes = enriched;
        cachedNodesAt = Date.now();
        return enriched;
      }
    } catch {}

    if (cachedNodes.length > 0) return cachedNodes;

    if (peerList.length > 0) {
      if (!peerMeta.has(SELF_NODE_ID)) {
        try {
          const st = await httpJsonRequest({
            hostname: "127.0.0.1",
            port: agentPort,
            path: "/api/status",
            method: "GET",
            headers,
            timeoutMs: 3000,
          });
          if (st.ok && st.data && st.data.nodeId) {
            peerList.push({
              nodeId: st.data.nodeId,
              platform: st.data.platform || "macos",
              lanIp: st.data.lanIp || null,
              tailscaleIp: st.data.tailscaleIp || null,
              hostname: st.data.hostname || null,
              port: st.data.port || agentPort,
              roles: st.data.roles || ["workstation"],
              capabilities: st.data.capabilities || ["macos"],
              model: st.data.model || null,
              online: true,
            });
          }
        } catch {}
      }
      return peerList;
    }

    throw new Error("Could not load cluster targets from local agent overview or peers.json");
  }

  async function getTargets({ forceRefresh = false } = {}) {
    const nodes = await fetchClusterNodes({ forceRefresh });
    const overrides = loadRoomOverrides(targetRoomsFile);
    const nodeTargets = nodes
      .map((n) => classifyNodeTarget(n, overrides))
      .filter(Boolean);
    const castTargets = loadCachedCastDevices(castTargetsFile).map((ct) => ({
      ...ct,
      roomId: overrides[ct.id] || ct.roomId || null,
      kind: "cast",
      playerStreamKind: ct.playerStreamKind || "audio",
      requiresTranscode: false,
      supportsTransport: true,
      supportsVolume: true,
    }));

    const seen = new Set();
    const combined = [];
    for (const t of [...nodeTargets, ...castTargets]) {
      if (!t || !t.id || seen.has(t.id)) continue;
      seen.add(t.id);
      combined.push(t);
    }
    return combined.sort((a, b) => a.sortRank - b.sortRank || a.label.localeCompare(b.label));
  }

  async function getTarget(targetId, opts = {}) {
    const targets = await getTargets(opts);
    return targets.find((t) => t.id === targetId) || null;
  }

  async function publishTargets(activeSessions = []) {
    if (!bus || typeof bus.setState !== "function") return;
    const targets = await getTargets().catch(() => []);
    const byTarget = new Map();
    for (const s of activeSessions) {
      if (s && s.targetId) byTarget.set(s.targetId, s.sessionId);
    }
    for (const t of targets) {
      const { _node, ...pub } = t;
      pub.activeSessionId = byTarget.get(t.id) || null;
      pub.updatedAt = new Date().toISOString();
      bus.setState(`media/targets/${t.id}`, pub, { retain: true, qos: 0 });
    }
  }

  return {
    getTargets,
    getTarget,
    publishTargets,
    classifyNodeTarget,
  };
}

module.exports = {
  classifyNodeTarget,
  loadRoomOverrides,
  createTargetRegistry,
};

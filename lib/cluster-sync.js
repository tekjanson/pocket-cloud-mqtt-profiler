"use strict";

function createClusterSync({
  clusterAgentUrl = "http://127.0.0.1:8080",
  nodeId = "mqtt-profiler",
  port = 3200,
  basePath = "/mqtt-profiler",
  mqttTap,
  db,
  classifier,
  log = console.log,
} = {}) {
  const agentBase = String(clusterAgentUrl || "http://127.0.0.1:8080").replace(/\/+$/, "");
  let pollTimer = null;
  let startupSyncTimer = null;
  let overview = null;
  let lastSyncAt = null;
  let lastSyncResult = null;
  let syncInFlight = false;

  function getClusterToken() {
    return String(process.env.CLUSTER_TOKEN || "").trim();
  }

  async function refreshOverview() {
    try {
      const res = await fetch(`${agentBase}/api/cluster/overview`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return null;
      overview = await res.json();

      // Auto-follow active Mosquitto singleton if it fails over
      const apps = (overview && overview.apps) || [];
      let active = null;
      let mqEntry = null;
      for (const a of apps) {
        if (!a || (!["mosquitto", "mqtt"].includes(a.name) && !["mosquitto", "mqtt"].includes(a.containerName))) continue;
        if (!Array.isArray(a.instances)) continue;
        const found = a.instances.find((i) => i.online && i.state === "run");
        if (found) {
          active = found;
          mqEntry = a;
          break;
        }
      }
      if (active && (active.lanIp || active.tailscaleIp) && mqttTap) {
        const primary = active.lanIp && active.lanIp !== "unknown" ? active.lanIp : active.tailscaleIp;
        const fallback = active.tailscaleIp || primary;
        mqttTap.updateConnection({
          primaryHost: primary,
          fallbackHost: fallback,
          port: (mqEntry && mqEntry.port) || 1883,
        });
      }
      return overview;
    } catch {
      return null;
    }
  }

  function findPeerProfilerUrls() {
    const apps = (overview && overview.apps) || [];
    const profilerApp = apps.find((a) => a && a.name === "mqtt-profiler");
    if (!profilerApp || !Array.isArray(profilerApp.instances)) return [];
    const cleanBase = basePath || "";
    const out = [];
    for (const inst of profilerApp.instances) {
      if (!inst || !inst.online || inst.state !== "run") continue;
      if (inst.nodeId === nodeId) continue;
      const host = inst.lanIp && inst.lanIp !== "unknown" ? inst.lanIp : inst.tailscaleIp;
      if (!host) continue;
      out.push({
        nodeId: inst.nodeId,
        baseUrl: `http://${host}:${profilerApp.port || port}${cleanBase}`,
      });
    }
    return out;
  }

  async function syncFromBestPeer() {
    if (syncInFlight || !db || !classifier) {
      return { ok: false, skipped: true, reason: "sync in flight or uninitialized" };
    }
    syncInFlight = true;
    try {
      await refreshOverview();
      const peers = findPeerProfilerUrls();
      if (!peers.length) {
        lastSyncAt = new Date().toISOString();
        lastSyncResult = { ok: true, peersChecked: 0, imported: 0, skipped: 0, note: "No online peer instances found" };
        return lastSyncResult;
      }

      const tok = getClusterToken();
      const headers = {};
      if (tok) headers["X-Cluster-Token"] = tok;

      const localStats = db.getDbStats();
      let bestPeer = null;
      let bestCount = localStats.rawMessageCount || 0;

      for (const peer of peers) {
        try {
          const hRes = await fetch(`${peer.baseUrl}/api/health`, {
            headers,
            signal: AbortSignal.timeout(3000),
          });
          if (!hRes.ok) continue;
          const hData = await hRes.json();
          const peerCount = Number(hData.rawMessageCount || hData.totalMessages || 0);
          if (!bestPeer || peerCount > bestCount) {
            bestPeer = peer;
            bestCount = peerCount;
          }
        } catch {}
      }

      if (!bestPeer) {
        lastSyncAt = new Date().toISOString();
        lastSyncResult = { ok: true, peersChecked: peers.length, imported: 0, skipped: 0, note: "No reachable peer" };
        return lastSyncResult;
      }

      const sinceTs = localStats.newestTs || 0;
      const expRes = await fetch(
        `${bestPeer.baseUrl}/api/export/messages?since=${encodeURIComponent(sinceTs)}&limit=2000`,
        {
          headers,
          signal: AbortSignal.timeout(10000),
        }
      );
      if (!expRes.ok) {
        throw new Error(`Peer ${bestPeer.nodeId} export HTTP ${expRes.status}`);
      }
      const expData = await expRes.json();
      const msgs = Array.isArray(expData.messages) ? expData.messages : [];
      const imp = db.importBackfillMessages(msgs, classifier);

      lastSyncAt = new Date().toISOString();
      lastSyncResult = {
        ok: true,
        sourceNode: bestPeer.nodeId,
        sinceTs,
        fetched: msgs.length,
        imported: imp.imported,
        skipped: imp.skipped,
      };
      if (imp.imported > 0) {
        log(`[sync] Backfilled ${imp.imported} message(s) from ${bestPeer.nodeId}`);
      }
      return lastSyncResult;
    } catch (err) {
      lastSyncAt = new Date().toISOString();
      lastSyncResult = { ok: false, error: err.message };
      return lastSyncResult;
    } finally {
      syncInFlight = false;
    }
  }

  function getSnapshot() {
    const endpoints = {};
    const apps = (overview && overview.apps) || [];
    for (const name of ["mosquitto", "zigbee2mqtt", "node-red", "home-hub", "mqtt-profiler"]) {
      const a = apps.find((x) => x && x.name === name);
      if (a) {
        endpoints[name] = {
          healthyInstances: a.healthyInstances || 0,
          totalInstances: a.totalInstances || 0,
          url: a.url || null,
        };
      }
    }
    return {
      reachable: Boolean(overview),
      haLeader: (overview && overview.ha && overview.ha.leaderNodeId) || null,
      servedBy: (overview && overview.servedBy) || null,
      endpoints,
      lastSyncAt,
      lastSyncResult,
    };
  }

  function start() {
    refreshOverview().catch(() => {});
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      refreshOverview().catch(() => {});
    }, 15000);
    if (startupSyncTimer) clearTimeout(startupSyncTimer);
    startupSyncTimer = setTimeout(() => {
      syncFromBestPeer().catch(() => {});
    }, 8000);
  }

  function stop() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (startupSyncTimer) {
      clearTimeout(startupSyncTimer);
      startupSyncTimer = null;
    }
  }

  return {
    start,
    stop,
    refreshOverview,
    syncFromBestPeer,
    getSnapshot,
  };
}

module.exports = { createClusterSync };

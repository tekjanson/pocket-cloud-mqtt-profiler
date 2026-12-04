"use strict";

const http = require("http");
const { URL } = require("url");

function normalizeHosts(list) {
  const out = [];
  for (const h of list) {
    const clean = String(h || "").trim();
    if (!clean || clean === "unknown" || clean === "null" || clean === "undefined") continue;
    if (out.indexOf(clean) === -1) out.push(clean);
  }
  return out;
}

function httpGetJson(rawUrl, headers = {}, timeoutMs = 4500) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (err) {
      return reject(err);
    }
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: parsed.pathname + parsed.search,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error("HTTP " + res.statusCode));
          }
          try {
            resolve(JSON.parse(text));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error("Request timed out"));
    });
    req.on("error", reject);
    req.end();
  });
}

function getSiteMqttEndpoint(key, fallback) {
  try {
    return require("../app-kit/site-config").getEndpoint(key, fallback);
  } catch {
    return fallback;
  }
}

function createBrokerDiscovery({
  clusterAgentUrl = "http://127.0.0.1:8080",
  primaryHost = getSiteMqttEndpoint("mqttPrimaryHost", "127.0.0.1"),
  fallbackHost = getSiteMqttEndpoint("mqttFallbackHost", ""),
  port = 1883,
  clusterToken = "",
  pollIntervalMs = 30000,
  onBrokerChange = null,
} = {}) {
  const agentBase = String(clusterAgentUrl || "").replace(/\/+$/, "");
  let staticPrimary = primaryHost;
  let staticFallback = fallbackHost;
  let activePort = Number(port) || 1883;
  let discoveredPrimary = null;
  let discoveredFallback = null;
  let timer = null;
  let stopped = true;
  let lastOverviewAt = null;
  let lastBrokerNodeId = null;

  function getHosts() {
    const list = normalizeHosts([discoveredPrimary, discoveredFallback, staticPrimary, staticFallback]);
    return list.length ? list : ["127.0.0.1"];
  }

  function getPort() {
    return activePort;
  }

  function updateStatic({ primaryHost: p, fallbackHost: fb, port: nextPort } = {}) {
    if (p !== undefined) staticPrimary = p;
    if (fb !== undefined) staticFallback = fb;
    if (nextPort !== undefined && Number(nextPort) > 0) activePort = Number(nextPort);
  }

  async function refreshNow() {
    if (!agentBase) return null;
    const prevKey = getHosts().join(",") + ":" + activePort;
    try {
      const headers = {};
      if (clusterToken) headers["X-Cluster-Token"] = clusterToken;
      const overview = await httpGetJson(`${agentBase}/api/cluster/overview`, headers, 4500);
      lastOverviewAt = new Date().toISOString();
      const apps = (overview && Array.isArray(overview.apps) && overview.apps) || [];
      let active = null;
      let activeEntry = null;
      for (const a of apps) {
        if (!a || !["mosquitto", "mqtt"].includes(a.name) && !["mosquitto", "mqtt"].includes(a.containerName)) continue;
        if (!Array.isArray(a.instances)) continue;
        const found = a.instances.find((i) => i && i.online && i.state === "run");
        if (found) {
          active = found;
          activeEntry = a;
          break;
        }
      }
      if (active) {
        discoveredPrimary = active.lanIp && active.lanIp !== "unknown" ? active.lanIp : active.tailscaleIp || null;
        discoveredFallback = active.tailscaleIp && active.tailscaleIp !== "unknown" ? active.tailscaleIp : null;
        lastBrokerNodeId = active.nodeId || null;
        if (activeEntry && activeEntry.port && Number(activeEntry.port) > 0) {
          activePort = Number(activeEntry.port);
        }
      }
      const nextHosts = getHosts();
      const nextKey = nextHosts.join(",") + ":" + activePort;
      if (nextKey !== prevKey && typeof onBrokerChange === "function") {
        onBrokerChange({ hosts: nextHosts, port: activePort, nodeId: lastBrokerNodeId });
      }
      return overview;
    } catch {
      return null;
    }
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    refreshNow().catch(() => {});
    if (agentBase && pollIntervalMs > 0) {
      timer = setInterval(() => {
        if (!stopped) refreshNow().catch(() => {});
      }, pollIntervalMs);
      if (typeof timer.unref === "function") timer.unref();
    }
  }

  function stop() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    start,
    stop,
    refreshNow,
    updateStatic,
    getHosts,
    getPort,
    getMeta: () => ({ lastOverviewAt, lastBrokerNodeId }),
  };
}

module.exports = {
  createBrokerDiscovery,
  normalizeHosts,
};

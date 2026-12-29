"use strict";

const crypto = require("crypto");
const { getEndpoint } = require("./site-config");
const { resolveClusterToken } = require("./runtime");

const HUD_MQTT_TOPICS = Object.freeze({
  push: "pocketcloud/v1/hud/push",
  scene: "pocketcloud/v1/hud/scene",
  toast: "pocketcloud/v1/hud/toast",
  clear: "pocketcloud/v1/hud/clear",
  channelsPrefix: "pocketcloud/v1/hud/channels",
  channelsFilter: "pocketcloud/v1/hud/channels/+",
  g2FinderHud: "pocketcloud/v1/g2/hud",
  cmdDomain: "hud",
  cmdScope: "even-caster",
});

function cleanBaseUrl(raw) {
  const s = String(raw || "").trim().replace(/\/+$/, "");
  return s || "";
}

function sanitizeChannelId(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
}

function makePushId() {
  return `hud_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
}

/**
 * Universal Pocket Cloud Even G2 HUD Client.
 * Supports HTTP primary delivery to even-caster (:4100/even-caster) with cluster-gateway fallback,
 * MQTT topic fallback, and retained channel snapshots for distributed Pocket Cloud apps.
 */
function createHudClient({
  evenCasterUrl = null,
  clusterAgentUrl = process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080",
  bus = null,
  getBus = null,
  source = "pocket-cloud",
  fetchFn = null,
  timeoutMs = 4500,
} = {}) {
  const doFetch = fetchFn || global.fetch;

  function resolveCandidateUrls() {
    const rawExplicit = typeof evenCasterUrl === "function" ? evenCasterUrl() : evenCasterUrl;
    const cleanAgent = cleanBaseUrl(clusterAgentUrl || "http://127.0.0.1:8080");
    const candidates = [
      cleanBaseUrl(rawExplicit),
      cleanBaseUrl(process.env.EVEN_CASTER_URL),
      cleanBaseUrl(getEndpoint("evenCasterUrl", "")),
      "http://127.0.0.1:4100/even-caster",
      cleanAgent ? `${cleanAgent}/even-caster` : "",
    ].filter(Boolean);
    const out = [];
    for (const url of candidates) {
      if (!out.includes(url)) out.push(url);
    }
    return out;
  }

  function resolveBus() {
    const b = typeof getBus === "function" ? getBus() : null;
    return b || bus || null;
  }

  function makeHeaders(extra = {}) {
    const headers = { ...extra };
    const tok = resolveClusterToken();
    if (tok) headers["X-Cluster-Token"] = tok;
    return headers;
  }

  function buildEnvelope(payload = {}) {
    const env = { ...payload };
    env.pushId = String(payload.pushId || makePushId());
    env.source = String(payload.source || source || "pocket-cloud").trim();
    env.sentAt = payload.sentAt || new Date().toISOString();
    if (payload.channel) {
      const ch = sanitizeChannelId(payload.channel);
      if (ch) env.channel = ch;
    }
    return env;
  }

  async function requestJson(method, relPath, body = undefined) {
    if (typeof doFetch !== "function") {
      return { ok: false, url: "", status: 0, data: null, error: "fetch unavailable" };
    }
    const candidates = resolveCandidateUrls();
    let lastError = "No Even Caster URL configured";
    let lastStatus = 0;

    for (const base of candidates) {
      const targetUrl = `${base}${relPath.startsWith("/") ? relPath : `/${relPath}`}`;
      try {
        const res = await doFetch(targetUrl, {
          method,
          headers: makeHeaders(body !== undefined ? { "Content-Type": "application/json" } : {}),
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(timeoutMs),
        });
        const data = await res.json().catch(() => ({}));
        if (res && res.ok) {
          return { ok: true, url: base, status: res.status, data };
        }
        lastStatus = res ? res.status : 0;
        lastError = (data && data.error) || `HTTP ${lastStatus}`;
        if (lastStatus >= 400 && lastStatus < 500 && lastStatus !== 404) {
          return { ok: false, url: base, status: lastStatus, data, error: lastError };
        }
      } catch (err) {
        lastError = err && err.message ? err.message : String(err);
      }
    }
    return { ok: false, url: candidates[0] || "", status: lastStatus, data: null, error: lastError };
  }

  function publishRetainedChannel(envelope) {
    const activeBus = resolveBus();
    if (!envelope.channel || !activeBus || typeof activeBus.publish !== "function") return null;
    try {
      return activeBus.publish(`${HUD_MQTT_TOPICS.channelsPrefix}/${envelope.channel}`, envelope, {
        retain: true,
        qos: 0,
      });
    } catch {
      return null;
    }
  }

  async function push(payload = {}, { transport = "auto" } = {}) {
    const envelope = buildEnvelope(payload);
    let httpRes = null;

    if (transport !== "mqtt" && typeof doFetch === "function") {
      httpRes = await requestJson("POST", "/api/hud/push", envelope);
      if (httpRes.ok) {
        if (envelope.channel) {
          publishRetainedChannel(envelope);
        }
        return {
          ok: true,
          transport: "http",
          url: httpRes.url,
          status: httpRes.status,
          data: httpRes.data,
          pushId: envelope.pushId,
        };
      }
    }

    const activeBus = resolveBus();
    if (transport !== "http" && activeBus && typeof activeBus.publish === "function") {
      try {
        const pub = activeBus.publish(HUD_MQTT_TOPICS.push, envelope, { retain: false, qos: 0 });
        if (envelope.channel) {
          publishRetainedChannel(envelope);
        }
        const ok = Boolean(pub && (pub.ok || pub.queued));
        return {
          ok,
          transport: "mqtt",
          queued: Boolean(pub && pub.queued),
          pushId: envelope.pushId,
          error: ok ? undefined : (pub && pub.error) || (httpRes && httpRes.error) || "MQTT publish failed",
        };
      } catch (err) {
        return {
          ok: false,
          transport: "mqtt",
          pushId: envelope.pushId,
          error: err && err.message ? err.message : String(err),
        };
      }
    }

    return {
      ok: false,
      transport: "none",
      url: httpRes ? httpRes.url : "",
      status: httpRes ? httpRes.status : 0,
      pushId: envelope.pushId,
      error: (httpRes && httpRes.error) || "Even Caster HTTP and MQTT bus unavailable",
    };
  }

  function pushScene(scene = {}, opts = {}) {
    return push({ ...scene, kind: "scene" }, opts);
  }

  function pushDashboard(dashboard = {}, opts = {}) {
    return push({ ...dashboard, kind: "dashboard", replace: dashboard.replace !== false }, opts);
  }

  function pushToast(toast = {}, opts = {}) {
    return push({ ...toast, kind: "toast" }, opts);
  }

  function clear(opts = {}) {
    return push({ kind: "clear", force: opts.force !== false }, opts);
  }

  function getHealth() {
    return requestJson("GET", "/api/health");
  }

  function getState() {
    return requestJson("GET", "/api/state");
  }

  function getChannels() {
    return requestJson("GET", "/api/hud/channels");
  }

  return {
    resolveCandidateUrls,
    push,
    pushScene,
    pushDashboard,
    pushToast,
    clear,
    getHealth,
    getState,
    getChannels,
  };
}

module.exports = {
  HUD_MQTT_TOPICS,
  sanitizeChannelId,
  createHudClient,
};

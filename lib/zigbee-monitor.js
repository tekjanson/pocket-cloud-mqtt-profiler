"use strict";

const fs = require("fs");
const path = require("path");

const BUCKET_MS = 15 * 60 * 1000;
const MAX_BUCKETS = 96;
const MAX_RECENT_COMMANDS = 120;
const MAX_RECENT_ERRORS = 120;
const MAX_BUCKET_LATENCIES = 200;
const ACTION_CORRELATE_MS = 4000;
const ACTION_DEDUP_MS = 300;
const COMMAND_TIMEOUT_MS = 15000;
const SLOW_E2E_MS = 1500;
const LOW_LQI_THRESHOLD = 80;

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data), "utf8");
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function percentile(sortedNums, p) {
  if (!sortedNums.length) return null;
  const idx = Math.min(sortedNums.length - 1, Math.max(0, Math.ceil((p / 100) * sortedNums.length) - 1));
  return sortedNums[idx];
}

function bucketStartMs(ts) {
  return Math.floor(ts / BUCKET_MS) * BUCKET_MS;
}

function classifyLogError(message, level) {
  const msg = String(message || "");
  if (msg.includes("MAC_CHANNEL_ACCESS_FAILURE")) return "MAC_CHANNEL_ACCESS_FAILURE";
  if (msg.includes("NWK_NO_ROUTE")) return "NWK_NO_ROUTE";
  if (msg.includes("Timeout -") || msg.includes("after 10000ms")) return "ZCL_TIMEOUT";
  if (msg.includes("Adapter disconnected")) return "ADAPTER_DISCONNECTED";
  if (msg.includes("Failed to ping")) return "FAILED_PING";
  if (msg.includes("MAC_TRANSACTION_EXPIRED")) return "MAC_TRANSACTION_EXPIRED";
  return level === "warning" ? "Z2M_WARNING" : "Z2M_ERROR";
}

function extractDeviceFromLog(message) {
  const msg = String(message || "");
  const patterns = [
    /Publish '[^']+' '[^']+' to '([^']+)'/,
    /Failed to ping '([^']+)'/,
    /Failed to read state of '([^']+)'/,
    /Failed to configure '([^']+)'/,
    /Device '([^']+)'/,
    /to '([^']+)'/,
  ];
  for (const re of patterns) {
    const m = msg.match(re);
    if (m && m[1]) return m[1];
  }
  return null;
}

function tryParseJson(str) {
  if (typeof str !== "string") return null;
  const t = str.trim();
  if (!t || (t[0] !== "{" && t[0] !== "[")) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

function defaultHttpProbe(url) {
  return fetch(url, { method: "GET", signal: AbortSignal.timeout(3000) })
    .then((r) => r.status)
    .catch(() => 0);
}

function createZigbeeMonitor({
  dataDir,
  getConfig,
  getTapSnapshot,
  onUpdate = null,
  skipHttpProbes = false,
  probeHttp = null,
  nowFn = () => Date.now(),
  log = console.log,
} = {}) {
  const resolvedDir = path.resolve(dataDir || "/tmp/mqtt-profiler-data");
  const statePath = path.join(resolvedDir, "zigbee-monitor-state.json");
  const doHttpProbe = typeof probeHttp === "function" ? probeHttp : defaultHttpProbe;

  const buckets = new Map();
  const deviceStats = new Map();
  const topicCounts = new Map();
  const pendingCommands = new Map();
  const recentActions = [];
  const lastActionDedup = new Map();

  let recentCommands = [];
  let recentErrors = [];
  let bridgeState = "unknown";
  let watchdogHealth = null;
  let httpHealth = { z2m: null, nodered: null, ha: null, checkedAt: null };
  let dirty = false;
  let sweepTimer = null;
  let flushTimer = null;
  let probeTimer = null;
  let probeInFlight = false;
  let lastEmitMs = 0;

  function pruneOldBuckets(nowMs) {
    const cutoff = bucketStartMs(nowMs) - (MAX_BUCKETS - 1) * BUCKET_MS;
    for (const key of buckets.keys()) {
      if (key < cutoff) buckets.delete(key);
    }
    if (buckets.size > MAX_BUCKETS) {
      const sortedKeys = Array.from(buckets.keys()).sort((a, b) => a - b);
      const excess = sortedKeys.length - MAX_BUCKETS;
      for (let i = 0; i < excess; i += 1) {
        buckets.delete(sortedKeys[i]);
      }
    }
  }

  function ensureBucket(ts) {
    const startMs = bucketStartMs(ts);
    let b = buckets.get(startMs);
    if (!b) {
      b = {
        startMs,
        buttonPresses: 0,
        cmdTotal: 0,
        cmdOk: 0,
        cmdFail: 0,
        slowCmds: 0,
        e2eMs: [],
        nodeRedMs: [],
        rfMs: [],
        z2mErrors: 0,
        z2mWarnings: 0,
        rejoins: 0,
        bridgeOfflineCount: 0,
        errorTypes: {},
        mqttPublishes: 0,
        minLqi: null,
        lowLqiSeen: 0,
        httpDegraded: 0,
      };
      buckets.set(startMs, b);
      pruneOldBuckets(ts);
    }
    return b;
  }

  function getDeviceStat(name) {
    const key = String(name || "").trim();
    if (!key) return null;
    let d = deviceStats.get(key);
    if (!d) {
      d = {
        device: key,
        errors: 0,
        warnings: 0,
        timeouts: 0,
        rejoins: 0,
        slowCmds: 0,
        lastLqi: null,
        lastSeenMs: null,
        lastErrorAt: null,
        lastErrorType: null,
      };
      deviceStats.set(key, d);
    }
    return d;
  }

  function loadState() {
    const saved = readJsonSafe(statePath);
    if (!saved || typeof saved !== "object") return;
    if (Array.isArray(saved.buckets)) {
      for (const b of saved.buckets) {
        if (b && Number.isFinite(b.startMs)) {
          buckets.set(b.startMs, {
            startMs: b.startMs,
            buttonPresses: Number(b.buttonPresses || 0),
            cmdTotal: Number(b.cmdTotal || 0),
            cmdOk: Number(b.cmdOk || 0),
            cmdFail: Number(b.cmdFail || 0),
            slowCmds: Number(b.slowCmds || 0),
            e2eMs: Array.isArray(b.e2eMs) ? b.e2eMs.slice(-MAX_BUCKET_LATENCIES) : [],
            nodeRedMs: Array.isArray(b.nodeRedMs) ? b.nodeRedMs.slice(-MAX_BUCKET_LATENCIES) : [],
            rfMs: Array.isArray(b.rfMs) ? b.rfMs.slice(-MAX_BUCKET_LATENCIES) : [],
            z2mErrors: Number(b.z2mErrors || 0),
            z2mWarnings: Number(b.z2mWarnings || 0),
            rejoins: Number(b.rejoins || 0),
            bridgeOfflineCount: Number(b.bridgeOfflineCount || 0),
            errorTypes: b.errorTypes && typeof b.errorTypes === "object" ? { ...b.errorTypes } : {},
            mqttPublishes: Number(b.mqttPublishes || 0),
            minLqi: b.minLqi === null || b.minLqi === undefined ? null : Number(b.minLqi),
            lowLqiSeen: Number(b.lowLqiSeen || 0),
            httpDegraded: Number(b.httpDegraded || 0),
          });
        }
      }
      pruneOldBuckets(nowFn());
    }
    if (Array.isArray(saved.recentCommands)) {
      recentCommands = saved.recentCommands.slice(0, MAX_RECENT_COMMANDS);
    }
    if (Array.isArray(saved.recentErrors)) {
      recentErrors = saved.recentErrors.slice(0, MAX_RECENT_ERRORS);
    }
    if (Array.isArray(saved.deviceStats)) {
      for (const d of saved.deviceStats) {
        if (d && d.device) deviceStats.set(d.device, d);
      }
    }
    if (Array.isArray(saved.topTopics)) {
      for (const [t, c] of saved.topTopics) {
        if (t && Number.isFinite(c)) topicCounts.set(t, c);
      }
    }
    if (typeof saved.bridgeState === "string") bridgeState = saved.bridgeState;
    if (saved.watchdogHealth) watchdogHealth = saved.watchdogHealth;
    if (saved.httpHealth) httpHealth = saved.httpHealth;
  }

  function saveState() {
    if (!dirty) return;
    try {
      pruneOldBuckets(nowFn());
      const topTopics = Array.from(topicCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 40);
      writeJsonAtomic(statePath, {
        version: 1,
        savedAt: nowFn(),
        bridgeState,
        watchdogHealth,
        httpHealth,
        buckets: Array.from(buckets.values()).sort((a, b) => a.startMs - b.startMs),
        recentCommands: recentCommands.slice(0, MAX_RECENT_COMMANDS),
        recentErrors: recentErrors.slice(0, MAX_RECENT_ERRORS),
        deviceStats: Array.from(deviceStats.values()).slice(0, 200),
        topTopics,
      });
      dirty = false;
    } catch (err) {
      log(`[zigbee-monitor] state save error: ${err.message}`);
    }
  }

  function notifyUpdate(reason) {
    if (typeof onUpdate !== "function") return;
    const nowMs = nowFn();
    if (reason === "telemetry" && nowMs - lastEmitMs < 2000) return;
    lastEmitMs = nowMs;
    try {
      onUpdate({ reason, snapshot: getSnapshot() });
    } catch {}
  }

  function pushRecentError(entry) {
    recentErrors.unshift(entry);
    if (recentErrors.length > MAX_RECENT_ERRORS) {
      recentErrors.length = MAX_RECENT_ERRORS;
    }
    dirty = true;
  }

  function pushRecentCommand(entry) {
    recentCommands.unshift(entry);
    if (recentCommands.length > MAX_RECENT_COMMANDS) {
      recentCommands.length = MAX_RECENT_COMMANDS;
    }
    dirty = true;
  }

  function resolvePendingCommand(target, ts, { ok, errorType = null, desiredState = null, observedState = null }) {
    const cmd = pendingCommands.get(target);
    if (!cmd) return;
    pendingCommands.delete(target);

    const bucket = ensureBucket(cmd.ts);
    bucket.cmdTotal += 1;
    const setToConfirmMs = Math.max(0, Math.round(ts - cmd.ts));
    const totalE2eMs = cmd.actionTs ? Math.max(0, Math.round(ts - cmd.actionTs)) : setToConfirmMs;

    if (ok) {
      bucket.cmdOk += 1;
      if (bucket.e2eMs.length < MAX_BUCKET_LATENCIES) bucket.e2eMs.push(totalE2eMs);
      if (cmd.actionToSetMs !== null && bucket.nodeRedMs.length < MAX_BUCKET_LATENCIES) {
        bucket.nodeRedMs.push(cmd.actionToSetMs);
      }
      if (bucket.rfMs.length < MAX_BUCKET_LATENCIES) bucket.rfMs.push(setToConfirmMs);
      if (totalE2eMs >= SLOW_E2E_MS) {
        bucket.slowCmds += 1;
        const dev = getDeviceStat(target);
        if (dev) dev.slowCmds += 1;
      }
    } else {
      bucket.cmdFail += 1;
      const dev = getDeviceStat(target);
      if (dev) {
        dev.timeouts += 1;
        dev.lastErrorAt = ts;
        dev.lastErrorType = errorType || "NO_CONFIRM_15S";
      }
    }

    pushRecentCommand({
      ts,
      remote: cmd.remote,
      action: cmd.action,
      target,
      desiredState: desiredState || cmd.desiredState,
      observedState,
      actionToSetMs: cmd.actionToSetMs,
      setToConfirmMs,
      totalE2eMs,
      ok,
      slow: ok && totalE2eMs >= SLOW_E2E_MS,
      errorType,
    });
    notifyUpdate("command");
  }

  function sweepExpiredCommands(nowMs = nowFn()) {
    for (const [target, cmd] of pendingCommands.entries()) {
      if (nowMs - cmd.ts >= COMMAND_TIMEOUT_MS) {
        resolvePendingCommand(target, cmd.ts + COMMAND_TIMEOUT_MS, {
          ok: false,
          errorType: "NO_CONFIRM_15S",
        });
      }
    }
  }

  function recordButtonAction(ts, remote, actionStr) {
    const cleanAction = String(actionStr || "").trim();
    if (!remote || !cleanAction) return;
    const dedupKey = `${remote}|${cleanAction}`;
    const prev = lastActionDedup.get(dedupKey);
    if (prev && ts - prev < ACTION_DEDUP_MS) return;
    lastActionDedup.set(dedupKey, ts);
    if (lastActionDedup.size > 64) {
      for (const [k, v] of lastActionDedup.entries()) {
        if (ts - v > 10000) lastActionDedup.delete(k);
      }
    }

    const bucket = ensureBucket(ts);
    bucket.buttonPresses += 1;
    recentActions.push({ ts, remote, action: cleanAction });
    while (recentActions.length > 0 && ts - recentActions[0].ts > ACTION_CORRELATE_MS) {
      recentActions.shift();
    }
    dirty = true;
  }

  function observePacket(pkt) {
    if (!pkt || !pkt.topic) return;
    const topic = String(pkt.topic);
    const ts = Number(pkt.ts || nowFn());
    const retain = Boolean(pkt.retain);
    const payloadStr = typeof pkt.payload === "string" ? pkt.payload : String(pkt.payload || "");

    const bucket = ensureBucket(ts);
    if (!retain) {
      bucket.mqttPublishes += 1;
      topicCounts.set(topic, (topicCounts.get(topic) || 0) + 1);
      if (topicCounts.size > 400) {
        const sorted = Array.from(topicCounts.entries()).sort((a, b) => b[1] - a[1]).slice(0, 200);
        topicCounts.clear();
        for (const [k, v] of sorted) topicCounts.set(k, v);
      }
      dirty = true;
    }

    if (topic === "pocketcloud/v1/health/zigbee2mqtt") {
      const obj = tryParseJson(payloadStr);
      if (obj) {
        watchdogHealth = obj;
        dirty = true;
      }
      return;
    }

    if (!topic.startsWith("zigbee2mqtt/")) return;
    const rel = topic.slice("zigbee2mqtt/".length);
    if (!rel) return;

    if (rel === "bridge/state") {
      const obj = tryParseJson(payloadStr);
      const nextState = obj && typeof obj.state === "string" ? obj.state : payloadStr.trim();
      if (nextState && nextState !== bridgeState) {
        if (nextState === "offline") {
          bucket.bridgeOfflineCount += 1;
          pushRecentError({
            ts,
            kind: "bridge_offline",
            errorType: "BRIDGE_OFFLINE",
            device: "bridge",
            message: "Zigbee2MQTT bridge went offline",
          });
          notifyUpdate("error");
        }
        bridgeState = nextState;
        dirty = true;
      }
      return;
    }

    if (retain) return;

    if (rel === "bridge/event") {
      const obj = tryParseJson(payloadStr);
      if (obj && obj.type === "device_announce") {
        const devName = (obj.data && (obj.data.friendly_name || obj.data.ieee_address)) || "unknown";
        bucket.rejoins += 1;
        const dev = getDeviceStat(devName);
        if (dev) dev.rejoins += 1;
        pushRecentError({
          ts,
          kind: "rejoin",
          errorType: "DEVICE_ANNOUNCE",
          device: devName,
          message: `Device rejoined/announced (${devName})`,
        });
        notifyUpdate("error");
      }
      return;
    }

    if (rel === "bridge/logging") {
      const obj = tryParseJson(payloadStr);
      if (!obj || (obj.level !== "error" && obj.level !== "warning")) return;
      const errType = classifyLogError(obj.message, obj.level);
      const devName = extractDeviceFromLog(obj.message);
      if (obj.level === "error") bucket.z2mErrors += 1;
      else bucket.z2mWarnings += 1;
      bucket.errorTypes[errType] = (bucket.errorTypes[errType] || 0) + 1;

      if (devName) {
        const dev = getDeviceStat(devName);
        if (dev) {
          if (obj.level === "error") dev.errors += 1;
          else dev.warnings += 1;
          dev.lastErrorAt = ts;
          dev.lastErrorType = errType;
        }
        if (obj.level === "error" && pendingCommands.has(devName)) {
          resolvePendingCommand(devName, ts, { ok: false, errorType: errType });
        }
      }

      pushRecentError({
        ts,
        kind: obj.level,
        errorType: errType,
        device: devName || "zigbee2mqtt",
        message: String(obj.message || "").slice(0, 260),
      });
      notifyUpdate("error");
      return;
    }

    if (rel.startsWith("bridge/")) return;

    if (rel.endsWith("/action")) {
      const remote = rel.slice(0, -"/action".length);
      const obj = tryParseJson(payloadStr);
      const actionStr = obj && typeof obj.action === "string" ? obj.action : payloadStr;
      recordButtonAction(ts, remote, actionStr);
      return;
    }

    if (rel.endsWith("/set")) {
      const target = rel.slice(0, -"/set".length);
      if (!target || target.includes("/")) return;
      const obj = tryParseJson(payloadStr);
      const desiredState = obj && typeof obj.state === "string" ? obj.state.toUpperCase() : null;

      let matchedAction = null;
      for (let i = recentActions.length - 1; i >= 0; i -= 1) {
        const a = recentActions[i];
        if (ts - a.ts <= ACTION_CORRELATE_MS && ts >= a.ts) {
          matchedAction = a;
          break;
        }
      }

      pendingCommands.set(target, {
        ts,
        target,
        desiredState,
        actionTs: matchedAction ? matchedAction.ts : null,
        remote: matchedAction ? matchedAction.remote : null,
        action: matchedAction ? matchedAction.action : null,
        actionToSetMs: matchedAction ? Math.max(0, Math.round(ts - matchedAction.ts)) : null,
      });
      return;
    }

    if (rel.includes("/")) return;

    const obj = tryParseJson(payloadStr);
    if (!obj || typeof obj !== "object") return;

    if (typeof obj.action === "string" && obj.action.trim()) {
      recordButtonAction(ts, rel, obj.action);
    }

    if (typeof obj.linkquality === "number") {
      const lqi = Math.round(obj.linkquality);
      const dev = getDeviceStat(rel);
      if (dev) {
        dev.lastLqi = lqi;
        dev.lastSeenMs = ts;
      }
      if (bucket.minLqi === null || lqi < bucket.minLqi) bucket.minLqi = lqi;
      if (lqi < LOW_LQI_THRESHOLD) bucket.lowLqiSeen += 1;
      dirty = true;
    }

    const pending = pendingCommands.get(rel);
    if (pending) {
      const obsState = typeof obj.state === "string" ? obj.state.toUpperCase() : null;
      const matchesDesired =
        !pending.desiredState ||
        pending.desiredState === "TOGGLE" ||
        (obsState && obsState === pending.desiredState);
      if (matchesDesired && (obsState || typeof obj.brightness === "number")) {
        resolvePendingCommand(rel, ts, {
          ok: true,
          desiredState: pending.desiredState,
          observedState: obsState,
        });
      }
    }
  }

  async function runInfraProbe() {
    if (probeInFlight) return httpHealth;
    probeInFlight = true;
    try {
      const cfg = typeof getConfig === "function" ? getConfig() : {};
      const z2mUrl = cfg.z2mUrl || "http://127.0.0.1:8081";
      const nrUrl = cfg.noderedUrl || "http://127.0.0.1:1880";
      const haUrl = cfg.haUrl || "http://127.0.0.1:8123";
      const [z2m, nodered, ha] = await Promise.all([
        doHttpProbe(z2mUrl),
        doHttpProbe(nrUrl),
        doHttpProbe(haUrl),
      ]);
      httpHealth = { z2m, nodered, ha, checkedAt: new Date(nowFn()).toISOString() };
      if ((z2m !== 200 || nodered !== 200) && z2m !== null) {
        const b = ensureBucket(nowFn());
        b.httpDegraded += 1;
      }
      dirty = true;
      notifyUpdate("probe");
      return httpHealth;
    } finally {
      probeInFlight = false;
    }
  }

  function computeBucketStatus(b) {
    if (b.bridgeOfflineCount > 0 || b.cmdFail > 0 || b.z2mErrors >= 3 || b.httpDegraded > 0) return "bad";
    if (b.z2mErrors > 0 || b.z2mWarnings >= 3 || b.slowCmds > 0 || b.rejoins >= 2) return "warn";
    return "ok";
  }

  function buildDiagnosis(scorecard, infra, lowLqiDevices, worstDevices) {
    const findings = [];
    let bottleneck = "none";

    const infraBad =
      !infra.mqttConnected ||
      infra.bridgeState === "offline" ||
      (infra.http.z2m !== null && infra.http.z2m !== 200) ||
      (infra.http.nodered !== null && infra.http.nodered !== 200);

    const rfBad =
      scorecard.z2mErrors24h > 0 ||
      scorecard.cmdFail > 0 ||
      (scorecard.p95RfMs !== null && scorecard.p95RfMs >= SLOW_E2E_MS) ||
      (scorecard.p50RfMs !== null && scorecard.p50RfMs >= SLOW_E2E_MS);

    const nrBad = scorecard.p50NodeRedMs !== null && scorecard.p50NodeRedMs >= 500;

    if (!infra.mqttConnected) findings.push(`MQTT tap disconnected (${infra.mqttHost}:${infra.mqttPort})`);
    if (infra.bridgeState === "offline") findings.push("Zigbee2MQTT bridge reports offline");
    if (infra.http.z2m !== null && infra.http.z2m !== 200) findings.push(`Z2M HTTP=${infra.http.z2m}`);
    if (infra.http.nodered !== null && infra.http.nodered !== 200) findings.push(`Node-RED HTTP=${infra.http.nodered}`);

    if (nrBad) {
      findings.push(`Button -> Node-RED /set latency elevated (p50 ${scorecard.p50NodeRedMs}ms)`);
    } else if (scorecard.p50NodeRedMs !== null) {
      findings.push(`Button -> Node-RED /set is fast (p50 ${scorecard.p50NodeRedMs}ms)`);
    }

    if (scorecard.p95RfMs !== null && scorecard.p95RfMs >= SLOW_E2E_MS) {
      findings.push(`Zigbee RF execution slow (p50 ${scorecard.p50RfMs}ms, p95 ${scorecard.p95RfMs}ms, max ${scorecard.maxE2eMs}ms)`);
    }
    if (scorecard.errorTypes24h.MAC_CHANNEL_ACCESS_FAILURE) {
      findings.push(`${scorecard.errorTypes24h.MAC_CHANNEL_ACCESS_FAILURE}x MAC_CHANNEL_ACCESS_FAILURE (2.4GHz RF interference)`);
    }
    if (scorecard.errorTypes24h.ZCL_TIMEOUT || scorecard.errorTypes24h.NWK_NO_ROUTE) {
      findings.push(
        `${scorecard.errorTypes24h.ZCL_TIMEOUT || 0}x ZCL_TIMEOUT, ${scorecard.errorTypes24h.NWK_NO_ROUTE || 0}x NWK_NO_ROUTE`
      );
    }
    if (scorecard.rejoins24h > 0) {
      findings.push(`${scorecard.rejoins24h}x device_announce rejoins in rolling 24h window`);
    }
    if (lowLqiDevices.length) {
      findings.push(
        `${lowLqiDevices.length} low-LQI device(s): ${lowLqiDevices.slice(0, 4).map((d) => `${d.device}(${d.lastLqi})`).join(", ")}`
      );
    }
    if (worstDevices.length && worstDevices[0].errors + worstDevices[0].timeouts > 0) {
      findings.push(
        `Top failing device: ${worstDevices[0].device} (${worstDevices[0].errors} err, ${worstDevices[0].timeouts} timeout)`
      );
    }

    if (infraBad && (rfBad || nrBad)) bottleneck = "mixed";
    else if (infraBad) bottleneck = "infra";
    else if (rfBad && nrBad) bottleneck = "mixed";
    else if (nrBad) bottleneck = "nodered_mqtt";
    else if (rfBad) bottleneck = "zigbee_rf";

    let summary = "Zigbee mesh and button automations are healthy.";
    if (bottleneck === "infra") {
      summary = `Infrastructure fault: ${findings.slice(0, 2).join("; ")}.`;
    } else if (bottleneck === "nodered_mqtt") {
      summary = `Automation bottleneck in Node-RED/MQTT (button -> /set p50=${scorecard.p50NodeRedMs}ms).`;
    } else if (bottleneck === "zigbee_rf") {
      summary = `Bottleneck is Zigbee RF / mesh congestion (Node-RED p50=${scorecard.p50NodeRedMs ?? "-"}ms vs RF p95=${scorecard.p95RfMs ?? "-"}ms).`;
    } else if (bottleneck === "mixed") {
      summary = `Mixed infrastructure/RF degradation detected (${findings[0] || "see findings"}).`;
    }

    return { summary, bottleneck, findings };
  }

  function getSnapshot() {
    const nowMs = nowFn();
    sweepExpiredCommands(nowMs);
    pruneOldBuckets(nowMs);

    const bucketList = Array.from(buckets.values()).sort((a, b) => a.startMs - b.startMs);
    const allE2e = [];
    const allNr = [];
    const allRf = [];
    const errorTypes24h = {};
    let healthyBuckets = 0;
    let cmdTotal = 0;
    let cmdOk = 0;
    let cmdFail = 0;
    let slowCmdCount = 0;
    let z2mErrors24h = 0;
    let z2mWarnings24h = 0;
    let rejoins24h = 0;
    let buttonPresses24h = 0;
    let mqttPublishes24h = 0;

    const compactBuckets = bucketList.map((b) => {
      const status = computeBucketStatus(b);
      if (status !== "bad") healthyBuckets += 1;
      cmdTotal += b.cmdTotal;
      cmdOk += b.cmdOk;
      cmdFail += b.cmdFail;
      slowCmdCount += b.slowCmds;
      z2mErrors24h += b.z2mErrors;
      z2mWarnings24h += b.z2mWarnings;
      rejoins24h += b.rejoins;
      buttonPresses24h += b.buttonPresses;
      mqttPublishes24h += b.mqttPublishes;
      for (const v of b.e2eMs) allE2e.push(v);
      for (const v of b.nodeRedMs) allNr.push(v);
      for (const v of b.rfMs) allRf.push(v);
      for (const [k, c] of Object.entries(b.errorTypes || {})) {
        errorTypes24h[k] = (errorTypes24h[k] || 0) + c;
      }
      const bE2e = [...b.e2eMs].sort((x, y) => x - y);
      return {
        startMs: b.startMs,
        status,
        buttonPresses: b.buttonPresses,
        cmdTotal: b.cmdTotal,
        cmdOk: b.cmdOk,
        cmdFail: b.cmdFail,
        slowCmds: b.slowCmds,
        p50E2eMs: percentile(bE2e, 50),
        maxE2eMs: bE2e.length ? bE2e[bE2e.length - 1] : null,
        z2mErrors: b.z2mErrors,
        z2mWarnings: b.z2mWarnings,
        rejoins: b.rejoins,
        mqttPublishes: b.mqttPublishes,
        minLqi: b.minLqi,
      };
    });

    allE2e.sort((a, b) => a - b);
    allNr.sort((a, b) => a - b);
    allRf.sort((a, b) => a - b);

    const tap = typeof getTapSnapshot === "function" ? getTapSnapshot() : {};
    const infra = {
      mqttConnected: Boolean(tap.connected),
      mqttHost: tap.activeHost || null,
      mqttPort: tap.port || 1883,
      mqttReconnects: Number(tap.reconnectCount || 0),
      bridgeState,
      watchdog: watchdogHealth,
      http: httpHealth,
    };

    const scorecard = {
      healthyBuckets,
      totalBuckets: compactBuckets.length,
      healthyBucketRatePct: compactBuckets.length ? Number(((healthyBuckets / compactBuckets.length) * 100).toFixed(1)) : 100,
      cmdTotal,
      cmdOk,
      cmdFail,
      cmdSuccessRatePct: cmdTotal ? Number(((cmdOk / cmdTotal) * 100).toFixed(1)) : 100,
      slowCmdCount,
      p50E2eMs: percentile(allE2e, 50),
      p95E2eMs: percentile(allE2e, 95),
      maxE2eMs: allE2e.length ? allE2e[allE2e.length - 1] : null,
      p50NodeRedMs: percentile(allNr, 50),
      p50RfMs: percentile(allRf, 50),
      p95RfMs: percentile(allRf, 95),
      z2mErrors24h,
      z2mWarnings24h,
      rejoins24h,
      errorTypes24h,
      buttonPresses24h,
      mqttPublishes24h,
    };

    const allDevs = Array.from(deviceStats.values());
    const worstDevices = allDevs
      .filter((d) => d.errors + d.timeouts + d.rejoins + d.slowCmds > 0)
      .sort((a, b) => (b.errors * 3 + b.timeouts * 3 + b.rejoins * 2 + b.slowCmds) - (a.errors * 3 + a.timeouts * 3 + a.rejoins * 2 + a.slowCmds))
      .slice(0, 12);

    const lowLqiDevices = allDevs
      .filter((d) => typeof d.lastLqi === "number" && d.lastLqi < LOW_LQI_THRESHOLD)
      .sort((a, b) => a.lastLqi - b.lastLqi)
      .slice(0, 12);

    const topTopics = Array.from(topicCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([topic, count]) => ({ topic, count }));

    const diagnosis = buildDiagnosis(scorecard, infra, lowLqiDevices, worstDevices);
    let status = "healthy";
    if (diagnosis.bottleneck === "infra" || !infra.mqttConnected || infra.bridgeState === "offline" || scorecard.cmdSuccessRatePct < 80) {
      status = "critical";
    } else if (diagnosis.bottleneck !== "none" || z2mErrors24h > 0 || slowCmdCount > 0) {
      status = "degraded";
    }

    return {
      status,
      updatedAt: new Date(nowMs).toISOString(),
      windowHours: 24,
      bucketCount: compactBuckets.length,
      targetBuckets: MAX_BUCKETS,
      scorecard,
      diagnosis,
      infra,
      buckets: compactBuckets,
      recentCommands: recentCommands.slice(0, 40),
      recentErrors: recentErrors.slice(0, 40),
      worstDevices,
      lowLqiDevices,
      topTopics,
      pendingCount: pendingCommands.size,
    };
  }

  function getHealthSummary() {
    const snap = getSnapshot();
    return {
      status: snap.status,
      bridgeState: snap.infra.bridgeState,
      bucketCount: snap.bucketCount,
      cmdSuccessRatePct: snap.scorecard.cmdSuccessRatePct,
      p50E2eMs: snap.scorecard.p50E2eMs,
      p95E2eMs: snap.scorecard.p95E2eMs,
      z2mErrors24h: snap.scorecard.z2mErrors24h,
      rejoins24h: snap.scorecard.rejoins24h,
      bottleneck: snap.diagnosis.bottleneck,
    };
  }

  function start() {
    loadState();
    if (sweepTimer) clearInterval(sweepTimer);
    sweepTimer = setInterval(() => sweepExpiredCommands(), 5000);
    if (flushTimer) clearInterval(flushTimer);
    flushTimer = setInterval(() => saveState(), 30000);
    if (!skipHttpProbes) {
      runInfraProbe().catch(() => {});
      if (probeTimer) clearInterval(probeTimer);
      probeTimer = setInterval(() => runInfraProbe().catch(() => {}), 60000);
    }
  }

  function stop() {
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    if (flushTimer) {
      clearInterval(flushTimer);
      flushTimer = null;
    }
    if (probeTimer) {
      clearInterval(probeTimer);
      probeTimer = null;
    }
    sweepExpiredCommands();
    saveState();
  }

  loadState();

  return {
    start,
    stop,
    observePacket,
    runInfraProbe,
    sweepExpiredCommands,
    getSnapshot,
    getHealthSummary,
    saveState,
    statePath,
  };
}

module.exports = {
  createZigbeeMonitor,
  BUCKET_MS,
  MAX_BUCKETS,
  COMMAND_TIMEOUT_MS,
  SLOW_E2E_MS,
  LOW_LQI_THRESHOLD,
};

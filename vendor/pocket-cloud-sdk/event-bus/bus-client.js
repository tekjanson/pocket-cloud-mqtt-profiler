"use strict";

const net = require("net");
const os = require("os");
const crypto = require("crypto");
const EventEmitter = require("events");
const mqttWire = require("./mqtt-wire");
const { createBrokerDiscovery, normalizeHosts } = require("./broker-discovery");

const TOPIC_ROOT = "pocketcloud/v1";

function sha1Hex(str) {
  return crypto.createHash("sha1").update(String(str || ""), "utf8").digest("hex");
}

function makeId(prefix = "evt") {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
}

function createEventEnvelope({
  app = "cluster-app",
  instanceId = null,
  nodeId = null,
  domain = "system",
  type = "event",
  actor = "system",
  roomId = null,
  targetId = null,
  entityId = null,
  summary = "",
  data = {},
  ts = null,
} = {}) {
  const nowMs = typeof ts === "number" && Number.isFinite(ts) ? ts : Date.now();
  return {
    v: 1,
    id: makeId("evt"),
    ts: nowMs,
    iso: new Date(nowMs).toISOString(),
    app: String(app || "cluster-app"),
    instanceId: String(instanceId || nodeId || os.hostname().replace(/\.local$/i, "")),
    nodeId: String(nodeId || instanceId || os.hostname().replace(/\.local$/i, "")),
    domain: String(domain || "system"),
    type: String(type || "event"),
    actor: String(actor || "system"),
    roomId: roomId || null,
    targetId: targetId || null,
    entityId: entityId || null,
    summary: String(summary || ""),
    data: data && typeof data === "object" ? data : {},
  };
}

function getSiteMqttEndpoint(key, fallback) {
  try {
    return require("../app-kit/site-config").getEndpoint(key, fallback);
  } catch {
    return fallback;
  }
}

function createBusClient({
  app = "cluster-app",
  instanceId = null,
  nodeId = null,
  version = "1.0.0",
  url = null,
  capabilities = [],
  primaryHost = process.env.MQTT_HOST || process.env.MQTT_BROKER_HOST || getSiteMqttEndpoint("mqttPrimaryHost", "127.0.0.1"),
  fallbackHost = process.env.MQTT_FALLBACK_HOST || getSiteMqttEndpoint("mqttFallbackHost", ""),
  port = parseInt(process.env.MQTT_PORT || process.env.MQTT_BROKER_PORT || "1883", 10) || 1883,
  clusterAgentUrl = process.env.CLUSTER_AGENT_URL || "",
  clusterToken = process.env.CLUSTER_TOKEN || "",
  readOnly = false,
  autoDiscover = true,
  publishPresence = true,
  subscribeTopics = [],
  keepAliveSec = 30,
  maxOfflineQueue = 50,
} = {}) {
  const emitter = new EventEmitter();
  const resolvedNodeId = String(nodeId || process.env.NODE_ID || os.hostname().replace(/\.local$/i, "")).trim();
  const resolvedInstanceId = String(instanceId || resolvedNodeId || app).trim();
  const clientId = `${String(app).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 14)}-${resolvedInstanceId
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 14)}-${crypto.randomBytes(2).toString("hex")}`;

  const statusTopic = `${TOPIC_ROOT}/apps/${app}/${resolvedInstanceId}/status`;
  const replyPrefix = `${TOPIC_ROOT}/reply/${clientId}`;

  const discovery =
    autoDiscover && clusterAgentUrl
      ? createBrokerDiscovery({
          clusterAgentUrl,
          primaryHost,
          fallbackHost,
          port,
          clusterToken,
          onBrokerChange: ({ hosts: nextHosts, port: nextPort }) => {
            hosts = nextHosts;
            activePort = nextPort;
            if (!stopped && activeHost && nextHosts.indexOf(activeHost) === -1) {
              hostIdx = 0;
              reconnectDelayMs = 2000;
              connect();
            }
          },
        })
      : null;

  let hosts = discovery ? discovery.getHosts() : normalizeHosts([primaryHost, fallbackHost]);
  if (!hosts.length) hosts = ["127.0.0.1"];
  let activePort = Number(port) || 1883;
  let hostIdx = 0;
  let activeHost = hosts[0];

  let socket = null;
  let rxBuf = Buffer.alloc(0);
  let connected = false;
  let stopped = true;
  let nextPacketId = 1;
  let reconnectDelayMs = 2000;
  let reconnectTimer = null;
  let pingTimer = null;
  let watchdogTimer = null;

  let connectedAt = null;
  let lastMessageAt = null;
  let lastSocketActivityMs = 0;
  let lastError = null;
  let rxCount = 0;
  let txCount = 0;
  let reconnectCount = 0;

  // Topic subscriptions: Map<filter, Set<fn>>
  const subscriptions = new Map();
  // Retained topics cache for automatic re-publish on reconnect
  const retainedCache = new Map();
  // Bounded non-retained queue while offline
  const pendingQueue = [];
  // Pending command reply waiters
  const pendingReplies = new Map();
  let replySubscribed = false;

  for (const t of Array.isArray(subscribeTopics) ? subscribeTopics : []) {
    if (t && typeof t === "string" && !subscriptions.has(t)) {
      subscriptions.set(t, new Set());
    }
  }

  function allocPacketId() {
    nextPacketId = (nextPacketId % 65534) + 1;
    return nextPacketId;
  }

  function clearTimers() {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
  }

  function disconnectSocket() {
    connected = false;
    clearTimers();
    if (socket) {
      socket.removeAllListeners();
      try {
        socket.destroy();
      } catch {}
      socket = null;
    }
    rxBuf = Buffer.alloc(0);
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    if (discovery) hosts = discovery.getHosts();
    hostIdx = (hostIdx + 1) % hosts.length;
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(20000, Math.round(reconnectDelayMs * 1.5));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
    if (typeof reconnectTimer.unref === "function") reconnectTimer.unref();
  }

  function sendSubscribeWire(topics) {
    if (!connected || !socket || socket.destroyed || !topics.length) return;
    try {
      socket.write(mqttWire.buildSubscribePacket(allocPacketId(), topics));
    } catch (err) {
      lastError = err.message;
    }
  }

  function dispatchIncomingMessage(pkt) {
    const nowMs = Date.now();
    rxCount += 1;
    lastMessageAt = new Date(nowMs).toISOString();

    let json = null;
    if (pkt.message && (pkt.message[0] === "{" || pkt.message[0] === "[")) {
      try {
        json = JSON.parse(pkt.message);
      } catch {
        json = null;
      }
    }

    const msgObj = {
      ts: nowMs,
      topic: pkt.topic,
      payload: pkt.message,
      json,
      payloadBytes: pkt.payloadBytes,
      retain: pkt.retain,
      qos: pkt.qos,
    };

    if (!readOnly && pkt.topic.startsWith(`${replyPrefix}/`)) {
      const correlationId = pkt.topic.slice(replyPrefix.length + 1);
      const waiter = pendingReplies.get(correlationId);
      if (waiter) {
        clearTimeout(waiter.timer);
        pendingReplies.delete(correlationId);
        waiter.resolve(json || { ok: true, raw: pkt.message });
      }
    }

    for (const [filter, handlers] of subscriptions.entries()) {
      if (mqttWire.matchTopic(filter, pkt.topic)) {
        for (const fn of handlers) {
          try {
            fn(msgObj);
          } catch {}
        }
      }
    }

    emitter.emit("message", msgObj);
  }

  function rawPublish(topic, payload, { retain = false, qos = 0 } = {}) {
    if (readOnly) {
      throw new Error("Bus client is readOnly and cannot publish");
    }
    const cleanTopic = String(topic || "").trim();
    if (!cleanTopic) return { ok: false, error: "Missing topic" };

    let bodyStr;
    if (Buffer.isBuffer(payload)) {
      bodyStr = payload;
    } else if (payload === null || payload === undefined || payload === "") {
      bodyStr = "";
    } else if (typeof payload === "string") {
      bodyStr = payload;
    } else {
      bodyStr = JSON.stringify(payload);
    }

    if (retain) {
      if (bodyStr === "" || (Buffer.isBuffer(bodyStr) && bodyStr.length === 0)) {
        retainedCache.delete(cleanTopic);
      } else {
        retainedCache.set(cleanTopic, { topic: cleanTopic, payload: bodyStr, qos });
      }
    }

    if (!connected || !socket || socket.destroyed) {
      if (!retain && pendingQueue.length < maxOfflineQueue) {
        pendingQueue.push({ topic: cleanTopic, payload: bodyStr, retain: false, qos });
      }
      return { ok: false, queued: true, topic: cleanTopic };
    }

    try {
      const pid = qos > 0 ? allocPacketId() : null;
      socket.write(mqttWire.buildPublishPacket(cleanTopic, bodyStr, { retain, qos, packetId: pid }));
      txCount += 1;
      return { ok: true, topic: cleanTopic };
    } catch (err) {
      lastError = err.message;
      return { ok: false, error: err.message };
    }
  }

  function flushOnConnect() {
    const filters = Array.from(subscriptions.keys());
    if (filters.length) {
      sendSubscribeWire(filters);
    }

    if (readOnly) return;

    if (publishPresence) {
      rawPublish(
        statusTopic,
        {
          v: 1,
          app,
          instanceId: resolvedInstanceId,
          nodeId: resolvedNodeId,
          status: "online",
          version,
          url: url || null,
          capabilities: Array.isArray(capabilities) ? capabilities : [],
          updatedAt: new Date().toISOString(),
        },
        { retain: true, qos: 1 }
      );
    }

    for (const item of retainedCache.values()) {
      if (item.topic === statusTopic) continue;
      rawPublish(item.topic, item.payload, { retain: true, qos: item.qos });
    }

    while (pendingQueue.length && connected && socket && !socket.destroyed) {
      const next = pendingQueue.shift();
      rawPublish(next.topic, next.payload, { retain: next.retain, qos: next.qos });
    }
  }

  function connect() {
    if (stopped) return;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    disconnectSocket();
    if (discovery) {
      const discHosts = discovery.getHosts();
      if (discHosts.length) hosts = discHosts;
      activePort = discovery.getPort() || activePort;
    }
    activeHost = hosts[hostIdx % hosts.length] || hosts[0];

    const will =
      !readOnly && publishPresence
        ? {
            topic: statusTopic,
            retain: true,
            qos: 1,
            message: JSON.stringify({
              v: 1,
              app,
              instanceId: resolvedInstanceId,
              nodeId: resolvedNodeId,
              status: "offline",
              version,
              updatedAt: new Date().toISOString(),
            }),
          }
        : null;

    const s = net.createConnection({ host: activeHost, port: activePort, timeout: 8000 }, () => {
      try {
        s.setTimeout(0);
        lastSocketActivityMs = Date.now();
        s.write(mqttWire.buildConnectPacket(clientId, { keepAliveSec, cleanSession: true, will }));
        pingTimer = setInterval(() => {
          if (socket && !socket.destroyed && connected) {
            try {
              socket.write(mqttWire.buildPingreqPacket());
            } catch {}
          }
        }, Math.max(5000, Math.round((keepAliveSec * 1000) * 0.75)));
        if (typeof pingTimer.unref === "function") pingTimer.unref();

        watchdogTimer = setInterval(() => {
          const maxSilenceMs = Math.max(45000, keepAliveSec * 2200);
          if (socket && !socket.destroyed && connected && Date.now() - lastSocketActivityMs > maxSilenceMs) {
            lastError = `MQTT keepalive watchdog timeout (${activeHost}:${activePort})`;
            try {
              socket.destroy();
            } catch {}
          }
        }, 15000);
        if (typeof watchdogTimer.unref === "function") watchdogTimer.unref();
      } catch (err) {
        lastError = err.message;
      }
    });
    socket = s;

    s.on("data", (chunk) => {
      lastSocketActivityMs = Date.now();
      rxBuf = Buffer.concat([rxBuf, chunk]);
      const parsed = mqttWire.parsePacketsFromBuffer(rxBuf);
      rxBuf = parsed.remainder;
      if (parsed.error) {
        lastError = parsed.error;
        try {
          s.destroy();
        } catch {}
        return;
      }
      for (const pkt of parsed.packets) {
        if (pkt.type === "connack") {
          if (pkt.returnCode === 0) {
            connected = true;
            connectedAt = new Date().toISOString();
            reconnectDelayMs = 2000;
            lastError = null;
            flushOnConnect();
            emitter.emit("status", { connected: true, host: activeHost, port: activePort });
          } else {
            lastError = `MQTT CONNACK code ${pkt.returnCode}`;
            try {
              s.destroy();
            } catch {}
          }
        } else if (pkt.type === "publish") {
          if (pkt.qos === 1 && pkt.packetId !== null && socket && !socket.destroyed) {
            try {
              socket.write(mqttWire.buildPubackPacket(pkt.packetId));
            } catch {}
          }
          dispatchIncomingMessage(pkt);
        }
      }
    });

    s.on("timeout", () => {
      lastError = `MQTT connect timeout (${activeHost}:${activePort})`;
      try {
        s.destroy();
      } catch {}
    });

    s.on("error", (err) => {
      lastError = `${activeHost}: ${err.message}`;
    });

    s.on("close", () => {
      const wasConnected = connected;
      connected = false;
      clearTimers();
      if (socket === s) socket = null;
      if (wasConnected) {
        reconnectCount += 1;
        emitter.emit("status", { connected: false, host: activeHost, port: activePort, lastError });
      }
      scheduleReconnect();
    });
  }

  function subscribe(filter, handler = null) {
    const clean = String(filter || "").trim();
    if (!clean) return () => {};
    let set = subscriptions.get(clean);
    const isNewFilter = !set;
    if (!set) {
      set = new Set();
      subscriptions.set(clean, set);
    }
    if (typeof handler === "function") {
      set.add(handler);
    }
    if (isNewFilter && connected) {
      sendSubscribeWire([clean]);
    }
    return () => {
      const cur = subscriptions.get(clean);
      if (!cur) return;
      if (typeof handler === "function") cur.delete(handler);
      if (cur.size === 0) {
        subscriptions.delete(clean);
        if (connected && socket && !socket.destroyed) {
          try {
            socket.write(mqttWire.buildUnsubscribePacket(allocPacketId(), [clean]));
          } catch {}
        }
      }
    };
  }

  function updateConnection({ primaryHost: newPrimary, fallbackHost: newFallback, port: newPort, subscribeTopics: newTopics } = {}) {
    if (discovery) {
      discovery.updateStatic({ primaryHost: newPrimary, fallbackHost: newFallback, port: newPort });
    }
    const nextHosts = normalizeHosts([newPrimary, newFallback]);
    const nextPort = Number(newPort) || activePort;
    let changed = false;
    if (nextHosts.length && (nextHosts.join(",") !== hosts.join(",") || nextPort !== activePort)) {
      hosts = nextHosts;
      activePort = nextPort;
      hostIdx = 0;
      reconnectDelayMs = 2000;
      changed = true;
    }
    if (Array.isArray(newTopics) && newTopics.length) {
      for (const t of newTopics) {
        if (t && !subscriptions.has(t)) subscriptions.set(t, new Set());
      }
      changed = true;
    }
    if (changed && !stopped) connect();
    return changed;
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    if (discovery) discovery.start();
    connect();
  }

  function stop() {
    stopped = true;
    if (discovery) discovery.stop();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    for (const waiter of pendingReplies.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("Bus client stopped"));
    }
    pendingReplies.clear();

    if (!readOnly && connected && socket && !socket.destroyed) {
      if (publishPresence) {
        try {
          rawPublish(
            statusTopic,
            {
              v: 1,
              app,
              instanceId: resolvedInstanceId,
              nodeId: resolvedNodeId,
              status: "offline",
              version,
              updatedAt: new Date().toISOString(),
            },
            { retain: true, qos: 0 }
          );
        } catch {}
      }
      try {
        socket.write(mqttWire.buildDisconnectPacket());
      } catch {}
    }
    disconnectSocket();
  }

  function getSnapshot() {
    return {
      app,
      instanceId: resolvedInstanceId,
      nodeId: resolvedNodeId,
      clientId,
      readOnly: Boolean(readOnly),
      connected,
      activeHost,
      port: activePort,
      hosts: hosts.slice(),
      connectedAt,
      lastMessageAt,
      lastError,
      rxCount,
      txCount,
      reconnectCount,
      subscriptions: Array.from(subscriptions.keys()),
    };
  }

  const client = {
    TOPIC_ROOT,
    start,
    stop,
    subscribe,
    updateConnection,
    getSnapshot,
    on: (ev, fn) => emitter.on(ev, fn),
    off: (ev, fn) => emitter.off(ev, fn),
  };

  if (!readOnly) {
    client.publish = (topic, payload, opts) => rawPublish(topic, payload, opts);
    client.emitEvent = (domain, type, fields = {}) => {
      const env = createEventEnvelope({
        app,
        instanceId: resolvedInstanceId,
        nodeId: resolvedNodeId,
        domain,
        type,
        actor: fields.actor || "system",
        roomId: fields.roomId || null,
        targetId: fields.targetId || null,
        entityId: fields.entityId || null,
        summary: fields.summary || `${app}: ${domain}.${type}`,
        data: fields.data || {},
        ts: fields.ts || null,
      });
      return rawPublish(`${TOPIC_ROOT}/events/${env.domain}/${app}/${env.type}`, env, { retain: false, qos: 0 });
    };
    client.setState = (topicOrSuffix, payload, opts = {}) => {
      const clean = String(topicOrSuffix || "").replace(/^\/+/, "");
      const fullTopic = clean.startsWith(`${TOPIC_ROOT}/`) || clean.startsWith("pocketcloud/") ? clean : `${TOPIC_ROOT}/${clean}`;
      return rawPublish(fullTopic, payload, { retain: opts.retain !== false, qos: opts.qos || 0 });
    };
    client.clearState = (topicOrSuffix) => {
      const clean = String(topicOrSuffix || "").replace(/^\/+/, "");
      const fullTopic = clean.startsWith(`${TOPIC_ROOT}/`) || clean.startsWith("pocketcloud/") ? clean : `${TOPIC_ROOT}/${clean}`;
      return rawPublish(fullTopic, "", { retain: true, qos: 0 });
    };
    client.onCommand = (domain, scope, handler) => {
      const filter = `${TOPIC_ROOT}/cmd/${domain}/${scope}/+`;
      return subscribe(filter, async (msg) => {
        const parts = msg.topic.split("/");
        const action = parts[parts.length - 1] || "";
        const scopeVal = parts.slice(4, -1).join("/");
        const payload = msg.json && typeof msg.json === "object" ? msg.json : {};
        const params = payload.params && typeof payload.params === "object" ? payload.params : payload;
        const replyTo = payload.replyTo || null;
        const correlationId = payload.correlationId || null;
        try {
          const result = await handler(action, params, {
            domain,
            scope: scopeVal,
            topic: msg.topic,
            payload,
            envelope: payload,
            cmdId: payload.cmdId || null,
            actionId: payload.actionId || null,
            source: payload.source || null,
            options: payload.options || null,
            replyTo,
            correlationId,
          });
          if (replyTo) {
            const isNormalizedReply =
              result &&
              typeof result === "object" &&
              (result.__commandReply === true ||
                (result.v === 1 && typeof result.ok === "boolean" && Object.prototype.hasOwnProperty.call(result, "cmdId")));
            if (isNormalizedReply) {
              const outReply = { ...result, correlationId: result.correlationId || correlationId };
              delete outReply.__commandReply;
              rawPublish(replyTo, outReply, { retain: false });
            } else {
              rawPublish(replyTo, { ok: true, correlationId, action, result: result === undefined ? null : result }, { retain: false });
            }
          }
        } catch (err) {
          if (replyTo) {
            rawPublish(replyTo, { ok: false, correlationId, action, error: err && err.message ? err.message : String(err) }, { retain: false });
          }
        }
      });
    };
    client.sendCommand = (domain, scope, action, params = {}, opts = {}) => {
      const {
        timeoutMs = 6000,
        waitForReply = false,
        envelope = null,
        cmdId = null,
        actionId = null,
        source = null,
        options = null,
      } = opts || {};
      const baseEnv = envelope && typeof envelope === "object" ? envelope : {};
      const correlationId = baseEnv.correlationId || makeId("cmd");
      const cmdTopic = `${TOPIC_ROOT}/cmd/${domain}/${scope}/${action}`;
      const cmdPayload = {
        ...baseEnv,
        v: baseEnv.v || 1,
        correlationId,
        domain: baseEnv.domain || domain,
        scope: baseEnv.scope || scope,
        action: baseEnv.action || action,
        params: baseEnv.params && typeof baseEnv.params === "object" ? baseEnv.params : params,
        sentAt: baseEnv.sentAt || new Date().toISOString(),
      };
      if (cmdId && !cmdPayload.cmdId) cmdPayload.cmdId = cmdId;
      if (actionId && !cmdPayload.actionId) cmdPayload.actionId = actionId;
      if (source && !cmdPayload.source) cmdPayload.source = source;
      if (options && !cmdPayload.options) cmdPayload.options = options;

      if (!waitForReply) {
        return rawPublish(cmdTopic, cmdPayload, { retain: false, qos: 1 });
      }
      if (!replySubscribed) {
        replySubscribed = true;
        subscribe(`${replyPrefix}/+`, () => {});
      }
      const replyTo = `${replyPrefix}/${correlationId}`;
      cmdPayload.replyTo = replyTo;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingReplies.delete(correlationId);
          reject(new Error(`Command ${domain}/${scope}/${action} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
        pendingReplies.set(correlationId, { resolve, reject, timer });
        const pubRes = rawPublish(cmdTopic, cmdPayload, { retain: false, qos: 1 });
        if (!pubRes.ok && !pubRes.queued) {
          clearTimeout(timer);
          pendingReplies.delete(correlationId);
          reject(new Error(pubRes.error || "Failed publishing command"));
        }
      });
    };
  }

  return client;
}

module.exports = {
  TOPIC_ROOT,
  sha1Hex,
  createEventEnvelope,
  createBusClient,
};

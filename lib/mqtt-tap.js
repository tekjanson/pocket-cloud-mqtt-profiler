"use strict";

const net = require("net");
const EventEmitter = require("events");
const { loadShared } = require("./shared-loader");

const { mqttWire } = loadShared("event-bus");
const { loadSiteConfig } = loadShared("app-kit");
const {
  encodeRemainingLength,
  encodeMqttString,
  buildConnectPacket,
  buildSubscribePacket,
  buildPubackPacket,
  parsePacketsFromBuffer,
} = mqttWire;

function extractCapabilities(exposes) {
  const caps = {
    hasSwitch: false,
    hasLight: false,
    hasBrightness: false,
    hasColorTemp: false,
    hasColor: false,
    hasLock: false,
    hasPower: false,
    hasEnergy: false,
    hasTemp: false,
    hasHumidity: false,
    hasOccupancy: false,
    hasContact: false,
    hasBattery: false,
    hasAction: false,
    actions: [],
  };
  if (!Array.isArray(exposes)) return caps;

  const walk = (item) => {
    if (!item || typeof item !== "object") return;
    if (item.type === "light") caps.hasLight = true;
    if (item.type === "switch") caps.hasSwitch = true;
    if (item.type === "lock") caps.hasLock = true;
    if (Array.isArray(item.features)) {
      for (const f of item.features) walk(f);
    }
    const name = String(item.name || item.property || "").toLowerCase();
    if (name === "brightness") caps.hasBrightness = true;
    if (name === "color_temp") caps.hasColorTemp = true;
    if (name === "color_xy" || name === "color_hs" || item.type === "composite") {
      if (name.startsWith("color")) caps.hasColor = true;
    }
    if (name === "power") caps.hasPower = true;
    if (name === "energy") caps.hasEnergy = true;
    if (name === "temperature") caps.hasTemp = true;
    if (name === "humidity") caps.hasHumidity = true;
    if (name === "occupancy") caps.hasOccupancy = true;
    if (name === "contact") caps.hasContact = true;
    if (name === "battery") caps.hasBattery = true;
    if (name === "action") {
      caps.hasAction = true;
      if (Array.isArray(item.values)) {
        caps.actions = item.values.slice(0, 24);
      }
    }
  };
  for (const ex of exposes) walk(ex);
  return caps;
}

function createMqttTap({
  primaryHost = (loadSiteConfig().endpoints && loadSiteConfig().endpoints.mqttPrimaryHost) || "127.0.0.1",
  fallbackHost = (loadSiteConfig().endpoints && loadSiteConfig().endpoints.mqttFallbackHost) || "",
  port = 1883,
  subscribeTopics = ["#"],
  nodeId = "mqtt-profiler",
} = {}) {
  const emitter = new EventEmitter();

  function buildHostList(p, fb) {
    const out = [];
    for (const h of [p, fb]) {
      const clean = String(h || "").trim();
      if (clean && !out.includes(clean)) out.push(clean);
    }
    return out.length ? out : ["127.0.0.1"];
  }

  let hosts = buildHostList(primaryHost, fallbackHost);
  let activePort = port;
  let topics = Array.isArray(subscribeTopics) && subscribeTopics.length ? [...subscribeTopics] : ["#"];
  let hostIdx = 0;
  let activeHost = hosts[0];

  let socket = null;
  let rxBuf = Buffer.alloc(0);
  let connected = false;
  let stopped = false;
  let nextPacketId = 1;
  let reconnectDelayMs = 2000;
  let reconnectTimer = null;
  let pingTimer = null;
  let watchdogTimer = null;

  let connectedAt = null;
  let lastMessageAt = null;
  let lastSocketActivityMs = 0;
  let lastError = null;
  let messageCount = 0;
  let reconnectCount = 0;

  const catalogByName = new Map();
  const catalogByIeee = new Map();
  const groupsByName = new Map();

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
    hostIdx = (hostIdx + 1) % hosts.length;
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(20000, Math.round(reconnectDelayMs * 1.5));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function handleCatalogTopics(topic, message) {
    if (topic === "zigbee2mqtt/bridge/devices") {
      try {
        const list = JSON.parse(message);
        if (!Array.isArray(list)) return;
        catalogByName.clear();
        catalogByIeee.clear();
        for (const d of list) {
          if (!d || !d.friendly_name) continue;
          const norm = {
            ieee: d.ieee_address || "",
            friendlyName: d.friendly_name,
            type: d.type || "EndDevice",
            manufacturer: d.manufacturer || (d.definition && d.definition.vendor) || "",
            modelId: d.model_id || (d.definition && d.definition.model) || "",
            description: (d.definition && d.definition.description) || "",
            powerSource: d.power_source || "",
            disabled: Boolean(d.disabled),
            supported: d.supported !== false,
            capabilities: extractCapabilities(d.definition && d.definition.exposes),
          };
          catalogByName.set(norm.friendlyName, norm);
          if (norm.ieee) catalogByIeee.set(norm.ieee, norm);
        }
        emitter.emit("catalog", {
          kind: "devices",
          devices: Array.from(catalogByName.values()),
        });
      } catch {}
      return;
    }

    if (topic === "zigbee2mqtt/bridge/groups") {
      try {
        const list = JSON.parse(message);
        if (!Array.isArray(list)) return;
        groupsByName.clear();
        for (const g of list) {
          if (!g || !g.friendly_name) continue;
          const members = (g.members || []).map((m) => {
            const dev = catalogByIeee.get(m.ieee_address);
            return dev ? dev.friendlyName : m.ieee_address;
          });
          groupsByName.set(g.friendly_name, {
            id: g.id,
            friendlyName: g.friendly_name,
            members,
          });
        }
        emitter.emit("catalog", {
          kind: "groups",
          groups: Array.from(groupsByName.values()),
        });
      } catch {}
    }
  }

  function connect() {
    if (stopped) return;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    disconnectSocket();
    activeHost = hosts[hostIdx] || hosts[0];

    const cid = `mqtt-profiler-${String(nodeId).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 14)}-${Math.floor(Math.random() * 10000)}`;
    const s = net.createConnection({ host: activeHost, port: activePort, timeout: 8000 }, () => {
      try {
        s.setTimeout(0);
        lastSocketActivityMs = Date.now();
        s.write(buildConnectPacket(cid, 30));
        pingTimer = setInterval(() => {
          if (socket && !socket.destroyed && connected) {
            try {
              socket.write(Buffer.from([0xc0, 0x00]));
            } catch {}
          }
        }, 25000);
        watchdogTimer = setInterval(() => {
          if (socket && !socket.destroyed && connected && Date.now() - lastSocketActivityMs > 65000) {
            lastError = `MQTT keepalive watchdog timeout (${activeHost}:${activePort})`;
            try {
              socket.destroy();
            } catch {}
          }
        }, 15000);
      } catch (err) {
        lastError = err.message;
      }
    });
    socket = s;

    s.on("data", (chunk) => {
      lastSocketActivityMs = Date.now();
      rxBuf = Buffer.concat([rxBuf, chunk]);
      const parsed = parsePacketsFromBuffer(rxBuf);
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
            const pid = (nextPacketId++ & 0xffff) || 1;
            try {
              s.write(buildSubscribePacket(pid, topics));
            } catch (err) {
              lastError = err.message;
            }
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
              socket.write(buildPubackPacket(pkt.packetId));
            } catch {}
          }
          const nowMs = Date.now();
          messageCount += 1;
          lastMessageAt = new Date(nowMs).toISOString();
          handleCatalogTopics(pkt.topic, pkt.message);
          emitter.emit("message", {
            ts: nowMs,
            topic: pkt.topic,
            payload: pkt.message,
            payloadBytes: pkt.payloadBytes,
            retain: pkt.retain,
            qos: pkt.qos,
          });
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

  function updateConnection({ primaryHost: newPrimary, fallbackHost: newFallback, port: newPort, subscribeTopics: newTopics } = {}) {
    const nextHosts = buildHostList(newPrimary ?? hosts[0], newFallback ?? hosts[1]);
    const nextPort = newPort || activePort;
    const nextTopics = Array.isArray(newTopics) && newTopics.length ? [...newTopics] : topics;
    const changed =
      nextHosts.join(",") !== hosts.join(",") ||
      nextPort !== activePort ||
      nextTopics.join(",") !== topics.join(",");
    if (!changed) return false;
    hosts = nextHosts;
    activePort = nextPort;
    topics = nextTopics;
    hostIdx = 0;
    reconnectDelayMs = 2000;
    if (!stopped) connect();
    return true;
  }

  function getCatalogEntry(deviceName) {
    return catalogByName.get(deviceName) || null;
  }

  function getGroupMembers(groupName) {
    const g = groupsByName.get(groupName);
    return g ? g.members : null;
  }

  function getSnapshot() {
    return {
      connected,
      activeHost,
      port: activePort,
      hosts,
      subscribeTopics: topics,
      connectedAt,
      lastMessageAt,
      lastError,
      messageCount,
      reconnectCount,
      catalogDeviceCount: catalogByName.size,
      catalogGroupCount: groupsByName.size,
      readOnly: true,
    };
  }

  function start() {
    stopped = false;
    connect();
  }

  function stop() {
    stopped = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    disconnectSocket();
  }

  return {
    start,
    stop,
    updateConnection,
    getCatalogEntry,
    getGroupMembers,
    getSnapshot,
    on: (ev, fn) => emitter.on(ev, fn),
    off: (ev, fn) => emitter.off(ev, fn),
  };
}

module.exports = {
  encodeRemainingLength,
  encodeMqttString,
  buildConnectPacket,
  buildSubscribePacket,
  buildPubackPacket,
  parsePacketsFromBuffer,
  extractCapabilities,
  createMqttTap,
};

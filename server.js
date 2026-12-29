"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const {
  loadConfig,
  saveConfig,
  getPublicConfig,
  replicateJsonToPeers,
  normalizeBasePath,
} = require("./lib/config");
const houseContext = require("./lib/house-context");
const { createMqttTap } = require("./lib/mqtt-tap");
const { createClassifier } = require("./lib/classifier");
const { createProfilerDb } = require("./lib/db");
const { buildUsageProfile, renderAiContextMarkdown } = require("./lib/profiler");
const { createClusterSync } = require("./lib/cluster-sync");
const { createAgySynthesizer } = require("./lib/agy-synthesizer");
const { createZigbeeMonitor } = require("./lib/zigbee-monitor");

const { loadShared } = require("./lib/shared-loader");
const appKit = loadShared("app-kit");

const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version || "1.0.0";
  } catch {
    return "1.0.0";
  }
})();

const sendJson = (res, statusCode, payload) => appKit.sendJson(res, statusCode, payload);

function sendText(res, statusCode, contentType, body) {
  res.writeHead(statusCode, {
    "Content-Type": contentType,
    ...appKit.SECURITY_HEADERS,
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readRawBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("Body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  const raw = await readRawBody(req, maxBytes);
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { statusCode: 400 });
  }
}

function timingSafeMatch(a, b) {
  const ha = crypto.createHash("sha256").update(String(a || "")).digest();
  const hb = crypto.createHash("sha256").update(String(b || "")).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function stripBasePath(pathname, basePath) {
  if (!basePath) return pathname || "/";
  if (pathname === basePath) return "/";
  if (pathname.startsWith(`${basePath}/`)) {
    return pathname.slice(basePath.length) || "/";
  }
  return pathname;
}

function createMqttProfilerApp(opts = {}) {
  let config = loadConfig(opts.configPath);
  if (opts.dataDir) config.dataDir = path.resolve(opts.dataDir);
  if (opts.port !== undefined) config.port = opts.port;

  const basePath = opts.basePath !== undefined ? normalizeBasePath(opts.basePath) : config.basePath;
  const nodeId = opts.nodeId || process.env.NODE_ID || "mqtt-profiler";
  const startedAtMs = Date.now();

  const sseClients = new Set();
  let statsTimer = null;
  let startupPruneTimer = null;
  let pruneTimer = null;

  function broadcastSse(event, dataObj) {
    if (!sseClients.size) return;
    const msg = `event: ${event}\ndata: ${JSON.stringify(dataObj)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(msg);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  const db =
    opts.db ||
    createProfilerDb({
      dataDir: config.dataDir,
      dbPath: opts.dbPath || null,
      flushIntervalMs: opts.flushIntervalMs !== undefined ? opts.flushIntervalMs : config.flushIntervalMs,
      maxBatchSize: opts.maxBatchSize !== undefined ? opts.maxBatchSize : config.maxBatchSize,
    });

  const mqttTap =
    opts.mqttTap ||
    createMqttTap({
      primaryHost: config.mqttHost,
      fallbackHost: config.mqttFallbackHost,
      port: config.mqttPort,
      subscribeTopics: config.subscribeTopics,
      nodeId,
    });

  const classifier =
    opts.classifier ||
    createClassifier({
      timeZone: config.timeZone,
      captureBridgeLogs: config.captureBridgeLogs,
      getCatalogEntry: (devName) => (typeof mqttTap.getCatalogEntry === "function" ? mqttTap.getCatalogEntry(devName) : null),
      getGroupMembers: (grpName) => (typeof mqttTap.getGroupMembers === "function" ? mqttTap.getGroupMembers(grpName) : null),
    });

  const clusterSync =
    opts.clusterSync ||
    createClusterSync({
      clusterAgentUrl: config.clusterAgentUrl,
      nodeId,
      port: config.port,
      basePath,
      mqttTap,
      db,
      classifier,
    });

  const agySynthesizer =
    opts.agySynthesizer ||
    createAgySynthesizer({
      clusterAgentUrl: config.clusterAgentUrl,
      db,
      getConfig: () => config,
      onSynthesisComplete: (saved) => {
        broadcastSse("synthesis", { synthesis: saved });
      },
    });

  const zigbeeMonitor =
    opts.zigbeeMonitor ||
    createZigbeeMonitor({
      dataDir: config.dataDir,
      getConfig: () => config,
      getTapSnapshot: () => mqttTap.getSnapshot(),
      skipHttpProbes: Boolean(opts.skipZigbeeProbes || opts.skipClusterSync),
      probeHttp: opts.probeHttp || null,
      onUpdate: (ev) => {
        broadcastSse("zigbee_monitor", ev);
      },
    });

  function ingestPacket(pkt) {
    const classified = classifier.classifyPacket(pkt);
    db.enqueueClassified(classified);
    try {
      zigbeeMonitor.observePacket(pkt);
    } catch (err) {
      console.error(`[mqtt-profiler] zigbee-monitor error: ${err.message}`);
    }

    if (sseClients.size > 0) {
      const r = classified.rawRecord;
      broadcastSse("message", {
        ts: r.ts,
        at: new Date(r.ts).toISOString(),
        topic: r.topic,
        rootPrefix: r.rootPrefix,
        deviceName: r.deviceName,
        roomId: r.roomId,
        trafficClass: r.trafficClass,
        retain: Boolean(r.retain),
        qos: r.qos,
        payloadBytes: r.payloadBytes,
        payload: r.payloadTruncated,
      });

      for (const ev of classified.semanticEvents) {
        const roomObj = houseContext.ROOM_BY_ID.get(ev.roomId);
        broadcastSse("semantic_event", {
          ...ev,
          at: new Date(ev.ts).toISOString(),
          roomName: roomObj ? roomObj.name : ev.roomId,
        });
      }
    }
    return classified;
  }

  mqttTap.on("message", (pkt) => {
    try {
      ingestPacket(pkt);
    } catch (err) {
      console.error(`[mqtt-profiler] ingest error: ${err.message}`);
    }
  });

  mqttTap.on("catalog", (ev) => {
    if (ev && ev.kind === "devices" && Array.isArray(ev.devices)) {
      try {
        db.upsertDeviceCatalog(ev.devices);
      } catch (err) {
        console.error(`[mqtt-profiler] catalog upsert error: ${err.message}`);
      }
    }
  });

  mqttTap.on("status", () => {
    broadcastSse("stats", {
      tap: mqttTap.getSnapshot(),
      db: db.getDbStats(),
    });
  });

  function buildProfile(days = 7) {
    return buildUsageProfile(db, {
      days,
      timeZone: config.timeZone,
      liveTapSnapshot: mqttTap.getSnapshot(),
    });
  }

  function serveStatic(relPath, res, req) {
    if (String(relPath || "").startsWith("/shared-ui/")) {
      return appKit.serveSharedUiAsset(__dirname, relPath.slice("/shared-ui/".length), res, req);
    }
    return appKit.serveStaticFile(PUBLIC_DIR, relPath === "/" || !relPath ? "index.html" : relPath, res, {
      req,
      cacheControl: "no-cache",
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", `http://127.0.0.1:${config.port}`);
      const rawPath = urlObj.pathname;

      if (basePath && rawPath === "/") {
        res.writeHead(302, { Location: `${basePath}/` });
        return res.end();
      }
      if (basePath && rawPath === basePath) {
        res.writeHead(302, { Location: `${basePath}/` });
        return res.end();
      }

      const p = stripBasePath(rawPath, basePath);

      if (p === "/api/health" && req.method === "GET") {
        const tap = mqttTap.getSnapshot();
        const stats = db.getDbStats();
        return sendJson(res, 200, {
          ok: true,
          app: "mqtt-profiler",
          version: PKG_VERSION,
          nodeId,
          uptimeSec: Math.round((Date.now() - startedAtMs) / 1000),
          mqtt: {
            connected: tap.connected,
            host: tap.activeHost,
            port: tap.port,
            messageCount: tap.messageCount,
            lastMessageAt: tap.lastMessageAt,
            lastError: tap.lastError,
            readOnly: true,
          },
          totalMessages: stats.totalSeenMessages,
          rawMessageCount: stats.rawMessageCount,
          semanticEventCount: stats.semanticEventCount,
          uniqueTopics: stats.uniqueTopics,
          catalogDeviceCount: stats.catalogDeviceCount,
          dbSizeMB: stats.dbSizeMB,
          oldestAt: stats.oldestAt,
          newestAt: stats.newestAt,
          zigbeeMonitor: zigbeeMonitor.getHealthSummary(),
        });
      }

      if (p === "/api/zigbee/monitor" && req.method === "GET") {
        return sendJson(res, 200, {
          ok: true,
          nodeId,
          monitor: zigbeeMonitor.getSnapshot(),
        });
      }

      if (p === "/api/zigbee/monitor/probe" && req.method === "POST") {
        await zigbeeMonitor.runInfraProbe();
        return sendJson(res, 200, {
          ok: true,
          nodeId,
          monitor: zigbeeMonitor.getSnapshot(),
        });
      }

      if (p === "/api/overview" && req.method === "GET") {
        const days = parseInt(urlObj.searchParams.get("days") || "7", 10) || 7;
        const profile = buildProfile(days);
        const stats = db.getDbStats();
        return sendJson(res, 200, {
          ok: true,
          nodeId,
          tap: mqttTap.getSnapshot(),
          db: stats,
          cluster: clusterSync.getSnapshot(),
          config: getPublicConfig(config),
          profile,
          floors: houseContext.FLOORS,
          roomsCatalog: houseContext.ROOMS,
        });
      }

      if (p === "/api/profile" && req.method === "GET") {
        const days = parseInt(urlObj.searchParams.get("days") || "7", 10) || 7;
        return sendJson(res, 200, {
          ok: true,
          nodeId,
          profile: buildProfile(days),
        });
      }

      if (p === "/api/profile/ai-context" && req.method === "GET") {
        const days = parseInt(urlObj.searchParams.get("days") || "7", 10) || 7;
        const budgetRaw = String(urlObj.searchParams.get("budget") || "standard").toLowerCase();
        const budget = ["compact", "standard", "deep"].includes(budgetRaw) ? budgetRaw : "standard";
        const formatRaw = String(urlObj.searchParams.get("format") || "").toLowerCase();
        const acceptHdr = String(req.headers.accept || "").toLowerCase();
        const wantMarkdown =
          formatRaw === "markdown" ||
          formatRaw === "md" ||
          (!formatRaw && acceptHdr.includes("text/markdown"));

        const profile = buildProfile(days);
        const markdown = renderAiContextMarkdown(profile, { budget });

        if (wantMarkdown) {
          return sendText(res, 200, "text/markdown; charset=utf-8", markdown);
        }
        return sendJson(res, 200, {
          ok: true,
          format: "json",
          budget,
          windowDays: profile.meta.windowDays,
          markdown,
          profile,
        });
      }

      if (p === "/api/messages" && req.method === "GET") {
        const sinceParam = urlObj.searchParams.get("since");
        const untilParam = urlObj.searchParams.get("until");
        const out = db.queryRawMessages({
          q: urlObj.searchParams.get("q") || "",
          topic: urlObj.searchParams.get("topic") || "",
          prefix: urlObj.searchParams.get("prefix") || "",
          trafficClass: urlObj.searchParams.get("class") || urlObj.searchParams.get("trafficClass") || "",
          roomId: urlObj.searchParams.get("room") || urlObj.searchParams.get("roomId") || "",
          deviceName: urlObj.searchParams.get("device") || urlObj.searchParams.get("deviceName") || "",
          includeRetained: urlObj.searchParams.get("includeRetained") === "1" || urlObj.searchParams.get("includeRetained") === "true",
          includeBridgeLogs: urlObj.searchParams.get("includeBridgeLogs") === "1" || urlObj.searchParams.get("includeBridgeLogs") === "true",
          sinceTs: sinceParam ? Number(sinceParam) : null,
          untilTs: untilParam ? Number(untilParam) : null,
          limit: parseInt(urlObj.searchParams.get("limit") || "100", 10) || 100,
          offset: parseInt(urlObj.searchParams.get("offset") || "0", 10) || 0,
        });
        return sendJson(res, 200, { ok: true, ...out });
      }

      if (p === "/api/events" && req.method === "GET") {
        const sinceParam = urlObj.searchParams.get("since");
        const untilParam = urlObj.searchParams.get("until");
        const out = db.querySemanticEvents({
          q: urlObj.searchParams.get("q") || "",
          roomId: urlObj.searchParams.get("room") || urlObj.searchParams.get("roomId") || "",
          deviceName: urlObj.searchParams.get("device") || urlObj.searchParams.get("deviceName") || "",
          eventType: urlObj.searchParams.get("type") || urlObj.searchParams.get("eventType") || "",
          actorGuess: urlObj.searchParams.get("actor") || urlObj.searchParams.get("actorGuess") || "",
          sinceTs: sinceParam ? Number(sinceParam) : null,
          untilTs: untilParam ? Number(untilParam) : null,
          limit: parseInt(urlObj.searchParams.get("limit") || "100", 10) || 100,
          offset: parseInt(urlObj.searchParams.get("offset") || "0", 10) || 0,
        });
        return sendJson(res, 200, { ok: true, ...out });
      }

      if (p === "/api/topics" && req.method === "GET") {
        const items = db.listTopics({
          q: urlObj.searchParams.get("q") || "",
          prefix: urlObj.searchParams.get("prefix") || "",
          trafficClass: urlObj.searchParams.get("class") || urlObj.searchParams.get("trafficClass") || "",
          sort: urlObj.searchParams.get("sort") || "count",
          limit: parseInt(urlObj.searchParams.get("limit") || "250", 10) || 250,
        });
        return sendJson(res, 200, { ok: true, total: items.length, items });
      }

      if (p === "/api/devices" && req.method === "GET") {
        const days = parseInt(urlObj.searchParams.get("days") || "7", 10) || 7;
        const catalog = db.listDevices();
        const profile = buildProfile(days);
        return sendJson(res, 200, {
          ok: true,
          catalog,
          topInteractive: profile.devices.topInteractive,
          remoteButtons: profile.devices.remoteButtons,
          applianceSessions: profile.devices.applianceSessions,
          lowBatteryDevices: profile.devices.lowBatteryDevices,
          silentDevices: profile.devices.silentDevices,
        });
      }

      if (p === "/api/stream" && req.method === "GET") {
        if (res.socket && typeof res.socket.setTimeout === "function") {
          res.socket.setTimeout(0);
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        sseClients.add(res);
        res.write(
          `event: hello\ndata: ${JSON.stringify({
            nodeId,
            tap: mqttTap.getSnapshot(),
            db: db.getDbStats(),
          })}\n\n`
        );
        // 15s heartbeat stays safely below Pocket Cloud apps-proxy 30s upstream timeout
        const heartbeat = setInterval(() => {
          try {
            res.write(": ping\n\n");
          } catch {
            clearInterval(heartbeat);
            sseClients.delete(res);
          }
        }, 15000);
        req.on("close", () => {
          clearInterval(heartbeat);
          sseClients.delete(res);
        });
        return;
      }

      if (p === "/api/export/messages" && req.method === "GET") {
        const since = Number(urlObj.searchParams.get("since") || "0") || 0;
        const limit = parseInt(urlObj.searchParams.get("limit") || "2000", 10) || 2000;
        const messages = db.exportRawMessagesSince(since, limit);
        return sendJson(res, 200, {
          ok: true,
          nodeId,
          sinceTs: since,
          count: messages.length,
          messages,
        });
      }

      if (p === "/api/sync/pull" && req.method === "POST") {
        const out = await clusterSync.syncFromBestPeer();
        return sendJson(res, 200, out);
      }

      if (p === "/api/maintenance/prune" && req.method === "POST") {
        const out = db.pruneRetention({
          retentionDays: config.retentionDays,
          maxDbMB: config.maxDbMB,
        });
        return sendJson(res, 200, out);
      }

      if (p === "/api/ai/syntheses" && req.method === "GET") {
        const limit = parseInt(urlObj.searchParams.get("limit") || "20", 10) || 20;
        return sendJson(res, 200, {
          ok: true,
          items: db.listAiProfiles(limit),
        });
      }

      if (p === "/api/ai/synthesize" && req.method === "POST") {
        const body = await readJsonBody(req).catch(() => ({}));
        const days = parseInt(body.days || "7", 10) || 7;
        const profile = buildProfile(days);
        const out = await agySynthesizer.startSynthesis({
          profile,
          windowDays: days,
          model: body.model || null,
        });
        return sendJson(res, 202, out);
      }

      const aiRunStreamMatch = p.match(/^\/api\/ai\/run-stream\/([^/]+)$/);
      if (aiRunStreamMatch && req.method === "GET") {
        return agySynthesizer.proxyRunStream(decodeURIComponent(aiRunStreamMatch[1]), req, res);
      }

      if (p === "/api/ai/synthesis/sync" && req.method === "POST") {
        const expectedTok = (process.env.CLUSTER_TOKEN || "").trim();
        const providedTok = String(req.headers["x-cluster-token"] || "").trim();
        if (!expectedTok || !providedTok || !timingSafeMatch(providedTok, expectedTok)) {
          return sendJson(res, 401, { ok: false, error: "Unauthorized synthesis sync" });
        }
        const body = await readJsonBody(req);
        if (!body || !body.summaryMd) {
          return sendJson(res, 400, { ok: false, error: "Missing summaryMd" });
        }
        const saved = db.saveAiProfile({
          id: body.id,
          createdTs: body.createdTs || Date.now(),
          windowDays: body.windowDays || 7,
          kind: body.kind || "ai_synthesis",
          model: body.model || null,
          agyRunId: body.agyRunId || null,
          summaryMd: body.summaryMd,
        });
        broadcastSse("synthesis", { synthesis: saved });
        return sendJson(res, 200, { ok: true, synced: true, nodeId, synthesis: saved });
      }

      if (p === "/api/config" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, config: getPublicConfig(config) });
      }

      if (p === "/api/config" && req.method === "POST") {
        const body = await readJsonBody(req);
        config = saveConfig(body, opts.configPath);
        classifier.setTimeZone(config.timeZone);
        classifier.setCaptureBridgeLogs(config.captureBridgeLogs);
        mqttTap.updateConnection({
          primaryHost: config.mqttHost,
          fallbackHost: config.mqttFallbackHost,
          port: config.mqttPort,
          subscribeTopics: config.subscribeTopics,
        });
        const rep = opts.skipReplication ? { replicated: 0, skipped: true } : await replicateJsonToPeers("/api/config/sync", body, config);
        return sendJson(res, 200, {
          ok: true,
          config: getPublicConfig(config),
          replication: rep,
        });
      }

      if (p === "/api/config/sync" && req.method === "POST") {
        const expectedTok = (process.env.CLUSTER_TOKEN || "").trim();
        const providedTok = String(req.headers["x-cluster-token"] || "").trim();
        if (!expectedTok || !providedTok || !timingSafeMatch(providedTok, expectedTok)) {
          return sendJson(res, 401, { ok: false, error: "Unauthorized config sync" });
        }
        const body = await readJsonBody(req);
        config = saveConfig(body, opts.configPath);
        classifier.setTimeZone(config.timeZone);
        classifier.setCaptureBridgeLogs(config.captureBridgeLogs);
        mqttTap.updateConnection({
          primaryHost: config.mqttHost,
          fallbackHost: config.mqttFallbackHost,
          port: config.mqttPort,
          subscribeTopics: config.subscribeTopics,
        });
        return sendJson(res, 200, { ok: true, synced: true, nodeId });
      }

      if (req.method === "GET" || req.method === "HEAD") {
        return serveStatic(p, res, req);
      }

      return sendJson(res, 404, { error: `Not found: ${req.method} ${p}` });
    } catch (err) {
      const status = err.statusCode || 500;
      return sendJson(res, status, { ok: false, error: err.message || "Internal error" });
    }
  });

  function start() {
    mqttTap.start();
    zigbeeMonitor.start();
    if (!opts.skipClusterSync) clusterSync.start();

    if (statsTimer) clearInterval(statsTimer);
    statsTimer = setInterval(() => {
      if (sseClients.size > 0) {
        broadcastSse("stats", {
          tap: mqttTap.getSnapshot(),
          db: db.getDbStats(),
        });
      }
    }, 5000);

    if (startupPruneTimer) clearTimeout(startupPruneTimer);
    startupPruneTimer = setTimeout(() => {
      startupPruneTimer = null;
      try {
        db.pruneRetention({ retentionDays: config.retentionDays, maxDbMB: config.maxDbMB });
      } catch (err) {
        console.error(`[mqtt-profiler] startup retention prune error: ${err.message}`);
      }
    }, 90 * 1000);
    if (startupPruneTimer.unref) startupPruneTimer.unref();

    if (pruneTimer) clearInterval(pruneTimer);
    pruneTimer = setInterval(() => {
      try {
        db.pruneRetention({ retentionDays: config.retentionDays, maxDbMB: config.maxDbMB });
      } catch (err) {
        console.error(`[mqtt-profiler] retention prune error: ${err.message}`);
      }
    }, 3600 * 1000);

    const port = opts.port !== undefined ? opts.port : config.port;
    return new Promise((resolve) => {
      server.listen(port, "0.0.0.0", () => {
        const addr = server.address();
        console.log(`[mqtt-profiler] listening on http://0.0.0.0:${addr.port}${basePath}/ (node=${nodeId})`);
        resolve(addr);
      });
    });
  }

  function stop() {
    if (statsTimer) {
      clearInterval(statsTimer);
      statsTimer = null;
    }
    if (startupPruneTimer) {
      clearTimeout(startupPruneTimer);
      startupPruneTimer = null;
    }
    if (pruneTimer) {
      clearInterval(pruneTimer);
      pruneTimer = null;
    }
    for (const r of sseClients) {
      try {
        r.end();
      } catch {}
    }
    sseClients.clear();
    zigbeeMonitor.stop();
    mqttTap.stop();
    if (!opts.skipClusterSync) clusterSync.stop();
    db.close();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    server,
    start,
    stop,
    db,
    mqttTap,
    classifier,
    zigbeeMonitor,
    ingestPacket,
    buildProfile,
    getConfig: () => getPublicConfig(config),
  };
}

if (require.main === module) {
  const app = createMqttProfilerApp();
  app.start().catch((err) => {
    console.error("[mqtt-profiler] failed to start:", err);
    process.exit(1);
  });

  let shuttingDown = false;
  const shutdown = (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[mqtt-profiler] received ${sig}, flushing SQLite and shutting down...`);
    app
      .stop()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

module.exports = {
  createMqttProfilerApp,
};

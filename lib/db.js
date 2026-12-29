"use strict";

const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const houseContext = require("./house-context");

function createProfilerDb({
  dataDir,
  dbPath = null,
  flushIntervalMs = 1000,
  maxBatchSize = 150,
  log = console.log,
} = {}) {
  const resolvedDir = path.resolve(dataDir || "/tmp/mqtt-profiler-data");
  const resolvedDbPath = dbPath ? path.resolve(dbPath) : path.join(resolvedDir, "traffic.db");
  fs.mkdirSync(path.dirname(resolvedDbPath), { recursive: true });

  const db = new DatabaseSync(resolvedDbPath);
  db.exec(`
    PRAGMA auto_vacuum = INCREMENTAL;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -16000;
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS raw_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      day TEXT NOT NULL,
      hour INTEGER NOT NULL,
      dow INTEGER NOT NULL,
      topic TEXT NOT NULL,
      root_prefix TEXT NOT NULL,
      device_name TEXT NOT NULL,
      room_id TEXT NOT NULL,
      floor_id TEXT NOT NULL,
      traffic_class TEXT NOT NULL,
      retain INTEGER NOT NULL,
      qos INTEGER NOT NULL,
      payload_bytes INTEGER NOT NULL,
      payload TEXT NOT NULL,
      payload_sha1 TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_raw_ts ON raw_messages(ts DESC);
    CREATE INDEX IF NOT EXISTS idx_raw_topic_ts ON raw_messages(topic, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_raw_class_ts ON raw_messages(traffic_class, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_raw_room_ts ON raw_messages(room_id, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_raw_day ON raw_messages(day);
    CREATE INDEX IF NOT EXISTS idx_raw_dedup ON raw_messages(topic, payload_sha1, ts);

    CREATE TABLE IF NOT EXISTS semantic_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      raw_id INTEGER,
      ts INTEGER NOT NULL,
      day TEXT NOT NULL,
      hour INTEGER NOT NULL,
      dow INTEGER NOT NULL,
      is_weekend INTEGER NOT NULL,
      topic TEXT NOT NULL,
      device_name TEXT NOT NULL,
      room_id TEXT NOT NULL,
      floor_id TEXT NOT NULL,
      category TEXT NOT NULL,
      event_type TEXT NOT NULL,
      actor_guess TEXT NOT NULL,
      trigger_device TEXT,
      summary TEXT NOT NULL,
      prev_val TEXT,
      next_val TEXT,
      numeric_val REAL,
      meta_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_sem_ts ON semantic_events(ts DESC);
    CREATE INDEX IF NOT EXISTS idx_sem_dev_ts ON semantic_events(device_name, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_sem_room_ts ON semantic_events(room_id, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_sem_type_ts ON semantic_events(event_type, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_sem_day_hour ON semantic_events(day, hour);

    CREATE TABLE IF NOT EXISTS hourly_rollups (
      day TEXT NOT NULL,
      hour INTEGER NOT NULL,
      dow INTEGER NOT NULL,
      is_weekend INTEGER NOT NULL,
      room_id TEXT NOT NULL,
      device_name TEXT NOT NULL,
      traffic_class TEXT NOT NULL,
      msg_count INTEGER NOT NULL DEFAULT 0,
      human_event_count INTEGER NOT NULL DEFAULT 0,
      state_change_count INTEGER NOT NULL DEFAULT 0,
      command_count INTEGER NOT NULL DEFAULT 0,
      bytes_total INTEGER NOT NULL DEFAULT 0,
      on_transitions INTEGER NOT NULL DEFAULT 0,
      off_transitions INTEGER NOT NULL DEFAULT 0,
      power_sum REAL NOT NULL DEFAULT 0,
      power_samples INTEGER NOT NULL DEFAULT 0,
      max_power_w REAL,
      temp_sum REAL NOT NULL DEFAULT 0,
      temp_samples INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, hour, room_id, device_name, traffic_class)
    );

    CREATE TABLE IF NOT EXISTS transitions (
      from_room TEXT NOT NULL,
      from_device TEXT NOT NULL,
      from_event TEXT NOT NULL,
      to_room TEXT NOT NULL,
      to_device TEXT NOT NULL,
      to_event TEXT NOT NULL,
      time_bucket TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      total_gap_sec REAL NOT NULL DEFAULT 0,
      last_ts INTEGER NOT NULL,
      PRIMARY KEY (from_room, from_device, from_event, to_room, to_device, to_event, time_bucket)
    );

    CREATE TABLE IF NOT EXISTS appliance_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_name TEXT NOT NULL,
      room_id TEXT NOT NULL,
      role TEXT NOT NULL,
      started_ts INTEGER NOT NULL,
      ended_ts INTEGER NOT NULL,
      duration_sec INTEGER NOT NULL,
      peak_w REAL NOT NULL,
      avg_w REAL NOT NULL,
      day TEXT NOT NULL,
      hour INTEGER NOT NULL,
      dow INTEGER NOT NULL,
      is_weekend INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_app_sess_ts ON appliance_sessions(started_ts DESC);

    CREATE TABLE IF NOT EXISTS topic_registry (
      topic TEXT PRIMARY KEY,
      root_prefix TEXT NOT NULL,
      device_name TEXT NOT NULL,
      room_id TEXT NOT NULL,
      traffic_class TEXT NOT NULL,
      first_seen_ts INTEGER NOT NULL,
      last_seen_ts INTEGER NOT NULL,
      total_count INTEGER NOT NULL DEFAULT 0,
      retained_count INTEGER NOT NULL DEFAULT 0,
      total_bytes INTEGER NOT NULL DEFAULT 0,
      interval_ema_sec REAL,
      last_payload_sha1 TEXT,
      sample_payload TEXT,
      json_keys_json TEXT
    );

    CREATE TABLE IF NOT EXISTS device_catalog (
      device_name TEXT PRIMARY KEY,
      ieee TEXT,
      room_id TEXT,
      floor_id TEXT,
      category TEXT,
      manufacturer TEXT,
      model_id TEXT,
      power_source TEXT,
      capabilities_json TEXT,
      last_state_json TEXT,
      updated_ts INTEGER
    );

    CREATE TABLE IF NOT EXISTS ai_profiles (
      id TEXT PRIMARY KEY,
      created_ts INTEGER NOT NULL,
      window_days INTEGER NOT NULL,
      kind TEXT NOT NULL,
      model TEXT,
      agy_run_id TEXT,
      summary_md TEXT NOT NULL,
      profile_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ai_profiles_ts ON ai_profiles(created_ts DESC);
  `);

  // Prepared statements
  const stmtInsertRaw = db.prepare(`
    INSERT INTO raw_messages (
      ts, day, hour, dow, topic, root_prefix, device_name, room_id, floor_id,
      traffic_class, retain, qos, payload_bytes, payload, payload_sha1
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const stmtInsertSemantic = db.prepare(`
    INSERT INTO semantic_events (
      raw_id, ts, day, hour, dow, is_weekend, topic, device_name, room_id, floor_id,
      category, event_type, actor_guess, trigger_device, summary, prev_val, next_val, numeric_val, meta_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const stmtUpsertRollup = db.prepare(`
    INSERT INTO hourly_rollups (
      day, hour, dow, is_weekend, room_id, device_name, traffic_class,
      msg_count, human_event_count, state_change_count, command_count, bytes_total,
      on_transitions, off_transitions, power_sum, power_samples, max_power_w, temp_sum, temp_samples
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(day, hour, room_id, device_name, traffic_class) DO UPDATE SET
      msg_count = msg_count + excluded.msg_count,
      human_event_count = human_event_count + excluded.human_event_count,
      state_change_count = state_change_count + excluded.state_change_count,
      command_count = command_count + excluded.command_count,
      bytes_total = bytes_total + excluded.bytes_total,
      on_transitions = on_transitions + excluded.on_transitions,
      off_transitions = off_transitions + excluded.off_transitions,
      power_sum = power_sum + excluded.power_sum,
      power_samples = power_samples + excluded.power_samples,
      max_power_w = CASE
        WHEN excluded.max_power_w IS NULL THEN max_power_w
        WHEN max_power_w IS NULL THEN excluded.max_power_w
        WHEN excluded.max_power_w > max_power_w THEN excluded.max_power_w
        ELSE max_power_w
      END,
      temp_sum = temp_sum + excluded.temp_sum,
      temp_samples = temp_samples + excluded.temp_samples
  `);

  const stmtUpsertTransition = db.prepare(`
    INSERT INTO transitions (
      from_room, from_device, from_event, to_room, to_device, to_event, time_bucket,
      count, total_gap_sec, last_ts
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    ON CONFLICT(from_room, from_device, from_event, to_room, to_device, to_event, time_bucket) DO UPDATE SET
      count = count + 1,
      total_gap_sec = total_gap_sec + excluded.total_gap_sec,
      last_ts = MAX(last_ts, excluded.last_ts)
  `);

  const stmtInsertAppSession = db.prepare(`
    INSERT INTO appliance_sessions (
      device_name, room_id, role, started_ts, ended_ts, duration_sec, peak_w, avg_w, day, hour, dow, is_weekend
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const stmtSelectTopicReg = db.prepare(`
    SELECT last_seen_ts, interval_ema_sec, last_payload_sha1 FROM topic_registry WHERE topic = ?
  `);

  const stmtUpsertTopicReg = db.prepare(`
    INSERT INTO topic_registry (
      topic, root_prefix, device_name, room_id, traffic_class,
      first_seen_ts, last_seen_ts, total_count, retained_count, total_bytes,
      interval_ema_sec, last_payload_sha1, sample_payload, json_keys_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(topic) DO UPDATE SET
      root_prefix = excluded.root_prefix,
      device_name = excluded.device_name,
      room_id = excluded.room_id,
      traffic_class = excluded.traffic_class,
      last_seen_ts = MAX(last_seen_ts, excluded.last_seen_ts),
      total_count = total_count + 1,
      retained_count = retained_count + excluded.retained_count,
      total_bytes = total_bytes + excluded.total_bytes,
      interval_ema_sec = excluded.interval_ema_sec,
      last_payload_sha1 = excluded.last_payload_sha1,
      sample_payload = excluded.sample_payload,
      json_keys_json = excluded.json_keys_json
  `);

  const stmtBumpRetainedTopic = db.prepare(`
    UPDATE topic_registry
    SET last_seen_ts = MAX(last_seen_ts, ?),
        total_count = total_count + 1,
        retained_count = retained_count + 1
    WHERE topic = ?
  `);

  const stmtUpsertDeviceState = db.prepare(`
    INSERT INTO device_catalog (
      device_name, room_id, floor_id, category, last_state_json, updated_ts
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_name) DO UPDATE SET
      room_id = COALESCE(room_id, excluded.room_id),
      floor_id = COALESCE(floor_id, excluded.floor_id),
      category = COALESCE(category, excluded.category),
      last_state_json = excluded.last_state_json,
      updated_ts = excluded.updated_ts
  `);

  const stmtUpsertCatalogDev = db.prepare(`
    INSERT INTO device_catalog (
      device_name, ieee, room_id, floor_id, category, manufacturer, model_id, power_source, capabilities_json, updated_ts
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_name) DO UPDATE SET
      ieee = COALESCE(excluded.ieee, ieee),
      room_id = excluded.room_id,
      floor_id = excluded.floor_id,
      category = excluded.category,
      manufacturer = COALESCE(excluded.manufacturer, manufacturer),
      model_id = COALESCE(excluded.model_id, model_id),
      power_source = COALESCE(excluded.power_source, power_source),
      capabilities_json = excluded.capabilities_json,
      updated_ts = excluded.updated_ts
  `);

  const stmtCheckDedup = db.prepare(`
    SELECT 1 AS hit FROM raw_messages WHERE topic = ? AND payload_sha1 = ? AND ts BETWEEN ? AND ? LIMIT 1
  `);

  // In-memory cache of topic_registry metadata for fast retained dedup & EMA
  const topicCache = new Map();
  for (const row of db.prepare("SELECT topic, last_seen_ts, interval_ema_sec, last_payload_sha1 FROM topic_registry").all()) {
    topicCache.set(row.topic, {
      lastSeenTs: row.last_seen_ts,
      emaSec: row.interval_ema_sec,
      lastSha1: row.last_payload_sha1,
    });
  }

  let pendingQueue = [];
  let flushTimer = null;
  let closed = false;
  let rawCountCache = null;
  let semCountCache = null;

  function runInTransaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const res = fn();
      db.exec("COMMIT");
      return res;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw err;
    }
  }

  function applyClassifiedItem(item) {
    const r = item.rawRecord;
    let cached = topicCache.get(r.topic);
    if (!cached) {
      const row = stmtSelectTopicReg.get(r.topic);
      if (row) {
        cached = { lastSeenTs: row.last_seen_ts, emaSec: row.interval_ema_sec, lastSha1: row.last_payload_sha1 };
      }
    }

    // Deduplicate identical retained bursts cleanly
    if (r.retain === 1 && cached && cached.lastSha1 === r.payloadSha1) {
      stmtBumpRetainedTopic.run(r.ts, r.topic);
      cached.lastSeenTs = Math.max(cached.lastSeenTs || 0, r.ts);
      topicCache.set(r.topic, cached);
      if (item.deviceStateUpdate) {
        const dsu = item.deviceStateUpdate;
        const ctx = houseContext.resolveDeviceContext(`zigbee2mqtt/${dsu.deviceName}`);
        stmtUpsertDeviceState.run(
          dsu.deviceName,
          ctx.roomId,
          ctx.floorId,
          ctx.category,
          JSON.stringify(dsu.state),
          dsu.ts
        );
      }
      return;
    }

    let nextEma = cached ? cached.emaSec : null;
    if (r.retain === 0 && cached && cached.lastSeenTs && r.ts > cached.lastSeenTs) {
      const deltaSec = (r.ts - cached.lastSeenTs) / 1000;
      if (deltaSec >= 0.05 && deltaSec <= 86400) {
        nextEma = nextEma === null || nextEma === undefined ? deltaSec : Number((nextEma * 0.8 + deltaSec * 0.2).toFixed(2));
      }
    }

    let rawId = null;
    if (!item.skipRawStore) {
      const info = stmtInsertRaw.run(
        r.ts,
        r.day,
        r.hour,
        r.dow,
        r.topic,
        r.rootPrefix,
        r.deviceName,
        r.roomId,
        r.floorId,
        r.trafficClass,
        r.retain,
        r.qos,
        r.payloadBytes,
        r.payloadTruncated,
        r.payloadSha1
      );
      rawId = Number(info.lastInsertRowid);
      if (rawCountCache !== null) rawCountCache += 1;
    }

    stmtUpsertTopicReg.run(
      r.topic,
      r.rootPrefix,
      r.deviceName,
      r.roomId,
      r.trafficClass,
      r.ts,
      r.ts,
      r.retain,
      r.payloadBytes,
      nextEma !== null && nextEma !== undefined ? Number(nextEma) : null,
      r.payloadSha1,
      r.payloadTruncated.slice(0, 600),
      JSON.stringify(r.jsonKeys || [])
    );
    topicCache.set(r.topic, {
      lastSeenTs: Math.max(cached ? cached.lastSeenTs || 0 : 0, r.ts),
      emaSec: nextEma,
      lastSha1: r.payloadSha1,
    });

    if (r.retain === 0) {
      const rd = item.rollupDelta;
      stmtUpsertRollup.run(
        rd.day,
        rd.hour,
        rd.dow,
        rd.isWeekend,
        rd.roomId,
        rd.deviceName,
        rd.trafficClass,
        rd.msgCount,
        rd.humanEventCount,
        rd.stateChangeCount,
        rd.commandCount,
        rd.bytesTotal,
        rd.onDelta,
        rd.offDelta,
        rd.powerW !== null && rd.powerW !== undefined ? rd.powerW : 0,
        rd.powerW !== null && rd.powerW !== undefined ? 1 : 0,
        rd.powerW !== null && rd.powerW !== undefined ? rd.powerW : null,
        rd.tempC !== null && rd.tempC !== undefined ? rd.tempC : 0,
        rd.tempC !== null && rd.tempC !== undefined ? 1 : 0
      );
    }

    for (const ev of item.semanticEvents || []) {
      stmtInsertSemantic.run(
        rawId,
        ev.ts,
        ev.day,
        ev.hour,
        ev.dow,
        ev.isWeekend,
        ev.topic,
        ev.deviceName,
        ev.roomId,
        ev.floorId,
        ev.category,
        ev.eventType,
        ev.actorGuess,
        ev.triggerDevice || null,
        ev.summary,
        ev.prevVal !== undefined ? ev.prevVal : null,
        ev.nextVal !== undefined ? ev.nextVal : null,
        ev.numericVal !== undefined ? ev.numericVal : null,
        ev.meta ? JSON.stringify(ev.meta) : null
      );
      if (semCountCache !== null) semCountCache += 1;
    }

    for (const tr of item.transitions || []) {
      stmtUpsertTransition.run(
        tr.fromRoom,
        tr.fromDevice,
        tr.fromEvent,
        tr.toRoom,
        tr.toDevice,
        tr.toEvent,
        tr.timeBucket,
        tr.gapSec,
        tr.ts
      );
    }

    if (item.applianceSessionCompleted) {
      const s = item.applianceSessionCompleted;
      stmtInsertAppSession.run(
        s.deviceName,
        s.roomId,
        s.role,
        s.startedTs,
        s.endedTs,
        s.durationSec,
        s.peakW,
        s.avgW,
        s.day,
        s.hour,
        s.dow,
        s.isWeekend
      );
    }

    if (item.deviceStateUpdate) {
      const dsu = item.deviceStateUpdate;
      const ctx = houseContext.resolveDeviceContext(`zigbee2mqtt/${dsu.deviceName}`);
      stmtUpsertDeviceState.run(
        dsu.deviceName,
        ctx.roomId,
        ctx.floorId,
        ctx.category,
        JSON.stringify(dsu.state),
        dsu.ts
      );
    }
  }

  function flushNow() {
    if (closed) return 0;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!pendingQueue.length) return 0;
    const batch = pendingQueue;
    pendingQueue = [];
    runInTransaction(() => {
      for (const item of batch) {
        applyClassifiedItem(item);
      }
    });
    return batch.length;
  }

  function enqueueClassified(item) {
    if (closed || !item) return;
    pendingQueue.push(item);
    if (pendingQueue.length >= maxBatchSize) {
      try {
        flushNow();
      } catch (err) {
        log(`[db] flush error: ${err.message}`);
      }
    } else if (!flushTimer) {
      flushTimer = setTimeout(() => {
        flushTimer = null;
        try {
          flushNow();
        } catch (err) {
          log(`[db] timer flush error: ${err.message}`);
        }
      }, flushIntervalMs);
    }
  }

  function upsertDeviceCatalog(devices) {
    if (closed || !Array.isArray(devices) || !devices.length) return 0;
    const now = Date.now();
    runInTransaction(() => {
      for (const d of devices) {
        if (!d || !d.friendlyName) continue;
        const ctx = houseContext.resolveDeviceContext(`zigbee2mqtt/${d.friendlyName}`, d);
        stmtUpsertCatalogDev.run(
          d.friendlyName,
          d.ieee || null,
          ctx.roomId,
          ctx.floorId,
          ctx.category,
          d.manufacturer || null,
          d.modelId || null,
          d.powerSource || null,
          JSON.stringify(d.capabilities || {}),
          now
        );
      }
    });
    return devices.length;
  }

  function queryRawMessages({
    q = "",
    topic = "",
    prefix = "",
    trafficClass = "",
    roomId = "",
    deviceName = "",
    includeRetained = false,
    includeBridgeLogs = false,
    sinceTs = null,
    untilTs = null,
    limit = 100,
    offset = 0,
  } = {}) {
    flushNow();
    const conds = [];
    const params = [];

    if (!includeRetained) {
      conds.push("retain = 0");
    }
    if (!includeBridgeLogs && trafficClass !== "bridge_log") {
      conds.push("traffic_class != 'bridge_log'");
    }
    if (topic) {
      conds.push("topic = ?");
      params.push(String(topic));
    }
    if (prefix) {
      conds.push("root_prefix = ?");
      params.push(String(prefix));
    }
    if (trafficClass) {
      conds.push("traffic_class = ?");
      params.push(String(trafficClass));
    }
    if (roomId) {
      conds.push("room_id = ?");
      params.push(String(roomId));
    }
    if (deviceName) {
      conds.push("device_name = ?");
      params.push(String(deviceName));
    }
    if (Number.isFinite(sinceTs)) {
      conds.push("ts >= ?");
      params.push(Number(sinceTs));
    }
    if (Number.isFinite(untilTs)) {
      conds.push("ts <= ?");
      params.push(Number(untilTs));
    }
    if (q) {
      conds.push("(topic LIKE ? OR device_name LIKE ? OR payload LIKE ?)");
      const like = `%${String(q)}%`;
      params.push(like, like, like);
    }

    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const lim = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 1000);
    const off = Math.max(parseInt(offset, 10) || 0, 0);

    const totalRow = db.prepare(`SELECT COUNT(*) AS cnt FROM raw_messages ${where}`).get(...params);
    const rows = db
      .prepare(`SELECT * FROM raw_messages ${where} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, lim, off);

    return {
      total: totalRow ? totalRow.cnt : 0,
      limit: lim,
      offset: off,
      items: rows,
    };
  }

  function querySemanticEvents({
    q = "",
    roomId = "",
    deviceName = "",
    eventType = "",
    actorGuess = "",
    sinceTs = null,
    untilTs = null,
    limit = 100,
    offset = 0,
  } = {}) {
    flushNow();
    const conds = [];
    const params = [];

    if (roomId) {
      conds.push("room_id = ?");
      params.push(String(roomId));
    }
    if (deviceName) {
      conds.push("device_name = ?");
      params.push(String(deviceName));
    }
    if (eventType) {
      conds.push("event_type = ?");
      params.push(String(eventType));
    }
    if (actorGuess) {
      conds.push("actor_guess = ?");
      params.push(String(actorGuess));
    }
    if (Number.isFinite(sinceTs)) {
      conds.push("ts >= ?");
      params.push(Number(sinceTs));
    }
    if (Number.isFinite(untilTs)) {
      conds.push("ts <= ?");
      params.push(Number(untilTs));
    }
    if (q) {
      conds.push("(device_name LIKE ? OR summary LIKE ? OR topic LIKE ? OR trigger_device LIKE ?)");
      const like = `%${String(q)}%`;
      params.push(like, like, like, like);
    }

    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const lim = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 1000);
    const off = Math.max(parseInt(offset, 10) || 0, 0);

    const totalRow = db.prepare(`SELECT COUNT(*) AS cnt FROM semantic_events ${where}`).get(...params);
    const rows = db
      .prepare(`SELECT * FROM semantic_events ${where} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, lim, off);

    return {
      total: totalRow ? totalRow.cnt : 0,
      limit: lim,
      offset: off,
      items: rows.map((r) => ({
        ...r,
        meta: r.meta_json ? safeParseJson(r.meta_json) : null,
      })),
    };
  }

  function safeParseJson(str) {
    try {
      return JSON.parse(str);
    } catch {
      return null;
    }
  }

  function listTopics({ q = "", prefix = "", trafficClass = "", sort = "count", limit = 250 } = {}) {
    flushNow();
    const conds = [];
    const params = [];
    if (prefix) {
      conds.push("root_prefix = ?");
      params.push(String(prefix));
    }
    if (trafficClass) {
      conds.push("traffic_class = ?");
      params.push(String(trafficClass));
    }
    if (q) {
      conds.push("(topic LIKE ? OR device_name LIKE ? OR room_id LIKE ?)");
      const like = `%${String(q)}%`;
      params.push(like, like, like);
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const orderMap = {
      count: "total_count DESC, last_seen_ts DESC",
      bytes: "total_bytes DESC, total_count DESC",
      recent: "last_seen_ts DESC",
      topic: "topic ASC",
      interval: "COALESCE(interval_ema_sec, 999999) ASC",
    };
    const orderBy = orderMap[sort] || orderMap.count;
    const lim = Math.min(Math.max(parseInt(limit, 10) || 250, 1), 2000);

    const rows = db.prepare(`SELECT * FROM topic_registry ${where} ORDER BY ${orderBy} LIMIT ?`).all(...params, lim);
    return rows.map((r) => ({
      ...r,
      jsonKeys: r.json_keys_json ? safeParseJson(r.json_keys_json) || [] : [],
    }));
  }

  function listDevices() {
    flushNow();
    const rows = db.prepare("SELECT * FROM device_catalog ORDER BY device_name ASC").all();
    return rows.map((r) => ({
      deviceName: r.device_name,
      ieee: r.ieee,
      roomId: r.room_id,
      floorId: r.floor_id,
      category: r.category,
      manufacturer: r.manufacturer,
      modelId: r.model_id,
      powerSource: r.power_source,
      capabilities: r.capabilities_json ? safeParseJson(r.capabilities_json) || {} : {},
      lastState: r.last_state_json ? safeParseJson(r.last_state_json) || {} : {},
      updatedTs: r.updated_ts,
    }));
  }

  function exportRawMessagesSince(sinceTs = 0, limit = 2000) {
    flushNow();
    const lim = Math.min(Math.max(parseInt(limit, 10) || 2000, 1), 10000);
    const rows = db
      .prepare(
        `SELECT id, ts, topic, retain, qos, payload_bytes, payload, payload_sha1
         FROM raw_messages
         WHERE ts > ?
         ORDER BY ts ASC, id ASC
         LIMIT ?`
      )
      .all(Number(sinceTs) || 0, lim);
    return rows;
  }

  function importBackfillMessages(messages, classifier) {
    flushNow();
    if (!Array.isArray(messages) || !messages.length || !classifier) {
      return { imported: 0, skipped: 0 };
    }
    const sorted = [...messages]
      .filter((m) => m && m.topic && Number.isFinite(Number(m.ts)))
      .sort((a, b) => Number(a.ts) - Number(b.ts));

    let imported = 0;
    let skipped = 0;
    runInTransaction(() => {
      for (const m of sorted) {
        const ts = Number(m.ts);
        const topic = String(m.topic);
        const payload = typeof m.payload === "string" ? m.payload : String(m.payload || "");
        const sha1 = m.payload_sha1 || require("./classifier").sha1Hex(payload);
        const hit = stmtCheckDedup.get(topic, sha1, ts - 2000, ts + 2000);
        if (hit) {
          skipped += 1;
          continue;
        }
        const classified = classifier.classifyPacket({
          ts,
          topic,
          payload,
          payloadBytes: m.payload_bytes || Buffer.byteLength(payload, "utf8"),
          retain: Boolean(m.retain),
          qos: Number(m.qos) || 0,
        });
        applyClassifiedItem(classified);
        imported += 1;
      }
    });
    return { imported, skipped };
  }

  function saveAiProfile({ id, createdTs = Date.now(), windowDays = 7, kind = "ai_synthesis", model = null, agyRunId = null, summaryMd = "", profileJson = null }) {
    flushNow();
    const recId = id || `prof-${createdTs.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    db.prepare(
      `INSERT INTO ai_profiles (id, created_ts, window_days, kind, model, agy_run_id, summary_md, profile_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         created_ts = excluded.created_ts,
         window_days = excluded.window_days,
         kind = excluded.kind,
         model = excluded.model,
         agy_run_id = excluded.agy_run_id,
         summary_md = excluded.summary_md,
         profile_json = excluded.profile_json`
    ).run(
      recId,
      Number(createdTs),
      Number(windowDays) || 7,
      String(kind || "ai_synthesis"),
      model ? String(model) : null,
      agyRunId ? String(agyRunId) : null,
      String(summaryMd || ""),
      profileJson ? (typeof profileJson === "string" ? profileJson : JSON.stringify(profileJson)) : null
    );
    return {
      id: recId,
      createdTs: Number(createdTs),
      createdAt: new Date(Number(createdTs)).toISOString(),
      windowDays: Number(windowDays) || 7,
      kind: String(kind || "ai_synthesis"),
      model: model || null,
      agyRunId: agyRunId || null,
      summaryMd: String(summaryMd || ""),
    };
  }

  function listAiProfiles(limit = 20) {
    flushNow();
    const lim = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
    const rows = db
      .prepare("SELECT id, created_ts, window_days, kind, model, agy_run_id, summary_md FROM ai_profiles ORDER BY created_ts DESC LIMIT ?")
      .all(lim);
    return rows.map((r) => ({
      id: r.id,
      createdTs: r.created_ts,
      createdAt: new Date(r.created_ts).toISOString(),
      windowDays: r.window_days,
      kind: r.kind,
      model: r.model,
      agyRunId: r.agy_run_id,
      summaryMd: r.summary_md,
    }));
  }

  function getLatestAiSynthesis() {
    flushNow();
    const r = db
      .prepare(
        "SELECT id, created_ts, window_days, kind, model, agy_run_id, summary_md FROM ai_profiles WHERE kind = 'ai_synthesis' ORDER BY created_ts DESC LIMIT 1"
      )
      .get();
    if (!r) return null;
    return {
      id: r.id,
      createdTs: r.created_ts,
      createdAt: new Date(r.created_ts).toISOString(),
      windowDays: r.window_days,
      kind: r.kind,
      model: r.model,
      agyRunId: r.agy_run_id,
      summaryMd: r.summary_md,
    };
  }

  function getDbFileSizeBytes() {
    let total = 0;
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        const st = fs.statSync(`${resolvedDbPath}${suffix}`);
        total += st.size || 0;
      } catch {}
    }
    return total;
  }

  function getUsedDataBytes() {
    try {
      const pageSize = Number((db.prepare("PRAGMA page_size").get() || {}).page_size || 4096);
      const pageCount = Number((db.prepare("PRAGMA page_count").get() || {}).page_count || 0);
      const freelistCount = Number((db.prepare("PRAGMA freelist_count").get() || {}).freelist_count || 0);
      return Math.max(0, pageCount - freelistCount) * pageSize;
    } catch {
      return getDbFileSizeBytes();
    }
  }

  function getDbStats() {
    flushNow();
    if (rawCountCache === null) {
      const rawRow = db.prepare("SELECT COUNT(*) AS cnt FROM raw_messages").get();
      rawCountCache = rawRow ? Number(rawRow.cnt || 0) : 0;
    }
    if (semCountCache === null) {
      const semRow = db.prepare("SELECT COUNT(*) AS cnt FROM semantic_events").get();
      semCountCache = semRow ? Number(semRow.cnt || 0) : 0;
    }
    const minRow = db.prepare("SELECT ts FROM raw_messages ORDER BY ts ASC LIMIT 1").get();
    const maxRow = db.prepare("SELECT ts FROM raw_messages ORDER BY ts DESC LIMIT 1").get();
    const minTs = minRow && minRow.ts !== null && minRow.ts !== undefined ? minRow.ts : null;
    const maxTs = maxRow && maxRow.ts !== null && maxRow.ts !== undefined ? maxRow.ts : null;
    const topRow = db.prepare("SELECT COUNT(*) AS cnt, SUM(total_count) AS totalCount, SUM(retained_count) AS retainedCount, SUM(total_bytes) AS totalBytes FROM topic_registry").get();
    const devRow = db.prepare("SELECT COUNT(*) AS cnt FROM device_catalog").get();
    const sessRow = db.prepare("SELECT COUNT(*) AS cnt FROM appliance_sessions").get();
    const sizeBytes = getDbFileSizeBytes();

    return {
      dbPath: resolvedDbPath,
      dbSizeMB: Number((sizeBytes / (1024 * 1024)).toFixed(2)),
      dbSizeBytes: sizeBytes,
      pendingQueue: pendingQueue.length,
      rawMessageCount: rawCountCache,
      semanticEventCount: semCountCache,
      uniqueTopics: topRow ? topRow.cnt : 0,
      catalogDeviceCount: devRow ? devRow.cnt : 0,
      applianceSessionCount: sessRow ? sessRow.cnt : 0,
      totalSeenMessages: (topRow && topRow.totalCount) || 0,
      retainedSeenMessages: (topRow && topRow.retainedCount) || 0,
      totalSeenBytes: (topRow && topRow.totalBytes) || 0,
      oldestTs: minTs,
      newestTs: maxTs,
      oldestAt: minTs ? new Date(minTs).toISOString() : null,
      newestAt: maxTs ? new Date(maxTs).toISOString() : null,
    };
  }

  function pruneRetention({ retentionDays = {}, maxDbMB = 1024, nowMs = Date.now() } = {}) {
    flushNow();
    const dayMs = 86400 * 1000;
    const classes = [
      ["bridge_log", retentionDays.bridge_log || 2],
      ["discovery", retentionDays.discovery || 3],
      ["media_state", retentionDays.media_state || 1],
      ["app_event", retentionDays.app_event || 3],
      ["telemetry", retentionDays.telemetry || 14],
      ["system_meta", retentionDays.system_meta || 14],
      ["other", retentionDays.other || 14],
      ["human_action", retentionDays.human_action || 30],
      ["state_change", retentionDays.state_change || 30],
      ["command", retentionDays.command || 30],
      ["frigate_event", retentionDays.frigate_event || 7],
    ];

    let deletedRaw = 0;
    let deletedSemantic = 0;

    runInTransaction(() => {
      const delClassStmt = db.prepare("DELETE FROM raw_messages WHERE traffic_class = ? AND ts < ?");
      for (const [cls, days] of classes) {
        const cutoff = nowMs - Math.max(1, Number(days)) * dayMs;
        const info = delClassStmt.run(cls, cutoff);
        deletedRaw += Number(info.changes || 0);
      }
      const semCutoff = nowMs - Math.max(1, Number(retentionDays.semantic_events || 180)) * dayMs;
      const semInfo = db.prepare("DELETE FROM semantic_events WHERE ts < ?").run(semCutoff);
      deletedSemantic += Number(semInfo.changes || 0);
    });

    const maxBytes = Math.max(64, Number(maxDbMB) || 1024) * 1024 * 1024;
    let trimmedForSize = 0;
    if (getUsedDataBytes() > maxBytes * 0.9) {
      const trimOrder = [
        "media_state",
        "bridge_log",
        "discovery",
        "app_event",
        "telemetry",
        "system_meta",
        "frigate_event",
        "other",
      ];
      const stmtTrim = db.prepare(
        "DELETE FROM raw_messages WHERE id IN (SELECT id FROM raw_messages WHERE traffic_class = ? ORDER BY ts ASC LIMIT 5000)"
      );
      for (const cls of trimOrder) {
        for (let iter = 0; iter < 40; iter += 1) {
          const info = runInTransaction(() => stmtTrim.run(cls));
          const ch = Number(info.changes || 0);
          trimmedForSize += ch;
          if (ch < 5000) break;
          if (getUsedDataBytes() <= maxBytes * 0.8) break;
        }
        if (getUsedDataBytes() <= maxBytes * 0.8) break;
      }
    }

    try {
      db.exec("PRAGMA incremental_vacuum(16384);");
    } catch {}
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {}
    rawCountCache = null;
    semCountCache = null;
    const currentSize = getDbFileSizeBytes();

    return {
      ok: true,
      deletedRaw,
      deletedSemantic,
      trimmedForSize,
      dbSizeMB: Number((currentSize / (1024 * 1024)).toFixed(2)),
    };
  }

  function close() {
    if (closed) return;
    try {
      flushNow();
    } catch {}
    closed = true;
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {}
    db.close();
  }

  return {
    db,
    resolvedDbPath,
    enqueueClassified,
    flushNow,
    upsertDeviceCatalog,
    queryRawMessages,
    querySemanticEvents,
    listTopics,
    listDevices,
    exportRawMessagesSince,
    importBackfillMessages,
    saveAiProfile,
    listAiProfiles,
    getLatestAiSynthesis,
    getDbStats,
    pruneRetention,
    close,
  };
}

module.exports = {
  createProfilerDb,
};

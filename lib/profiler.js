"use strict";

const houseContext = require("./house-context");

const DOW_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function safeJsonParse(str, fallback = null) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

function getRoomMeta(roomId) {
  const r = houseContext.ROOM_BY_ID.get(roomId);
  if (r) {
    const fl = houseContext.FLOOR_BY_ID.get(r.floorId);
    return {
      roomId: r.id,
      roomName: r.name,
      floorId: r.floorId,
      floorName: fl ? fl.name : r.floorId,
    };
  }
  if (roomId === "system") {
    return { roomId: "system", roomName: "System & Mesh", floorId: "system", floorName: "System" };
  }
  return { roomId: roomId || "utility", roomName: roomId || "Utility", floorId: "outdoors", floorName: "Outdoors & Utility" };
}

function computeConfidenceLevel(observedHours) {
  if (observedHours >= 24 * 30) return "mature";
  if (observedHours >= 24 * 7) return "established";
  if (observedHours >= 24) return "emerging";
  return "bootstrapping";
}

function inferScheduleFromHours(hourlyArr) {
  const active = hourlyArr.filter((h) => h.humanEvents + h.onTransitions > 0);
  if (!active.length) {
    return {
      wakeHour: null,
      peakHour: null,
      sleepHour: null,
    };
  }
  const maxVal = Math.max(...active.map((h) => h.humanEvents + h.onTransitions));
  const threshold = Math.max(1, Math.ceil(maxVal * 0.2));

  // Wake hour: earliest hour between 04..13 meeting threshold
  let wakeHour = null;
  for (let hr = 4; hr <= 13; hr += 1) {
    const score = hourlyArr[hr].humanEvents + hourlyArr[hr].onTransitions;
    if (score >= threshold) {
      wakeHour = hr;
      break;
    }
  }
  if (wakeHour === null) {
    const morn = active.find((h) => h.hour >= 4 && h.hour <= 14);
    wakeHour = morn ? morn.hour : active[0].hour;
  }

  // Peak hour: highest combined human+state activity
  let peakHour = active[0].hour;
  let peakScore = -1;
  for (const h of hourlyArr) {
    const s = h.humanEvents * 2 + h.onTransitions + h.stateChanges;
    if (s > peakScore) {
      peakScore = s;
      peakHour = h.hour;
    }
  }

  // Sleep hour: last hour >= 18 meeting threshold before quiet night (01..03)
  let sleepHour = null;
  for (let hr = 23; hr >= 18; hr -= 1) {
    const score = hourlyArr[hr].humanEvents + hourlyArr[hr].onTransitions;
    if (score >= threshold) {
      sleepHour = hr;
      break;
    }
  }

  return { wakeHour, peakHour, sleepHour };
}

function formatHourRange(hr) {
  if (hr === null || hr === undefined) return "insufficient data";
  const h = ((Number(hr) % 24) + 24) % 24;
  return `${String(h).padStart(2, "0")}:00`;
}

function buildUsageProfile(
  dbWrapper,
  { days = 7, timeZone = "America/New_York", liveTapSnapshot = null, nowMs = Date.now() } = {}
) {
  dbWrapper.flushNow();
  const db = dbWrapper.db;
  const windowDays = Math.min(Math.max(parseInt(days, 10) || 7, 1), 180);
  const sinceTs = nowMs - windowDays * 86400 * 1000;
  const sinceDay = houseContext.getLocalTimeParts(sinceTs, timeZone).day;
  const nowParts = houseContext.getLocalTimeParts(nowMs, timeZone);

  // 1. Global / Window Meta
  const dbStats = dbWrapper.getDbStats();
  const winRollupTotals = db
    .prepare(
      `SELECT
         SUM(msg_count) AS liveMessages,
         SUM(human_event_count) AS humanEvents,
         SUM(state_change_count) AS stateChanges,
         SUM(command_count) AS commands,
         SUM(bytes_total) AS bytesTotal,
         COUNT(DISTINCT day) AS observedDays
       FROM hourly_rollups
       WHERE day >= ?`
    )
    .get(sinceDay);

  const rawTimeRange = db
    .prepare("SELECT MIN(ts) AS minTs, MAX(ts) AS maxTs, COUNT(*) AS rawCount FROM raw_messages WHERE ts >= ?")
    .get(sinceTs);

  const firstTs = dbStats.oldestTs || (rawTimeRange && rawTimeRange.minTs) || null;
  const lastTs = dbStats.newestTs || (rawTimeRange && rawTimeRange.maxTs) || null;
  const observedHours = firstTs && lastTs && lastTs > firstTs ? Number(((lastTs - firstTs) / 3600000).toFixed(1)) : 0;
  const winSpanMin =
    rawTimeRange && rawTimeRange.minTs && rawTimeRange.maxTs && rawTimeRange.maxTs > rawTimeRange.minTs
      ? Math.max(1, (rawTimeRange.maxTs - rawTimeRange.minTs) / 60000)
      : Math.max(1, observedHours * 60);

  const liveMessages = (winRollupTotals && winRollupTotals.liveMessages) || 0;
  const humanEventsTotal = (winRollupTotals && winRollupTotals.humanEvents) || 0;
  const stateChangesTotal = (winRollupTotals && winRollupTotals.stateChanges) || 0;
  const commandsTotal = (winRollupTotals && winRollupTotals.commands) || 0;
  const bytesTotal = (winRollupTotals && winRollupTotals.bytesTotal) || 0;
  const observedDays = (winRollupTotals && winRollupTotals.observedDays) || 0;

  const classTotals = db
    .prepare(
      `SELECT traffic_class, SUM(msg_count) AS cnt, SUM(bytes_total) AS bytes
       FROM hourly_rollups WHERE day >= ? GROUP BY traffic_class ORDER BY cnt DESC`
    )
    .all(sinceDay);

  const bridgeLogCount = classTotals
    .filter((c) => c.traffic_class === "bridge_log" || c.traffic_class === "discovery" || c.traffic_class === "system_meta")
    .reduce((a, b) => a + (b.cnt || 0), 0);
  const noiseRatioPct = liveMessages > 0 ? Number(((bridgeLogCount / liveMessages) * 100).toFixed(1)) : 0;

  // 2. Hourly & Weekday/Weekend Rhythms
  const initHourBuckets = () =>
    Array.from({ length: 24 }, (_, hour) => ({
      hour,
      humanEvents: 0,
      stateChanges: 0,
      commands: 0,
      totalMsgs: 0,
      onTransitions: 0,
      offTransitions: 0,
      roomMap: new Map(),
    }));

  const hourlyAll = initHourBuckets();
  const hourlyWeekday = initHourBuckets();
  const hourlyWeekend = initHourBuckets();

  const hrRows = db
    .prepare(
      `SELECT hour, is_weekend, room_id,
              SUM(msg_count) AS msgs,
              SUM(human_event_count) AS hum,
              SUM(state_change_count) AS st,
              SUM(command_count) AS cmd,
              SUM(on_transitions) AS ons,
              SUM(off_transitions) AS offs
       FROM hourly_rollups
       WHERE day >= ?
       GROUP BY hour, is_weekend, room_id`
    )
    .all(sinceDay);

  for (const r of hrRows) {
    const h = Math.min(23, Math.max(0, Number(r.hour) || 0));
    const buckets = [hourlyAll[h], r.is_weekend ? hourlyWeekend[h] : hourlyWeekday[h]];
    for (const b of buckets) {
      b.totalMsgs += r.msgs || 0;
      b.humanEvents += r.hum || 0;
      b.stateChanges += r.st || 0;
      b.commands += r.cmd || 0;
      b.onTransitions += r.ons || 0;
      b.offTransitions += r.offs || 0;
      if (r.room_id && r.room_id !== "system") {
        const score = (r.hum || 0) * 2 + (r.st || 0) + (r.cmd || 0);
        if (score > 0) b.roomMap.set(r.room_id, (b.roomMap.get(r.room_id) || 0) + score);
      }
    }
  }

  const finalizeHours = (arr) =>
    arr.map((b) => ({
      hour: b.hour,
      humanEvents: b.humanEvents,
      stateChanges: b.stateChanges,
      commands: b.commands,
      totalMsgs: b.totalMsgs,
      onTransitions: b.onTransitions,
      offTransitions: b.offTransitions,
      topRooms: Array.from(b.roomMap.entries())
        .sort((a, c) => c[1] - a[1])
        .slice(0, 3)
        .map(([rid]) => rid),
    }));

  const cleanAll = finalizeHours(hourlyAll);
  const cleanWeekday = finalizeHours(hourlyWeekday);
  const cleanWeekend = finalizeHours(hourlyWeekend);

  const weekdaySched = inferScheduleFromHours(cleanWeekday);
  const weekendSched = inferScheduleFromHours(cleanWeekend);
  const allSched = inferScheduleFromHours(cleanAll);

  const dowRows = db
    .prepare(
      `SELECT dow,
              SUM(msg_count) AS totalMsgs,
              SUM(human_event_count) AS humanEvents,
              SUM(state_change_count) AS stateChanges,
              SUM(command_count) AS commands
       FROM hourly_rollups WHERE day >= ? GROUP BY dow`
    )
    .all(sinceDay);
  const dowMap = new Map(dowRows.map((r) => [Number(r.dow), r]));
  const dayOfWeek = DOW_LABELS.map((label, dow) => {
    const r = dowMap.get(dow) || {};
    return {
      dow,
      label,
      totalMsgs: r.totalMsgs || 0,
      humanEvents: r.humanEvents || 0,
      stateChanges: r.stateChanges || 0,
      commands: r.commands || 0,
    };
  });

  // 3. Rooms Ranking
  const roomRows = db
    .prepare(
      `SELECT room_id, hour, is_weekend,
              SUM(msg_count) AS msgs,
              SUM(human_event_count) AS hum,
              SUM(state_change_count) AS st,
              SUM(command_count) AS cmd,
              SUM(on_transitions) AS ons,
              SUM(off_transitions) AS offs,
              SUM(power_sum) AS pSum,
              SUM(power_samples) AS pSamples,
              SUM(temp_sum) AS tSum,
              SUM(temp_samples) AS tSamples
       FROM hourly_rollups
       WHERE day >= ? AND room_id != 'system'
       GROUP BY room_id, hour, is_weekend`
    )
    .all(sinceDay);

  const roomAgg = new Map();
  for (const r of roomRows) {
    let entry = roomAgg.get(r.room_id);
    if (!entry) {
      entry = {
        ...getRoomMeta(r.room_id),
        humanEvents: 0,
        stateChanges: 0,
        commands: 0,
        totalMsgs: 0,
        weekdayActivity: 0,
        weekendActivity: 0,
        onTransitions: 0,
        offTransitions: 0,
        pSum: 0,
        pSamples: 0,
        tSum: 0,
        tSamples: 0,
        hourScores: new Map(),
      };
      roomAgg.set(r.room_id, entry);
    }
    const act = (r.hum || 0) + (r.st || 0) + (r.cmd || 0);
    entry.humanEvents += r.hum || 0;
    entry.stateChanges += r.st || 0;
    entry.commands += r.cmd || 0;
    entry.totalMsgs += r.msgs || 0;
    if (r.is_weekend) entry.weekendActivity += act;
    else entry.weekdayActivity += act;
    entry.onTransitions += r.ons || 0;
    entry.offTransitions += r.offs || 0;
    entry.pSum += r.pSum || 0;
    entry.pSamples += r.pSamples || 0;
    entry.tSum += r.tSum || 0;
    entry.tSamples += r.tSamples || 0;
    if (act > 0) entry.hourScores.set(r.hour, (entry.hourScores.get(r.hour) || 0) + act);
  }

  const topDevicesByRoomRows = db
    .prepare(
      `SELECT room_id, device_name,
              SUM(human_event_count + state_change_count + command_count) AS act,
              SUM(msg_count) AS msgs
       FROM hourly_rollups
       WHERE day >= ? AND room_id != 'system' AND traffic_class != 'bridge_log'
       GROUP BY room_id, device_name
       ORDER BY act DESC, msgs DESC`
    )
    .all(sinceDay);

  const roomTopDevMap = new Map();
  for (const d of topDevicesByRoomRows) {
    if (!roomTopDevMap.has(d.room_id)) roomTopDevMap.set(d.room_id, []);
    const arr = roomTopDevMap.get(d.room_id);
    if (arr.length < 4 && d.act > 0) arr.push({ deviceName: d.device_name, activity: d.act });
  }

  const rooms = Array.from(roomAgg.values())
    .map((rm) => {
      const totalAct = rm.weekdayActivity + rm.weekendActivity;
      const peakHours = Array.from(rm.hourScores.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([hr]) => hr);
      return {
        roomId: rm.roomId,
        roomName: rm.roomName,
        floorId: rm.floorId,
        floorName: rm.floorName,
        humanEvents: rm.humanEvents,
        stateChanges: rm.stateChanges,
        commands: rm.commands,
        totalMsgs: rm.totalMsgs,
        activityScore: rm.humanEvents * 2 + rm.stateChanges + rm.commands,
        weekdaySharePct: totalAct > 0 ? Number(((rm.weekdayActivity / totalAct) * 100).toFixed(1)) : 0,
        weekendSharePct: totalAct > 0 ? Number(((rm.weekendActivity / totalAct) * 100).toFixed(1)) : 0,
        peakHours,
        topDevices: roomTopDevMap.get(rm.roomId) || [],
        onTransitions: rm.onTransitions,
        offTransitions: rm.offTransitions,
        avgPowerW: rm.pSamples > 0 ? Number((rm.pSum / rm.pSamples).toFixed(1)) : null,
        avgTempC: rm.tSamples > 0 ? Number((rm.tSum / rm.tSamples).toFixed(1)) : null,
      };
    })
    .sort((a, b) => b.activityScore - a.activityScore || b.totalMsgs - a.totalMsgs);

  // 4. Interactive Devices, Actor Attribution & Remotes
  const semActorRows = db
    .prepare("SELECT actor_guess, COUNT(*) AS cnt FROM semantic_events WHERE ts >= ? GROUP BY actor_guess ORDER BY cnt DESC")
    .all(sinceTs);

  const totalSemEvents = semActorRows.reduce((a, b) => a + (b.cnt || 0), 0);
  const humanSemEvents = semActorRows
    .filter((r) => String(r.actor_guess || "").startsWith("human_"))
    .reduce((a, b) => a + (b.cnt || 0), 0);
  const autoSemEvents = semActorRows
    .filter((r) => String(r.actor_guess || "").startsWith("automation_"))
    .reduce((a, b) => a + (b.cnt || 0), 0);

  const actorBreakdown = {
    totalEvents: totalSemEvents,
    humanInitiatedCount: humanSemEvents,
    automationCount: autoSemEvents,
    humanInitiatedPct: totalSemEvents > 0 ? Number(((humanSemEvents / totalSemEvents) * 100).toFixed(1)) : 0,
    automationPct: totalSemEvents > 0 ? Number(((autoSemEvents / totalSemEvents) * 100).toFixed(1)) : 0,
    byActor: semActorRows.map((r) => ({
      actor: r.actor_guess,
      count: r.cnt,
      pct: totalSemEvents > 0 ? Number(((r.cnt / totalSemEvents) * 100).toFixed(1)) : 0,
    })),
  };

  const devSemRows = db
    .prepare(
      `SELECT device_name, room_id, category, event_type, actor_guess, hour, COUNT(*) AS cnt
       FROM semantic_events
       WHERE ts >= ? AND event_type != 'climate_shift'
       GROUP BY device_name, room_id, category, event_type, actor_guess, hour`
    )
    .all(sinceTs);

  const devMsgCounts = new Map();
  for (const r of db
    .prepare(
      `SELECT device_name, SUM(msg_count) AS msgs, SUM(on_transitions) AS ons, SUM(off_transitions) AS offs
       FROM hourly_rollups WHERE day >= ? AND traffic_class != 'bridge_log' GROUP BY device_name`
    )
    .all(sinceDay)) {
    devMsgCounts.set(r.device_name, r);
  }

  const devMap = new Map();
  for (const r of devSemRows) {
    let d = devMap.get(r.device_name);
    if (!d) {
      const rm = getRoomMeta(r.room_id);
      const mc = devMsgCounts.get(r.device_name) || {};
      d = {
        deviceName: r.device_name,
        roomId: r.room_id,
        roomName: rm.roomName,
        category: r.category,
        totalMsgs: mc.msgs || 0,
        onCount: mc.ons || 0,
        offCount: mc.offs || 0,
        humanEvents: 0,
        stateChanges: 0,
        commands: 0,
        totalSem: 0,
        actorMap: new Map(),
        eventTypeMap: new Map(),
        hourMap: new Map(),
      };
      devMap.set(r.device_name, d);
    }
    const cnt = r.cnt || 0;
    d.totalSem += cnt;
    if (String(r.actor_guess || "").startsWith("human_")) d.humanEvents += cnt;
    if (r.event_type === "command_set") d.commands += cnt;
    else d.stateChanges += cnt;
    d.actorMap.set(r.actor_guess, (d.actorMap.get(r.actor_guess) || 0) + cnt);
    d.eventTypeMap.set(r.event_type, (d.eventTypeMap.get(r.event_type) || 0) + cnt);
    d.hourMap.set(r.hour, (d.hourMap.get(r.hour) || 0) + cnt);
  }

  const topInteractive = Array.from(devMap.values())
    .map((d) => ({
      deviceName: d.deviceName,
      roomId: d.roomId,
      roomName: d.roomName,
      category: d.category,
      totalMsgs: d.totalMsgs,
      humanEvents: d.humanEvents,
      stateChanges: d.stateChanges,
      commands: d.commands,
      onCount: d.onCount,
      offCount: d.offCount,
      humanInitiatedPct: d.totalSem > 0 ? Number(((d.humanEvents / d.totalSem) * 100).toFixed(1)) : 0,
      peakHours: Array.from(d.hourMap.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([hr]) => hr),
      actorBreakdown: Object.fromEntries(d.actorMap.entries()),
      eventTypes: Object.fromEntries(d.eventTypeMap.entries()),
    }))
    .sort((a, b) => b.humanEvents + b.stateChanges - (a.humanEvents + a.stateChanges) || b.totalMsgs - a.totalMsgs)
    .slice(0, 25);

  const buttonRows = db
    .prepare(
      `SELECT device_name, room_id, next_val AS action, COUNT(*) AS cnt, MAX(ts) AS lastTs
       FROM semantic_events
       WHERE ts >= ? AND event_type = 'button_press'
       GROUP BY device_name, room_id, next_val
       ORDER BY cnt DESC`
    )
    .all(sinceTs);

  const remoteMap = new Map();
  for (const r of buttonRows) {
    let rm = remoteMap.get(r.device_name);
    if (!rm) {
      rm = {
        deviceName: r.device_name,
        roomId: r.room_id,
        roomName: getRoomMeta(r.room_id).roomName,
        totalPresses: 0,
        lastAt: new Date(r.lastTs).toISOString(),
        actions: {},
      };
      remoteMap.set(r.device_name, rm);
    }
    rm.totalPresses += r.cnt;
    if (r.action) rm.actions[r.action] = (rm.actions[r.action] || 0) + r.cnt;
  }
  const remoteButtons = Array.from(remoteMap.values()).sort((a, b) => b.totalPresses - a.totalPresses);

  // 5. Appliance Sessions
  const appSessRows = db
    .prepare(
      `SELECT device_name, room_id, role,
              COUNT(*) AS sessionCount,
              SUM(duration_sec) AS totalSec,
              AVG(duration_sec) AS avgSec,
              MAX(peak_w) AS maxPeakW
       FROM appliance_sessions
       WHERE started_ts >= ?
       GROUP BY device_name, room_id, role
       ORDER BY sessionCount DESC, totalSec DESC`
    )
    .all(sinceTs);

  const appHoursRows = db
    .prepare(
      `SELECT device_name, hour, COUNT(*) AS cnt
       FROM appliance_sessions WHERE started_ts >= ?
       GROUP BY device_name, hour ORDER BY cnt DESC`
    )
    .all(sinceTs);
  const appHourMap = new Map();
  for (const r of appHoursRows) {
    if (!appHourMap.has(r.device_name)) appHourMap.set(r.device_name, []);
    const arr = appHourMap.get(r.device_name);
    if (arr.length < 3) arr.push(r.hour);
  }

  const applianceSessions = appSessRows.map((r) => {
    const sig = houseContext.getApplianceSignature(r.device_name);
    return {
      deviceName: r.device_name,
      label: sig ? sig.label : r.device_name,
      roomId: r.room_id,
      roomName: getRoomMeta(r.room_id).roomName,
      role: r.role,
      sessionCount: r.sessionCount,
      totalActiveMin: Number(((r.totalSec || 0) / 60).toFixed(1)),
      avgDurationMin: Number(((r.avgSec || 0) / 60).toFixed(1)),
      peakW: Number((r.maxPeakW || 0).toFixed(1)),
      typicalHours: appHourMap.get(r.device_name) || [],
    };
  });

  // 6. Routines: Room Transitions, Device Sequences, Causal Chains
  const roomTransRows = db
    .prepare(
      `SELECT from_room, to_room,
              SUM(count) AS cnt,
              SUM(total_gap_sec) AS sumGap,
              MAX(last_ts) AS lastTs
       FROM transitions
       WHERE last_ts >= ? AND from_room != to_room AND from_room != 'system' AND to_room != 'system'
       GROUP BY from_room, to_room
       ORDER BY cnt DESC
       LIMIT 15`
    )
    .all(sinceTs);

  const transTimeBucketStmt = db.prepare(
    `SELECT time_bucket, SUM(count) AS cnt FROM transitions
     WHERE from_room = ? AND to_room = ? AND last_ts >= ?
     GROUP BY time_bucket ORDER BY cnt DESC LIMIT 1`
  );

  const roomTransitions = roomTransRows.map((r) => {
    const tb = transTimeBucketStmt.get(r.from_room, r.to_room, sinceTs);
    return {
      fromRoom: r.from_room,
      fromRoomName: getRoomMeta(r.from_room).roomName,
      toRoom: r.to_room,
      toRoomName: getRoomMeta(r.to_room).roomName,
      count: r.cnt,
      avgGapSec: r.cnt > 0 ? Number((r.sumGap / r.cnt).toFixed(1)) : 0,
      dominantTimeBucket: tb ? tb.time_bucket : "any",
      lastAt: new Date(r.lastTs).toISOString(),
    };
  });

  const devSeqRows = db
    .prepare(
      `SELECT from_device, from_event, to_device, to_event, time_bucket, count, total_gap_sec, last_ts
       FROM transitions
       WHERE last_ts >= ?
       ORDER BY count DESC, last_ts DESC
       LIMIT 15`
    )
    .all(sinceTs);

  const deviceSequences = devSeqRows.map((r) => ({
    fromDevice: r.from_device,
    fromEvent: r.from_event,
    toDevice: r.to_device,
    toEvent: r.to_event,
    timeBucket: r.time_bucket,
    count: r.count,
    avgGapSec: r.count > 0 ? Number((r.total_gap_sec / r.count).toFixed(1)) : 0,
    lastAt: new Date(r.last_ts).toISOString(),
  }));

  const causalRows = db
    .prepare(
      `SELECT trigger_device, device_name, event_type, actor_guess, COUNT(*) AS cnt, MAX(ts) AS lastTs
       FROM semantic_events
       WHERE ts >= ? AND trigger_device IS NOT NULL AND trigger_device != ''
       GROUP BY trigger_device, device_name, event_type, actor_guess
       ORDER BY cnt DESC
       LIMIT 15`
    )
    .all(sinceTs);

  const causalChains = causalRows.map((r) => ({
    triggerDevice: r.trigger_device,
    targetDevice: r.device_name,
    eventType: r.event_type,
    actorGuess: r.actor_guess,
    count: r.cnt,
    lastAt: new Date(r.lastTs).toISOString(),
  }));

  // 7. Traffic Breakdown & Topics
  const prefixTotals = db
    .prepare(
      `SELECT root_prefix, COUNT(*) AS cnt, SUM(payload_bytes) AS bytes
       FROM raw_messages WHERE ts >= ? AND retain = 0 GROUP BY root_prefix ORDER BY cnt DESC`
    )
    .all(sinceTs);

  const chattyTopics = db
    .prepare(
      `SELECT topic, root_prefix, device_name, room_id, traffic_class,
              total_count, retained_count, total_bytes, interval_ema_sec, last_seen_ts
       FROM topic_registry
       ORDER BY total_count DESC
       LIMIT 20`
    )
    .all()
    .map((t) => {
      const ema = typeof t.interval_ema_sec === "number" && t.interval_ema_sec > 0 ? t.interval_ema_sec : null;
      const avgBytes = t.total_count > 0 ? t.total_bytes / t.total_count : 0;
      const estKbPerDay = ema ? Number((((86400 / ema) * avgBytes) / 1024).toFixed(1)) : null;
      return {
        topic: t.topic,
        rootPrefix: t.root_prefix,
        deviceName: t.device_name,
        roomId: t.room_id,
        trafficClass: t.traffic_class,
        totalCount: t.total_count,
        retainedCount: t.retained_count,
        totalBytes: t.total_bytes,
        intervalEmaSec: ema,
        estKbPerDay,
        lastSeenAt: new Date(t.last_seen_ts).toISOString(),
      };
    });

  // 8. Right Now Snapshot from device_catalog + recent 30m events
  const allCatalogDevs = dbWrapper.listDevices();
  const activeLightsOn = [];
  const activeSwitchesOn = [];
  const unlockedDoors = [];
  const activeAppliances = [];
  const lowBatteryDevices = [];

  for (const d of allCatalogDevs) {
    const st = d.lastState || {};
    const stateUpper = typeof st.state === "string" ? st.state.toUpperCase() : "";
    if (d.category === "light" && stateUpper === "ON") {
      activeLightsOn.push({
        deviceName: d.deviceName,
        roomId: d.roomId,
        roomName: getRoomMeta(d.roomId).roomName,
        brightness: st.brightness ?? null,
      });
    } else if (d.category === "switch" && stateUpper === "ON") {
      activeSwitchesOn.push({
        deviceName: d.deviceName,
        roomId: d.roomId,
        roomName: getRoomMeta(d.roomId).roomName,
        powerW: typeof st.power === "number" ? st.power : null,
      });
    }
    if (d.category === "lock" && typeof st.lock_state === "string" && st.lock_state.toLowerCase().includes("unlock")) {
      unlockedDoors.push({
        deviceName: d.deviceName,
        roomId: d.roomId,
        lockState: st.lock_state,
      });
    }
    const sig = houseContext.getApplianceSignature(d.deviceName);
    if (sig && !sig.systemOnly && typeof st.power === "number" && st.power >= sig.activeW) {
      activeAppliances.push({
        deviceName: d.deviceName,
        label: sig.label,
        roomId: d.roomId,
        powerW: st.power,
      });
    }
    if (typeof st.battery === "number" && st.battery <= 15) {
      lowBatteryDevices.push({
        deviceName: d.deviceName,
        roomId: d.roomId,
        roomName: getRoomMeta(d.roomId).roomName,
        batteryPct: st.battery,
      });
    }
  }

  const thirtyMinAgo = nowMs - 30 * 60 * 1000;
  const recent30mRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM semantic_events WHERE ts >= ? AND actor_guess LIKE 'human_%'")
    .get(thirtyMinAgo);
  const humanEventsLast30Min = (recent30mRow && recent30mRow.cnt) || 0;

  const sameHourRows = db
    .prepare(
      `SELECT day, SUM(human_event_count) AS hum
       FROM hourly_rollups WHERE hour = ? AND is_weekend = ? AND day >= ?
       GROUP BY day`
    )
    .all(nowParts.hour, nowParts.isWeekend, sinceDay);
  const historicalExpectedForHour = sameHourRows.length
    ? Number((sameHourRows.reduce((a, b) => a + (b.hum || 0), 0) / sameHourRows.length).toFixed(1))
    : 0;

  let rightNowStatus = "quiet";
  if (humanEventsLast30Min >= Math.max(5, historicalExpectedForHour * 1.5)) rightNowStatus = "busy";
  else if (humanEventsLast30Min > 0) rightNowStatus = "typical";
  else if (nowParts.hour >= 0 && nowParts.hour <= 5 && activeLightsOn.length > 0) rightNowStatus = "unusual_activity";

  // 9. Automation Opportunities & Diagnostics
  const automationOpportunities = [];

  for (const seq of deviceSequences.slice(0, 8)) {
    if (seq.count >= 3 && seq.fromDevice !== seq.toDevice && seq.avgGapSec <= 60) {
      automationOpportunities.push({
        kind: "manual_co_toggle",
        priority: seq.count >= 6 ? "high" : "medium",
        title: `Frequent sequence: ${seq.fromDevice} -> ${seq.toDevice}`,
        detail: `${seq.fromDevice} (${seq.fromEvent}) is followed by ${seq.toDevice} (${seq.toEvent}) ${seq.count}x within ~${seq.avgGapSec}s (${seq.timeBucket}). Consider linking them into a scene or Node-RED flow.`,
      });
    }
  }

  // Rooms with motion sensors + high manual light switches
  const motionRooms = new Set(
    allCatalogDevs
      .filter((d) => d.capabilities && d.capabilities.hasOccupancy)
      .map((d) => d.roomId)
  );
  for (const rm of rooms) {
    if (motionRooms.has(rm.roomId) && rm.humanEvents >= 10) {
      automationOpportunities.push({
        kind: "motion_automation_candidate",
        priority: "medium",
        title: `${rm.roomName} has high manual activity despite occupancy sensor`,
        detail: `${rm.humanEvents} human events recorded in ${rm.roomName}, which already has a Zigbee occupancy/mmWave sensor. Auto-off or arrival lighting could reduce manual toggles.`,
      });
    }
  }

  for (const top of chattyTopics.slice(0, 5)) {
    const share = dbStats.totalSeenMessages > 0 ? (top.totalCount / dbStats.totalSeenMessages) * 100 : 0;
    if (share >= 15 && top.topic !== "zigbee2mqtt/bridge/logging") {
      automationOpportunities.push({
        kind: "noisy_topic",
        priority: "low",
        title: `Chatty MQTT topic: ${top.topic} (${share.toFixed(1)}% of traffic)`,
        detail: `Avg publish interval ~${top.intervalEmaSec ?? "?"}s (${top.totalCount} msgs). Check Zigbee2MQTT reporting throttle/debounce if unintended.`,
      });
    }
  }

  // Silent devices (>24h since update while cataloged)
  const dayAgo = nowMs - 86400 * 1000;
  const silentDevices = allCatalogDevs
    .filter((d) => d.category !== "coordinator" && d.updatedTs && d.lastState && d.lastState._ts && d.lastState._ts < dayAgo)
    .slice(0, 10)
    .map((d) => ({
      deviceName: d.deviceName,
      roomId: d.roomId,
      roomName: getRoomMeta(d.roomId).roomName,
      lastSeenAt: new Date(d.lastState._ts).toISOString(),
    }));

  if (lowBatteryDevices.length) {
    automationOpportunities.push({
      kind: "low_battery",
      priority: "high",
      title: `${lowBatteryDevices.length} Zigbee device(s) at <=15% battery`,
      detail: lowBatteryDevices.map((d) => `${d.deviceName} (${d.batteryPct}%)`).join(", "),
    });
  }

  // 10. Recent Human Timeline
  const recentHumanTimeline = dbWrapper
    .querySemanticEvents({ limit: 25 })
    .items.map((ev) => ({
      id: ev.id,
      ts: ev.ts,
      at: new Date(ev.ts).toISOString(),
      localTime: `${ev.day} ${String(ev.hour).padStart(2, "0")}:00`,
      roomId: ev.room_id,
      roomName: getRoomMeta(ev.room_id).roomName,
      deviceName: ev.device_name,
      eventType: ev.event_type,
      actorGuess: ev.actor_guess,
      triggerDevice: ev.trigger_device,
      summary: ev.summary,
    }));

  const latestAiSynthesis = dbWrapper.getLatestAiSynthesis();

  return {
    meta: {
      generatedAt: new Date(nowMs).toISOString(),
      windowDays,
      timeZone,
      firstMessageAt: firstTs ? new Date(firstTs).toISOString() : null,
      lastMessageAt: lastTs ? new Date(lastTs).toISOString() : null,
      observedHours,
      observedDays,
      confidenceLevel: computeConfidenceLevel(observedHours),
      totalMessages: dbStats.totalSeenMessages,
      liveMessages,
      retainedMessages: dbStats.retainedSeenMessages,
      totalBytes: bytesTotal,
      avgMsgsPerMin: Number((liveMessages / winSpanMin).toFixed(2)),
      uniqueTopics: dbStats.uniqueTopics,
      activeDevices: devMap.size,
      catalogDevices: dbStats.catalogDeviceCount,
      humanEventsTotal,
      stateChangesTotal,
      commandsTotal,
      noiseRatioPct,
      dbSizeMB: dbStats.dbSizeMB,
      tapConnected: liveTapSnapshot ? Boolean(liveTapSnapshot.connected) : null,
      brokerHost: liveTapSnapshot ? liveTapSnapshot.activeHost : null,
    },
    rightNow: {
      localDay: nowParts.day,
      localHour: nowParts.hour,
      weekday: DOW_LABELS[nowParts.dow],
      isWeekend: Boolean(nowParts.isWeekend),
      timeBucket: nowParts.timeBucket,
      status: rightNowStatus,
      humanEventsLast30Min,
      historicalExpectedForHour,
      activeLightsOn,
      activeSwitchesOn,
      unlockedDoors,
      activeAppliances,
    },
    dailyRhythm: {
      hourlyAll: cleanAll,
      hourlyWeekday: cleanWeekday,
      hourlyWeekend: cleanWeekend,
      dayOfWeek,
      inferredSchedule: {
        weekdayWakeHour: weekdaySched.wakeHour,
        weekendWakeHour: weekendSched.wakeHour,
        peakMorningHour:
          cleanAll
            .filter((h) => h.hour >= 5 && h.hour <= 11)
            .sort((a, b) => b.humanEvents + b.stateChanges - (a.humanEvents + a.stateChanges))[0]?.hour ?? null,
        peakEveningHour:
          cleanAll
            .filter((h) => h.hour >= 16 && h.hour <= 23)
            .sort((a, b) => b.humanEvents + b.stateChanges - (a.humanEvents + a.stateChanges))[0]?.hour ?? null,
        weekdaySleepHour: weekdaySched.sleepHour,
        weekendSleepHour: weekendSched.sleepHour,
        overallPeakHour: allSched.peakHour,
        confidence: computeConfidenceLevel(observedHours),
      },
    },
    rooms,
    devices: {
      topInteractive,
      remoteButtons,
      applianceSessions,
      lowBatteryDevices,
      silentDevices,
    },
    actorBreakdown,
    routines: {
      roomTransitions,
      deviceSequences,
      causalChains,
    },
    automationOpportunities,
    trafficBreakdown: {
      byClass: classTotals.map((c) => ({
        trafficClass: c.traffic_class,
        count: c.cnt,
        bytes: c.bytes,
        pct: liveMessages > 0 ? Number(((c.cnt / liveMessages) * 100).toFixed(1)) : 0,
      })),
      byPrefix: prefixTotals.map((p) => ({
        rootPrefix: p.root_prefix,
        count: p.cnt,
        bytes: p.bytes,
        pct: liveMessages > 0 ? Number(((p.cnt / liveMessages) * 100).toFixed(1)) : 0,
      })),
      chattiestTopics: chattyTopics,
    },
    recentHumanTimeline,
    latestAiSynthesis,
  };
}

function renderAiContextMarkdown(profile, { budget = "standard" } = {}) {
  const b = ["compact", "standard", "deep"].includes(budget) ? budget : "standard";
  const m = profile.meta || {};
  const rn = profile.rightNow || {};
  const sched = (profile.dailyRhythm && profile.dailyRhythm.inferredSchedule) || {};
  const actors = profile.actorBreakdown || {};

  const roomLim = b === "compact" ? 5 : b === "standard" ? 10 : 20;
  const devLim = b === "compact" ? 6 : b === "standard" ? 12 : 25;
  const seqLim = b === "compact" ? 3 : b === "standard" ? 8 : 15;

  const lines = [];
  lines.push(`# Household & System Usage Profile (AI Context — ${b})`);
  lines.push("");
  lines.push(
    `- **Generated:** ${m.generatedAt} | **Window:** ${m.windowDays}d (${m.timeZone}) | **Maturity:** \`${m.confidenceLevel}\` (${m.observedHours}h / ${m.observedDays}d observed)`
  );
  lines.push(
    `- **MQTT Corpus:** ${m.totalMessages} msgs seen (${m.liveMessages} live in window, ${m.avgMsgsPerMin} msg/min, ${m.uniqueTopics} topics) | **Human events:** ${m.humanEventsTotal} | **State changes:** ${m.stateChangesTotal} | **Commands:** ${m.commandsTotal}`
  );
  lines.push("");

  lines.push(`## 1. Right Now in the House (${rn.weekday} ${rn.localDay} ${String(rn.localHour ?? 0).padStart(2, "0")}:00, ${rn.timeBucket})`);
  lines.push(
    `- **Activity Status:** \`${rn.status}\` (${rn.humanEventsLast30Min} human events in last 30m vs ${rn.historicalExpectedForHour} avg for ${rn.weekday} ${String(rn.localHour ?? 0).padStart(2, "0")}:00)`
  );
  const lightsStr =
    rn.activeLightsOn && rn.activeLightsOn.length
      ? rn.activeLightsOn.slice(0, 10).map((l) => `${l.deviceName} (${l.roomName})`).join(", ")
      : "None reported ON";
  lines.push(`- **Lights Currently ON:** ${lightsStr}`);
  if (rn.unlockedDoors && rn.unlockedDoors.length) {
    lines.push(`- **Unlocked Doors:** ${rn.unlockedDoors.map((d) => d.deviceName).join(", ")}`);
  }
  if (rn.activeAppliances && rn.activeAppliances.length) {
    lines.push(`- **Active Appliances:** ${rn.activeAppliances.map((a) => `${a.label} (${a.powerW}W)`).join(", ")}`);
  }
  lines.push("");

  lines.push("## 2. Inferred Human Schedule & Daily Rhythm");
  lines.push(
    `- **Weekday:** Wake ~${formatHourRange(sched.weekdayWakeHour)} | Sleep ~${formatHourRange(sched.weekdaySleepHour)}`
  );
  lines.push(
    `- **Weekend:** Wake ~${formatHourRange(sched.weekendWakeHour)} | Sleep ~${formatHourRange(sched.weekendSleepHour)}`
  );
  lines.push(
    `- **Peak Activity:** Morning ${formatHourRange(sched.peakMorningHour)} | Evening ${formatHourRange(sched.peakEveningHour)} | Overall ${formatHourRange(sched.overallPeakHour)}`
  );
  if (b !== "compact" && profile.dailyRhythm && profile.dailyRhythm.dayOfWeek) {
    const dowLine = profile.dailyRhythm.dayOfWeek
      .filter((d) => d.humanEvents + d.stateChanges > 0)
      .map((d) => `${d.label}: ${d.humanEvents}h/${d.stateChanges}s`)
      .join(" | ");
    if (dowLine) lines.push(`- **By Day (human/state):** ${dowLine}`);
  }
  lines.push("");

  lines.push("## 3. Control Attribution (How Humans vs Automations Operate the Home)");
  lines.push(
    `- **Split:** ${actors.humanInitiatedPct ?? 0}% human-initiated (${actors.humanInitiatedCount ?? 0}) vs ${actors.automationPct ?? 0}% explicit automation (${actors.automationCount ?? 0}) across ${actors.totalEvents ?? 0} semantic events.`
  );
  if (actors.byActor && actors.byActor.length) {
    lines.push(
      `- **Breakdown:** ${actors.byActor.slice(0, 6).map((a) => `\`${a.actor}\` ${a.count} (${a.pct}%)`).join(", ")}`
    );
  }
  lines.push("");

  lines.push(`## 4. Most Active Rooms (Top ${roomLim})`);
  const activeRooms = (profile.rooms || []).slice(0, roomLim);
  if (!activeRooms.length) {
    lines.push("- No room activity captured in this window yet.");
  } else {
    for (const r of activeRooms) {
      const peaks = r.peakHours && r.peakHours.length ? r.peakHours.map(formatHourRange).join(",") : "-";
      const topDevs = r.topDevices && r.topDevices.length ? r.topDevices.map((d) => d.deviceName).slice(0, 3).join(", ") : "-";
      lines.push(
        `- **${r.roomName}** (${r.floorName}): ${r.humanEvents} human, ${r.stateChanges} state, ${r.commands} cmd | peak ${peaks} | ${r.weekdaySharePct}% wkday / ${r.weekendSharePct}% wkend | top: ${topDevs}`
      );
    }
  }
  lines.push("");

  lines.push(`## 5. Key Interactive Devices & Appliances (Top ${devLim})`);
  const devs = (profile.devices && profile.devices.topInteractive) || [];
  if (!devs.length) {
    lines.push("- No interactive device events captured in this window yet.");
  } else {
    for (const d of devs.slice(0, devLim)) {
      lines.push(
        `- **${d.deviceName}** (${d.roomName}, ${d.category}): ${d.humanEvents} human, ${d.stateChanges} state (${d.onCount} ON / ${d.offCount} OFF), ${d.humanInitiatedPct}% human-driven`
      );
    }
  }
  const remotes = (profile.devices && profile.devices.remoteButtons) || [];
  if (remotes.length) {
    lines.push("- **Physical Remote / Button Usage:**");
    for (const rm of remotes.slice(0, b === "compact" ? 3 : 10)) {
      const acts = Object.entries(rm.actions || {})
        .map(([k, v]) => `${k}:${v}`)
        .join(", ");
      lines.push(`  - ${rm.deviceName} (${rm.roomName}): ${rm.totalPresses} presses [${acts}]`);
    }
  }
  const apps = (profile.devices && profile.devices.applianceSessions) || [];
  if (apps.length) {
    lines.push("- **Appliance Power Sessions:**");
    for (const ap of apps.slice(0, b === "compact" ? 4 : 12)) {
      lines.push(
        `  - ${ap.label} (${ap.roomName}): ${ap.sessionCount} session(s), avg ${ap.avgDurationMin}m, peak ${ap.peakW}W, typical ${ap.typicalHours.map(formatHourRange).join(",") || "-"}`
      );
    }
  }
  lines.push("");

  lines.push("## 6. Behavioral Routines, Transitions & Causal Chains");
  const rTrans = (profile.routines && profile.routines.roomTransitions) || [];
  if (rTrans.length) {
    lines.push("- **Room-to-Room Flows:**");
    for (const t of rTrans.slice(0, seqLim)) {
      lines.push(`  - ${t.fromRoomName} -> ${t.toRoomName}: ${t.count}x (avg ${t.avgGapSec}s, ${t.dominantTimeBucket})`);
    }
  }
  const chains = (profile.routines && profile.routines.causalChains) || [];
  if (chains.length) {
    lines.push("- **Trigger -> Target Causal Links:**");
    for (const c of chains.slice(0, seqLim)) {
      lines.push(`  - ${c.triggerDevice} -> ${c.targetDevice} (${c.eventType}, ${c.actorGuess}, ${c.count}x)`);
    }
  }
  if (b === "deep") {
    const seqs = (profile.routines && profile.routines.deviceSequences) || [];
    if (seqs.length) {
      lines.push("- **Device-to-Device Sequences:**");
      for (const s of seqs.slice(0, 15)) {
        lines.push(`  - ${s.fromDevice}(${s.fromEvent}) -> ${s.toDevice}(${s.toEvent}) [${s.count}x, ~${s.avgGapSec}s, ${s.timeBucket}]`);
      }
    }
  }
  if (!rTrans.length && !chains.length) {
    lines.push("- Still collecting multi-step sequences across rooms and triggers.");
  }
  lines.push("");

  const opps = profile.automationOpportunities || [];
  if (opps.length) {
    lines.push("## 7. Automation Opportunities & Diagnostics");
    for (const o of opps.slice(0, b === "compact" ? 4 : 12)) {
      lines.push(`- [${o.priority.toUpperCase()}] **${o.title}**: ${o.detail}`);
    }
    lines.push("");
  }

  if (b !== "compact" && profile.latestAiSynthesis && profile.latestAiSynthesis.summaryMd) {
    lines.push(`## 8. Latest AGY Behavioral Synthesis (${profile.latestAiSynthesis.createdAt})`);
    lines.push(profile.latestAiSynthesis.summaryMd.trim());
    lines.push("");
  }

  if (b === "deep") {
    const tl = profile.recentHumanTimeline || [];
    if (tl.length) {
      lines.push("## 9. Recent Semantic Event Timeline");
      for (const ev of tl.slice(0, 20)) {
        lines.push(`- [${ev.at}] (${ev.actorGuess}) ${ev.summary}`);
      }
      lines.push("");
    }
  }

  return lines.join("\n").trim() + "\n";
}

module.exports = {
  buildUsageProfile,
  renderAiContextMarkdown,
};

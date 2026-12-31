"use strict";

const assert = require("assert");
const EventEmitter = require("events");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
process.env.POCKET_CLOUD_SITE_CONFIG = "none";

const {
  encodeRemainingLength,
  encodeMqttString,
  buildPubackPacket,
  parsePacketsFromBuffer,
  createMqttTap,
} = require("../lib/mqtt-tap");
const houseContext = require("../lib/house-context");
const { createClassifier } = require("../lib/classifier");
const { createProfilerDb } = require("../lib/db");
const { buildUsageProfile, renderAiContextMarkdown } = require("../lib/profiler");
const { createZigbeeMonitor, BUCKET_MS, MAX_BUCKETS } = require("../lib/zigbee-monitor");
const { createMqttProfilerApp } = require("../server");

function runSyntaxChecks() {
  const appRoot = path.resolve(__dirname, "..");
  const files = [
    path.join(appRoot, "server.js"),
    path.join(appRoot, "lib/config.js"),
    path.join(appRoot, "lib/house-context.js"),
    path.join(appRoot, "lib/mqtt-tap.js"),
    path.join(appRoot, "lib/classifier.js"),
    path.join(appRoot, "lib/db.js"),
    path.join(appRoot, "lib/profiler.js"),
    path.join(appRoot, "lib/cluster-sync.js"),
    path.join(appRoot, "lib/agy-synthesizer.js"),
    path.join(appRoot, "lib/zigbee-monitor.js"),
    path.join(appRoot, "public/app.js"),
  ];
  for (const f of files) {
    execFileSync(process.execPath, ["--check", f], { stdio: "pipe" });
  }
  console.log(`[PASS] Syntax check passed for ${files.length} JS files`);
}

function runMqttPacketTests() {
  const bigPayload = JSON.stringify(
    Array.from({ length: 1200 }, (_, i) => ({
      friendly_name: `dev_${i}`,
      ieee_address: `0x00${i}`,
      type: "Router",
    }))
  );
  assert(bigPayload.length > 80000, "Payload should exceed 80KB");

  const topic = "zigbee2mqtt/bridge/devices";
  const tb = encodeMqttString(topic);
  const mb = Buffer.from(bigPayload, "utf8");
  const pid = Buffer.from([0x00, 0x2a]);
  const pl = Buffer.concat([tb, pid, mb]);
  const rem = encodeRemainingLength(pl.length);
  // QoS 1 + RETAIN (0x33)
  const fullPkt = Buffer.concat([Buffer.from([0x33]), rem, pl]);

  const c1 = fullPkt.subarray(0, 1200);
  const c2 = fullPkt.subarray(1200, 45000);
  const c3 = fullPkt.subarray(45000);

  let buf = Buffer.alloc(0);
  buf = Buffer.concat([buf, c1]);
  let res = parsePacketsFromBuffer(buf);
  assert.strictEqual(res.packets.length, 0);
  buf = Buffer.concat([res.remainder, c2]);
  res = parsePacketsFromBuffer(buf);
  assert.strictEqual(res.packets.length, 0);
  buf = Buffer.concat([res.remainder, c3]);
  res = parsePacketsFromBuffer(buf);
  assert.strictEqual(res.packets.length, 1);
  assert.strictEqual(res.packets[0].topic, topic);
  assert.strictEqual(res.packets[0].qos, 1);
  assert.strictEqual(res.packets[0].retain, true);
  assert.strictEqual(res.packets[0].packetId, 42);
  assert.strictEqual(res.packets[0].payloadBytes, mb.length);
  assert.strictEqual(res.packets[0].message, bigPayload);
  assert.strictEqual(res.remainder.length, 0);

  const puback = buildPubackPacket(42);
  assert.deepStrictEqual(Array.from(puback), [0x40, 0x02, 0x00, 0x2a]);

  const tap = createMqttTap({ primaryHost: "127.0.0.1" });
  assert.strictEqual(tap.publish, undefined, "Tap must be read-only with no publish method");
  assert.strictEqual(tap.getSnapshot().readOnly, true);

  console.log("[PASS] MQTT framing, retain flag, QoS 1 PUBACK & read-only tap tests passed");
}

function runClassifierAndTimezoneTests() {
  // 2026-11-21T15:30:00Z is Saturday Nov 21, 10:30 AM EST (America/New_York)
  const satMorningUtc = Date.parse("2026-11-21T15:30:00.000Z");
  const tzParts = houseContext.getLocalTimeParts(satMorningUtc, "America/New_York");
  assert.strictEqual(tzParts.day, "2026-11-21");
  assert.strictEqual(tzParts.hour, 10);
  assert.strictEqual(tzParts.minute, 30);
  assert.strictEqual(tzParts.dow, 6);
  assert.strictEqual(tzParts.isWeekend, 1);
  assert.strictEqual(tzParts.timeBucket, "morning");

  const classifier = createClassifier({ timeZone: "America/New_York" });

  // 1. Retained state snapshot must NOT emit semantic events or human counts
  const retRes = classifier.classifyPacket({
    ts: satMorningUtc,
    topic: "zigbee2mqtt/Bedroom lamp 1",
    payload: JSON.stringify({ state: "OFF", brightness: 120 }),
    retain: true,
    qos: 0,
  });
  assert.strictEqual(retRes.rawRecord.retain, 1);
  assert.strictEqual(retRes.semanticEvents.length, 0);
  assert.strictEqual(retRes.transitions.length, 0);
  assert.strictEqual(retRes.rollupDelta.humanEventCount, 0);

  // Also seed kitchen light retained state
  classifier.classifyPacket({
    ts: satMorningUtc,
    topic: "zigbee2mqtt/Kitchen sink light",
    payload: JSON.stringify({ state: "OFF", brightness: 200 }),
    retain: true,
    qos: 0,
  });

  // 2. Bridge logging must be bridge_log with 0 semantic events
  const logRes = classifier.classifyPacket({
    ts: satMorningUtc + 500,
    topic: "zigbee2mqtt/bridge/logging",
    payload: JSON.stringify({ level: "info", message: "z2m:mqtt: publish" }),
    retain: false,
    qos: 0,
  });
  assert.strictEqual(logRes.rawRecord.trafficClass, "bridge_log");
  assert.strictEqual(logRes.semanticEvents.length, 0);

  // 3. Button press -> /set -> light ON causal link
  const btnTs = satMorningUtc + 10000;
  const btnRes = classifier.classifyPacket({
    ts: btnTs,
    topic: "zigbee2mqtt/bedroom button 1",
    payload: JSON.stringify({ action: "single", battery: 95 }),
    retain: false,
  });
  assert.strictEqual(btnRes.rawRecord.trafficClass, "human_action");
  assert.strictEqual(btnRes.semanticEvents[0].eventType, "button_press");
  assert.strictEqual(btnRes.semanticEvents[0].actorGuess, "human_physical_button");

  const setRes = classifier.classifyPacket({
    ts: btnTs + 250,
    topic: "zigbee2mqtt/Bedroom lamp 1/set",
    payload: JSON.stringify({ state: "ON" }),
    retain: false,
  });
  assert.strictEqual(setRes.rawRecord.trafficClass, "command");
  assert.strictEqual(setRes.semanticEvents[0].actorGuess, "human_physical_button");
  assert.strictEqual(setRes.semanticEvents[0].triggerDevice, "bedroom button 1");

  const lightOnRes = classifier.classifyPacket({
    ts: btnTs + 450,
    topic: "zigbee2mqtt/Bedroom lamp 1",
    payload: JSON.stringify({ state: "ON", brightness: 254 }),
    retain: false,
  });
  assert.strictEqual(lightOnRes.rawRecord.trafficClass, "state_change");
  assert.strictEqual(lightOnRes.semanticEvents[0].eventType, "light_on");
  assert.strictEqual(lightOnRes.semanticEvents[0].actorGuess, "human_physical_button");
  assert.strictEqual(lightOnRes.semanticEvents[0].triggerDevice, "bedroom button 1");
  assert.strictEqual(lightOnRes.rollupDelta.onDelta, 1);

  // 4. Room-to-room transition (bedroom -> kitchen 45s later)
  const kitOnRes = classifier.classifyPacket({
    ts: btnTs + 45000,
    topic: "zigbee2mqtt/Kitchen sink light",
    payload: JSON.stringify({ state: "ON", brightness: 254 }),
    retain: false,
  });
  assert.strictEqual(kitOnRes.transitions.length, 1);
  assert.strictEqual(kitOnRes.transitions[0].fromRoom, "bedroom");
  assert.strictEqual(kitOnRes.transitions[0].toRoom, "kitchen");

  // 5. Circadian multi-light color_temp /set without state toggle
  const circTs = btnTs + 120000;
  classifier.classifyPacket({
    ts: circTs,
    topic: "zigbee2mqtt/Dining light 1/set",
    payload: JSON.stringify({ color_temp: 320, brightness: 180 }),
    retain: false,
  });
  const circ2 = classifier.classifyPacket({
    ts: circTs + 300,
    topic: "zigbee2mqtt/Living light 1/set",
    payload: JSON.stringify({ color_temp: 320, brightness: 180 }),
    retain: false,
  });
  assert.strictEqual(circ2.semanticEvents[0].actorGuess, "automation_circadian");

  // 6. Appliance power thresholds: garage motor & coffee maker
  const appTs = btnTs + 200000;
  const gStart = classifier.classifyPacket({
    ts: appTs,
    topic: "zigbee2mqtt/garage-door-plug",
    payload: JSON.stringify({ state: "ON", power: 380 }),
    retain: false,
  });
  assert.strictEqual(gStart.semanticEvents[0].eventType, "appliance_start");
  const gStop = classifier.classifyPacket({
    ts: appTs + 14000,
    topic: "zigbee2mqtt/garage-door-plug",
    payload: JSON.stringify({ state: "ON", power: 4 }),
    retain: false,
  });
  assert.strictEqual(gStop.semanticEvents[0].eventType, "appliance_stop");
  assert(gStop.applianceSessionCompleted);
  assert.strictEqual(gStop.applianceSessionCompleted.role, "garage_door");
  assert.strictEqual(gStop.applianceSessionCompleted.peakW, 380);

  const cStart = classifier.classifyPacket({
    ts: appTs + 30000,
    topic: "zigbee2mqtt/workstation-power",
    payload: JSON.stringify({ state: "ON", power: 120 }),
    retain: false,
  });
  assert.strictEqual(cStart.semanticEvents[0].eventType, "appliance_start");
  const cStop = classifier.classifyPacket({
    ts: appTs + 330000,
    topic: "zigbee2mqtt/workstation-power",
    payload: JSON.stringify({ state: "ON", power: 10 }),
    retain: false,
  });
  assert(cStop.applianceSessionCompleted);
  assert.strictEqual(cStop.applianceSessionCompleted.role, "workstation");
  assert.strictEqual(cStop.applianceSessionCompleted.durationSec, 300);

  // 7. Normalized pocketcloud/v1 media event & retained media_state
  const mediaRet = classifier.classifyPacket({
    ts: appTs + 340000,
    topic: "pocketcloud/v1/media/sessions/sess_1",
    payload: JSON.stringify({ sessionId: "sess_1", state: "playing", positionSec: 120 }),
    retain: true,
  });
  assert.strictEqual(mediaRet.rawRecord.trafficClass, "media_state");
  assert.strictEqual(mediaRet.semanticEvents.length, 0);

  const mediaEv = classifier.classifyPacket({
    ts: appTs + 345000,
    topic: "pocketcloud/v1/events/media/disc-caster/playback_started",
    payload: JSON.stringify({
      v: 1,
      app: "disc-caster",
      domain: "media",
      type: "playback_started",
      actor: "user",
      roomId: "sitting_room",
      targetId: "media-box-1",
      summary: "Started 'The Land Before Time' on Samsung 32\" TV",
      data: { positionSec: 0 },
    }),
    retain: false,
  });
  assert.strictEqual(mediaEv.rawRecord.trafficClass, "human_action");
  assert.strictEqual(mediaEv.semanticEvents.length, 1);
  assert.strictEqual(mediaEv.semanticEvents[0].actorGuess, "human_media_control");
  assert.strictEqual(mediaEv.semanticEvents[0].roomId, "sitting_room");
  assert.strictEqual(mediaEv.semanticEvents[0].eventType, "media_playback_started");

  console.log("[PASS] Classifier causal linking, circadian, appliance sessions, transitions & TZ tests passed");
}

function runDbAndProfilerTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mqtt-prof-db-"));
  try {
    const db = createProfilerDb({ dataDir: tmpDir, flushIntervalMs: 5000, maxBatchSize: 500 });
    const classifier = createClassifier({ timeZone: "America/New_York" });
    const nowMs = Date.now();
    // Anchor baseTs at :10 past the hour so the 12-minute sequence never straddles a time-bucket boundary
    const baseDate = new Date(nowMs - 3 * 3600 * 1000);
    baseDate.setUTCMinutes(10, 0, 0);
    const baseTs = baseDate.getTime();

    db.upsertDeviceCatalog([
      {
        friendlyName: "Bedroom lamp 1",
        ieee: "0x1111",
        type: "Router",
        manufacturer: "GenericZigbee",
        capabilities: { hasLight: true, hasBrightness: true },
      },
      {
        friendlyName: "bedroom button 1",
        ieee: "0x2222",
        type: "EndDevice",
        manufacturer: "Samjin",
        capabilities: { hasAction: true, hasBattery: true },
      },
      {
        friendlyName: "Foyer motion",
        ieee: "0x3333",
        type: "EndDevice",
        capabilities: { hasOccupancy: true, hasBattery: true },
      },
      {
        friendlyName: "Foyer light",
        ieee: "0x4444",
        type: "Router",
        capabilities: { hasLight: true },
      },
    ]);

    // Retained state duplicate test
    const retPkt = {
      ts: baseTs,
      topic: "zigbee2mqtt/Bedroom lamp 1",
      payload: JSON.stringify({ state: "OFF", battery: 100 }),
      retain: true,
    };
    db.enqueueClassified(classifier.classifyPacket(retPkt));
    db.enqueueClassified(classifier.classifyPacket({ ...retPkt, ts: baseTs + 1000 }));
    db.flushNow();

    let stats = db.getDbStats();
    assert.strictEqual(stats.rawMessageCount, 1, "Duplicate retained burst should deduplicate in raw_messages");
    assert.strictEqual(stats.retainedSeenMessages, 2, "Topic registry should count both retained deliveries");

    // Seed Foyer light & low battery sensor
    db.enqueueClassified(
      classifier.classifyPacket({
        ts: baseTs + 2000,
        topic: "zigbee2mqtt/Foyer light",
        payload: JSON.stringify({ state: "OFF" }),
        retain: true,
      })
    );
    db.enqueueClassified(
      classifier.classifyPacket({
        ts: baseTs + 3000,
        topic: "zigbee2mqtt/Foyer motion",
        payload: JSON.stringify({ occupancy: false, battery: 12 }),
        retain: false,
      })
    );

    // Repeat manual bedroom -> foyer sequence 6 times (3 ON pairs, 3 OFF pairs) so automation opportunity triggers
    for (let i = 0; i < 6; i += 1) {
      const t = baseTs + 60000 + i * 120000;
      db.enqueueClassified(
        classifier.classifyPacket({
          ts: t,
          topic: "zigbee2mqtt/bedroom button 1",
          payload: JSON.stringify({ action: "single" }),
          retain: false,
        })
      );
      db.enqueueClassified(
        classifier.classifyPacket({
          ts: t + 200,
          topic: "zigbee2mqtt/Bedroom lamp 1/set",
          payload: JSON.stringify({ state: i % 2 === 0 ? "ON" : "OFF" }),
          retain: false,
        })
      );
      db.enqueueClassified(
        classifier.classifyPacket({
          ts: t + 400,
          topic: "zigbee2mqtt/Bedroom lamp 1",
          payload: JSON.stringify({ state: i % 2 === 0 ? "ON" : "OFF" }),
          retain: false,
        })
      );
      db.enqueueClassified(
        classifier.classifyPacket({
          ts: t + 10000,
          topic: "zigbee2mqtt/Foyer light",
          payload: JSON.stringify({ state: i % 2 === 0 ? "ON" : "OFF" }),
          retain: false,
        })
      );
    }

    // Binary Frigate snapshot must skip raw_messages storage
    const snapCountBefore = db.getDbStats().rawMessageCount;
    const snapItem = classifier.classifyPacket({
      ts: nowMs - 500,
      topic: "frigate/front/person/snapshot",
      payload: "fake-jpeg-binary",
      retain: false,
    });
    assert.strictEqual(snapItem.skipRawStore, true, "Frigate snapshot should set skipRawStore=true");
    db.enqueueClassified(snapItem);

    // Old bridge_log, media_state, and app_event rows for retention prune check
    const veryOldTs = nowMs - 20 * 86400 * 1000;
    db.enqueueClassified(
      classifier.classifyPacket({
        ts: veryOldTs,
        topic: "zigbee2mqtt/bridge/logging",
        payload: JSON.stringify({ level: "info", message: "old log" }),
        retain: false,
      })
    );
    db.enqueueClassified(
      classifier.classifyPacket({
        ts: nowMs - 3 * 86400 * 1000,
        topic: "pocketcloud/v1/media/targets/cast:kitchen-display",
        payload: JSON.stringify({ state: "idle" }),
        retain: false,
      })
    );
    db.enqueueClassified(
      classifier.classifyPacket({
        ts: nowMs - 5 * 86400 * 1000,
        topic: "pocketcloud/v1/nodes/node-1/sensors",
        payload: JSON.stringify({ battery_pct: 99 }),
        retain: false,
      })
    );
    db.flushNow();

    const statsBeforePrune = db.getDbStats();
    assert.strictEqual(
      statsBeforePrune.rawMessageCount,
      snapCountBefore + 3,
      "Snapshot must not be inserted into raw_messages, while 3 non-snapshot rows are"
    );
    assert.strictEqual(statsBeforePrune.oldestTs, veryOldTs, "oldestTs should match oldest raw row");
    assert(statsBeforePrune.newestTs < nowMs - 1000, "skipped snapshot must not advance newestTs");
    assert.strictEqual(statsBeforePrune.newestTs, baseTs + 60000 + 5 * 120000 + 10000, "newestTs should match newest raw row");

    // Peer backfill dedup test
    const exported = db.exportRawMessagesSince(baseTs - 1000, 100);
    assert(exported.length >= 10);
    const dupImp = db.importBackfillMessages(exported.slice(0, 3), classifier);
    assert.strictEqual(dupImp.imported, 0);
    assert.strictEqual(dupImp.skipped, 3);

    const newImp = db.importBackfillMessages(
      [
        {
          ts: nowMs - 1000,
          topic: "zigbee2mqtt/Kitchen sink light",
          payload: JSON.stringify({ state: "ON" }),
          retain: false,
        },
      ],
      classifier
    );
    assert.strictEqual(newImp.imported, 1);

    // Profiler build & markdown budgets
    const profile = buildUsageProfile(db, { days: 7, timeZone: "America/New_York", nowMs });
    assert(profile.rooms.length >= 2);
    assert(profile.devices.topInteractive.length >= 2);
    assert(profile.devices.remoteButtons.length >= 1);
    assert(profile.devices.lowBatteryDevices.some((b) => b.deviceName === "Foyer motion"));
    assert(profile.routines.roomTransitions.some((t) => t.fromRoom === "bedroom" && t.toRoom === "foyer"));
    assert(profile.routines.causalChains.some((c) => c.triggerDevice === "bedroom button 1"));
    assert(profile.automationOpportunities.some((o) => o.kind === "low_battery"));
    assert(profile.automationOpportunities.some((o) => o.kind === "manual_co_toggle"));

    const mdCompact = renderAiContextMarkdown(profile, { budget: "compact" });
    const mdStd = renderAiContextMarkdown(profile, { budget: "standard" });
    const mdDeep = renderAiContextMarkdown(profile, { budget: "deep" });
    assert(mdCompact.includes("# Household & System Usage Profile"));
    assert(mdCompact.length < mdStd.length);
    assert(mdStd.length <= mdDeep.length);

    // Retention prune test (including media_state & app_event)
    const countPrePrune = db.getDbStats().rawMessageCount;
    const pruneOut = db.pruneRetention({
      retentionDays: { bridge_log: 2, media_state: 1, app_event: 3, telemetry: 14 },
      maxDbMB: 1024,
      nowMs,
    });
    assert(pruneOut.deletedRaw >= 3, "Old bridge_log, media_state, and app_event rows should be pruned");
    const statsAfterPrune = db.getDbStats();
    assert.strictEqual(
      statsAfterPrune.rawMessageCount,
      countPrePrune - pruneOut.deletedRaw,
      "getDbStats().rawMessageCount should match count after pruneRetention"
    );
    assert(statsAfterPrune.oldestTs > veryOldTs, "oldestTs should advance after pruning oldest row");
    assert(statsAfterPrune.newestTs >= nowMs - 1000, "newestTs should remain current after pruning");

    db.close();
    console.log("[PASS] SQLite WAL batch, dedup, backfill, prune & AI profiler tests passed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runHttpAndSseTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mqtt-prof-srv-"));
  const oldTok = process.env.CLUSTER_TOKEN;
  process.env.CLUSTER_TOKEN = "test-cluster-secret-123";

  class MockTap extends EventEmitter {
    constructor() {
      super();
      this.connected = true;
      this.messageCount = 0;
    }
    start() {}
    stop() {}
    updateConnection() {
      return true;
    }
    getCatalogEntry() {
      return null;
    }
    getGroupMembers() {
      return null;
    }
    getSnapshot() {
      return {
        connected: this.connected,
        activeHost: "127.0.0.1",
        port: 1883,
        hosts: ["127.0.0.1"],
        subscribeTopics: ["#"],
        connectedAt: new Date().toISOString(),
        lastMessageAt: new Date().toISOString(),
        lastError: null,
        messageCount: this.messageCount,
        reconnectCount: 0,
        catalogDeviceCount: 1,
        catalogGroupCount: 0,
        readOnly: true,
      };
    }
  }

  const mockTap = new MockTap();
  const app = createMqttProfilerApp({
    port: 0,
    basePath: "/mqtt-profiler",
    dataDir: tmpDir,
    configPath: path.join(tmpDir, "config.json"),
    dbPath: path.join(tmpDir, "traffic.db"),
    mqttTap: mockTap,
    skipClusterSync: true,
    skipReplication: true,
    probeHttp: async () => 200,
    flushIntervalMs: 5000,
  });

  try {
    const addr = await app.start();
    const base = `http://127.0.0.1:${addr.port}`;

    // Emit catalog & sample packets
    mockTap.emit("catalog", {
      kind: "devices",
      devices: [
        {
          friendlyName: "Bedroom lamp 1",
          ieee: "0xabc",
          type: "Router",
          capabilities: { hasLight: true },
        },
      ],
    });
    mockTap.messageCount += 1;
    mockTap.emit("message", {
      ts: Date.now() - 2000,
      topic: "zigbee2mqtt/Bedroom lamp 1",
      payload: JSON.stringify({ state: "OFF" }),
      retain: true,
    });
    mockTap.messageCount += 1;
    mockTap.emit("message", {
      ts: Date.now() - 1000,
      topic: "zigbee2mqtt/Bedroom lamp 1",
      payload: JSON.stringify({ state: "ON", brightness: 220 }),
      retain: false,
    });

    // 1. Root redirect
    const rootRes = await fetch(`${base}/`, { redirect: "manual" });
    assert.strictEqual(rootRes.status, 302);
    assert.strictEqual(rootRes.headers.get("location"), "/mqtt-profiler/");

    // 2. Static UI
    const uiRes = await fetch(`${base}/mqtt-profiler/`);
    assert.strictEqual(uiRes.status, 200);
    const uiHtml = await uiRes.text();
    assert(uiHtml.includes("MQTT Profiler"));

    // 3. Health & Overview
    const hRes = await fetch(`${base}/mqtt-profiler/api/health`);
    assert.strictEqual(hRes.status, 200);
    const hJson = await hRes.json();
    assert.strictEqual(hJson.ok, true);
    assert.strictEqual(hJson.mqtt.readOnly, true);
    assert(hJson.totalMessages >= 2);

    const ovRes = await fetch(`${base}/mqtt-profiler/api/overview?days=7`);
    assert.strictEqual(ovRes.status, 200);
    const ovJson = await ovRes.json();
    assert.strictEqual(ovJson.ok, true);
    assert(ovJson.profile.meta.totalMessages >= 2);

    // 4. AI Context Markdown & JSON
    const mdRes = await fetch(`${base}/mqtt-profiler/api/profile/ai-context?days=7&budget=compact&format=markdown`);
    assert.strictEqual(mdRes.status, 200);
    assert(String(mdRes.headers.get("content-type")).includes("text/markdown"));
    const mdText = await mdRes.text();
    assert(mdText.includes("Household & System Usage Profile"));

    const aiJsonRes = await fetch(`${base}/mqtt-profiler/api/profile/ai-context?days=7&budget=standard&format=json`);
    assert.strictEqual(aiJsonRes.status, 200);
    const aiJson = await aiJsonRes.json();
    assert.strictEqual(aiJson.ok, true);
    assert.strictEqual(aiJson.format, "json");
    assert(aiJson.markdown.length > 100);

    // 5. Messages, Events, Topics, Devices, Export
    const msgRes = await fetch(`${base}/mqtt-profiler/api/messages?includeRetained=1`);
    assert.strictEqual(msgRes.status, 200);
    assert((await msgRes.json()).total >= 2);

    const evRes = await fetch(`${base}/mqtt-profiler/api/events`);
    assert.strictEqual(evRes.status, 200);
    assert((await evRes.json()).total >= 1);

    const topRes = await fetch(`${base}/mqtt-profiler/api/topics`);
    assert.strictEqual(topRes.status, 200);
    assert((await topRes.json()).total >= 1);

    const expRes = await fetch(`${base}/mqtt-profiler/api/export/messages?since=0`);
    assert.strictEqual(expRes.status, 200);
    assert((await expRes.json()).count >= 2);

    const zmRes = await fetch(`${base}/mqtt-profiler/api/zigbee/monitor`);
    assert.strictEqual(zmRes.status, 200);
    const zmJson = await zmRes.json();
    assert.strictEqual(zmJson.ok, true);
    assert(zmJson.monitor && zmJson.monitor.scorecard);

    const zmProbeRes = await fetch(`${base}/mqtt-profiler/api/zigbee/monitor/probe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.strictEqual(zmProbeRes.status, 200);
    const zmProbeJson = await zmProbeRes.json();
    assert.strictEqual(zmProbeJson.monitor.infra.http.z2m, 200);
    assert.strictEqual(zmProbeJson.monitor.infra.http.nodered, 200);

    // 6. SSE Live Stream check
    await new Promise((resolve, reject) => {
      const req = http.get(`${base}/mqtt-profiler/api/stream`, (res) => {
        assert.strictEqual(res.statusCode, 200);
        let buf = "";
        let sawHello = false;
        let sawSemantic = false;
        const timer = setTimeout(() => {
          req.destroy();
          reject(new Error(`SSE timeout (hello=${sawHello}, semantic=${sawSemantic})`));
        }, 4000);

        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buf += chunk;
          if (buf.includes("event: hello")) sawHello = true;
          if (buf.includes("event: semantic_event") && buf.includes("button_press")) sawSemantic = true;
          if (sawHello && sawSemantic) {
            clearTimeout(timer);
            req.destroy();
            resolve();
          }
        });

        setTimeout(() => {
          mockTap.messageCount += 1;
          mockTap.emit("message", {
            ts: Date.now(),
            topic: "zigbee2mqtt/bedroom button 1",
            payload: JSON.stringify({ action: "double" }),
            retain: false,
          });
        }, 60);
      });
      req.on("error", (e) => {
        if (e.code !== "ECONNRESET") reject(e);
      });
    });

    // 7. Config & token-gated /api/config/sync
    const cfgPost = await fetch(`${base}/mqtt-profiler/api/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ timeZone: "America/Chicago" }),
    });
    assert.strictEqual(cfgPost.status, 200);
    assert.strictEqual((await cfgPost.json()).config.timeZone, "America/Chicago");

    const syncDeny = await fetch(`${base}/mqtt-profiler/api/config/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ timeZone: "America/New_York" }),
    });
    assert.strictEqual(syncDeny.status, 401);

    const syncOk = await fetch(`${base}/mqtt-profiler/api/config/sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Cluster-Token": "test-cluster-secret-123",
      },
      body: JSON.stringify({ timeZone: "America/New_York" }),
    });
    assert.strictEqual(syncOk.status, 200);
    assert.strictEqual(app.getConfig().timeZone, "America/New_York");

    console.log("[PASS] HTTP endpoints, SSE streaming & token-gated config sync tests passed");
  } finally {
    await app.stop();
    if (oldTok === undefined) delete process.env.CLUSTER_TOKEN;
    else process.env.CLUSTER_TOKEN = oldTok;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function runZigbeeMonitorTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mqtt-prof-zb-"));
  try {
    let fakeNow = Date.parse("2026-12-01T23:40:00.000Z");
    const mon = createZigbeeMonitor({
      dataDir: tmpDir,
      getConfig: () => ({}),
      getTapSnapshot: () => ({ connected: true, activeHost: "192.0.2.26", port: 1883, reconnectCount: 0 }),
      skipHttpProbes: true,
      nowFn: () => fakeNow,
    });

    mon.observePacket({ ts: fakeNow, topic: "zigbee2mqtt/bridge/state", payload: JSON.stringify({ state: "online" }), retain: true });
    mon.observePacket({ ts: fakeNow, topic: "zigbee2mqtt/Remote-5/action", payload: "1_single", retain: false });
    fakeNow += 45;
    mon.observePacket({ ts: fakeNow, topic: "zigbee2mqtt/bedroom lights/set", payload: JSON.stringify({ state: "OFF" }), retain: false });
    fakeNow += 1800;
    mon.observePacket({ ts: fakeNow, topic: "zigbee2mqtt/bedroom lights", payload: JSON.stringify({ state: "OFF" }), retain: false });

    mon.observePacket({
      ts: fakeNow + 100,
      topic: "zigbee2mqtt/bedroom-accent-lamp",
      payload: JSON.stringify({ state: "OFF", linkquality: 43 }),
      retain: false,
    });
    mon.observePacket({
      ts: fakeNow + 200,
      topic: "zigbee2mqtt/bridge/event",
      payload: JSON.stringify({ type: "device_announce", data: { friendly_name: "bedroom-accent-lamp" } }),
      retain: false,
    });
    mon.observePacket({
      ts: fakeNow + 300,
      topic: "zigbee2mqtt/bridge/logging",
      payload: JSON.stringify({
        level: "error",
        message: "z2m: Publish 'set' 'state' to 'Foyer light' failed: 'Error: ZCL command failed (Timeout - 51678 after 10000ms)'",
      }),
      retain: false,
    });
    mon.observePacket({
      ts: fakeNow + 400,
      topic: "zigbee2mqtt/bridge/logging",
      payload: JSON.stringify({
        level: "error",
        message: "z2m: Publish 'set' 'state' to 'bedroom lights' failed: 'MAC_CHANNEL_ACCESS_FAILURE (0xe1)'",
      }),
      retain: false,
    });

    const snap = mon.getSnapshot();
    assert.strictEqual(snap.scorecard.cmdOk, 1);
    assert.strictEqual(snap.scorecard.slowCmdCount, 1);
    assert.strictEqual(snap.scorecard.p50NodeRedMs, 45);
    assert.strictEqual(snap.scorecard.p50RfMs, 1800);
    assert.strictEqual(snap.scorecard.z2mErrors24h, 2);
    assert.strictEqual(snap.scorecard.rejoins24h, 1);
    assert.strictEqual(snap.scorecard.errorTypes24h.ZCL_TIMEOUT, 1);
    assert.strictEqual(snap.scorecard.errorTypes24h.MAC_CHANNEL_ACCESS_FAILURE, 1);
    assert.strictEqual(snap.lowLqiDevices[0].device, "bedroom-accent-lamp");
    assert.strictEqual(snap.lowLqiDevices[0].lastLqi, 43);
    assert.strictEqual(snap.diagnosis.bottleneck, "zigbee_rf");

    // Verify persistence reload before advancing beyond 24h
    mon.stop();
    const reloadedMid = createZigbeeMonitor({
      dataDir: tmpDir,
      getConfig: () => ({}),
      getTapSnapshot: () => ({ connected: true, activeHost: "192.0.2.26", port: 1883, reconnectCount: 0 }),
      skipHttpProbes: true,
      nowFn: () => fakeNow,
    });
    const snapMid = reloadedMid.getSnapshot();
    assert.strictEqual(snapMid.scorecard.z2mErrors24h, 2);
    assert.strictEqual(snapMid.scorecard.rejoins24h, 1);

    // Verify 96-bucket rolling 24h pruning across >24h
    let bucketNow = fakeNow;
    for (let i = 0; i < 110; i += 1) {
      bucketNow += BUCKET_MS;
      reloadedMid.observePacket({ ts: bucketNow, topic: "zigbee2mqtt/cluster-power", payload: JSON.stringify({ power: 10 }), retain: false });
    }
    const snapPruned = reloadedMid.getSnapshot();
    assert.strictEqual(snapPruned.bucketCount, MAX_BUCKETS, `Expected ${MAX_BUCKETS} buckets, got ${snapPruned.bucketCount}`);
    reloadedMid.stop();
    console.log("[PASS] Zigbee 24/7 monitor correlation, auto-diagnosis & 96-bucket persistence passed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  runSyntaxChecks();
  runMqttPacketTests();
  runClassifierAndTimezoneTests();
  runDbAndProfilerTests();
  runZigbeeMonitorTests();
  await runHttpAndSseTests();
  console.log("\nALL MQTT PROFILER VERIFICATION TESTS PASSED!");
}

main().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});

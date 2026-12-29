"use strict";

const crypto = require("crypto");
const houseContext = require("./house-context");

const MAX_STORED_PAYLOAD_CHARS = 32768;

function sha1Hex(str) {
  return crypto.createHash("sha1").update(String(str || ""), "utf8").digest("hex");
}

function safeJsonParse(str) {
  if (typeof str !== "string") return null;
  const trimmed = str.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function sanitizeJsonKeys(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];
  return Object.keys(obj).slice(0, 64);
}

function createClassifier({
  timeZone = "America/New_York",
  getCatalogEntry = null,
  getGroupMembers = null,
  captureBridgeLogs = true,
} = {}) {
  let currentTz = timeZone || "America/New_York";
  let keepBridgeLogs = captureBridgeLogs !== false;

  const lastStateByDevice = new Map();
  const lastClimateTempByDevice = new Map();
  const applianceActiveState = new Map();
  const recentTriggers = []; // { ts, deviceName, roomId, eventType, action, actorGuess }
  const recentSetCommands = []; // { ts, targetName, members, hasStateToggle, hasColorOrBrightOnly, actorGuess, triggerDevice }
  const recentColorBrightSets = []; // { ts, targetName }
  let lastTransitionEvent = null; // { ts, roomId, deviceName, eventType }

  function setTimeZone(tz) {
    if (tz) currentTz = tz;
  }

  function setCaptureBridgeLogs(flag) {
    keepBridgeLogs = Boolean(flag);
  }

  function pruneWindow(arr, cutoffMs) {
    while (arr.length && arr[0].ts < cutoffMs) {
      arr.shift();
    }
  }

  function findMatchingTrigger(nowMs, deviceName, roomId) {
    pruneWindow(recentTriggers, nowMs - 10000);
    // Prefer same device or same room button/motion within 4s
    for (let i = recentTriggers.length - 1; i >= 0; i -= 1) {
      const t = recentTriggers[i];
      if (nowMs - t.ts > 4000) continue;
      if (t.roomId === roomId || t.deviceName === deviceName) return t;
    }
    for (let i = recentTriggers.length - 1; i >= 0; i -= 1) {
      const t = recentTriggers[i];
      if (nowMs - t.ts <= 3000) return t;
    }
    return null;
  }

  function findMatchingSetCommand(nowMs, deviceName) {
    pruneWindow(recentSetCommands, nowMs - 10000);
    for (let i = recentSetCommands.length - 1; i >= 0; i -= 1) {
      const cmd = recentSetCommands[i];
      if (nowMs - cmd.ts > 4500) continue;
      if (cmd.targetName === deviceName) return cmd;
      if (Array.isArray(cmd.members) && cmd.members.includes(deviceName)) return cmd;
    }
    return null;
  }

  function isCircadianBurst(nowMs, targetName) {
    pruneWindow(recentColorBrightSets, nowMs - 2500);
    const distinctTargets = new Set();
    for (const item of recentColorBrightSets) {
      if (nowMs - item.ts <= 2000) distinctTargets.add(item.targetName);
    }
    distinctTargets.add(targetName);
    return distinctTargets.size >= 2;
  }

  function classifyPacket(pkt, { skipPayloadLimit = false } = {}) {
    const ts = Number.isFinite(pkt.ts) ? pkt.ts : Date.now();
    const topic = String(pkt.topic || "");
    const payloadStr = typeof pkt.payload === "string" ? pkt.payload : String(pkt.payload || "");
    const payloadBytes = Number.isFinite(pkt.payloadBytes)
      ? pkt.payloadBytes
      : Buffer.byteLength(payloadStr, "utf8");
    const retain = pkt.retain ? 1 : 0;
    const qos = Number.isFinite(pkt.qos) ? pkt.qos : 0;

    const timeParts = houseContext.getLocalTimeParts(ts, currentTz);
    const parsedTopic = houseContext.parseTopicStructure(topic);
    const catalogEntry = typeof getCatalogEntry === "function" ? getCatalogEntry(parsedTopic.deviceName) : null;
    const ctx = houseContext.resolveDeviceContext(topic, catalogEntry);

    const jsonObj = safeJsonParse(payloadStr);
    const jsonKeys = sanitizeJsonKeys(jsonObj);
    const payloadSha1 = sha1Hex(payloadStr);
    const payloadTruncated =
      !skipPayloadLimit && payloadStr.length > MAX_STORED_PAYLOAD_CHARS
        ? payloadStr.slice(0, MAX_STORED_PAYLOAD_CHARS)
        : payloadStr;

    let trafficClass = "other";
    if (ctx.rootPrefix === "homeassistant" && parsedTopic.subKind === "config") {
      trafficClass = "discovery";
    } else if (ctx.rootPrefix === "$SYS") {
      trafficClass = "system_meta";
    } else if (ctx.rootPrefix === "nodered") {
      trafficClass = "system_meta";
    } else if (ctx.rootPrefix === "frigate") {
      trafficClass =
        parsedTopic.subKind === "events" ||
        parsedTopic.subKind === "reviews" ||
        parsedTopic.subKind === "person" ||
        topic.includes("/person")
          ? "frigate_event"
          : "system_meta";
    } else if (ctx.rootPrefix === "pocketcloud") {
      if (parsedTopic.subKind === "apps") {
        trafficClass = "system_meta";
      } else if (parsedTopic.subKind === "media") {
        trafficClass = "media_state";
      } else if (parsedTopic.subKind === "cmd") {
        trafficClass = "command";
      } else if (parsedTopic.subKind === "events") {
        trafficClass = jsonObj && jsonObj.actor === "user" ? "human_action" : "app_event";
      } else {
        trafficClass = "app_event";
      }
    } else if (ctx.rootPrefix === "zigbee2mqtt") {
      if (parsedTopic.subKind === "bridge") {
        trafficClass = parsedTopic.bridgeSub === "logging" ? "bridge_log" : "system_meta";
      } else if (parsedTopic.subKind === "availability") {
        trafficClass = "system_meta";
      } else if (parsedTopic.subKind === "set") {
        trafficClass = "command";
      } else if (parsedTopic.subKind === "get") {
        trafficClass = "system_meta";
      } else {
        trafficClass = "telemetry";
      }
    }

    const isBinarySnapshot = ctx.rootPrefix === "frigate" && topic.endsWith("/snapshot");
    const skipRawStore = (trafficClass === "bridge_log" && !keepBridgeLogs) || isBinarySnapshot;

    const semanticEvents = [];
    const transitions = [];
    let applianceSessionCompleted = null;
    let onDelta = 0;
    let offDelta = 0;
    let powerW = null;
    let tempC = null;
    let deviceStateUpdate = null;

    const pushSemantic = ({
      eventType,
      actorGuess,
      triggerDevice = null,
      triggerEventType = null,
      summary,
      prevVal = null,
      nextVal = null,
      numericVal = null,
      meta = null,
      trackTransition = true,
    }) => {
      const ev = {
        ts,
        day: timeParts.day,
        hour: timeParts.hour,
        dow: timeParts.dow,
        isWeekend: timeParts.isWeekend,
        topic,
        deviceName: ctx.deviceName,
        roomId: ctx.roomId,
        floorId: ctx.floorId,
        category: ctx.category,
        eventType,
        actorGuess,
        triggerDevice: triggerDevice || null,
        triggerEventType: triggerEventType || null,
        summary,
        prevVal: prevVal !== undefined && prevVal !== null ? String(prevVal) : null,
        nextVal: nextVal !== undefined && nextVal !== null ? String(nextVal) : null,
        numericVal: typeof numericVal === "number" && Number.isFinite(numericVal) ? numericVal : null,
        meta: meta || null,
      };
      semanticEvents.push(ev);

      if (
        trackTransition &&
        eventType !== "command_set" &&
        (actorGuess.startsWith("human_") ||
          (actorGuess === "app_or_automation_command" && ["light", "lock", "switch"].includes(ctx.category)))
      ) {
        if (lastTransitionEvent && lastTransitionEvent.deviceName !== ev.deviceName) {
          const gapSec = (ts - lastTransitionEvent.ts) / 1000;
          if (gapSec >= 1 && gapSec <= 600) {
            transitions.push({
              fromRoom: lastTransitionEvent.roomId,
              fromDevice: lastTransitionEvent.deviceName,
              fromEvent: lastTransitionEvent.eventType,
              toRoom: ev.roomId,
              toDevice: ev.deviceName,
              toEvent: ev.eventType,
              timeBucket: timeParts.timeBucket,
              gapSec: Number(gapSec.toFixed(2)),
              ts,
            });
          }
        }
        lastTransitionEvent = {
          ts,
          roomId: ev.roomId,
          deviceName: ev.deviceName,
          eventType: ev.eventType,
        };
      }
    };

    // Seed lastStateByDevice silently for retained messages, NEVER emit semantic events for retained
    if (retain === 1) {
      if (
        ctx.rootPrefix === "zigbee2mqtt" &&
        parsedTopic.subKind === "state" &&
        jsonObj &&
        typeof jsonObj === "object" &&
        !Array.isArray(jsonObj)
      ) {
        const prev = lastStateByDevice.get(ctx.deviceName) || {};
        const merged = { ...prev, ...jsonObj, _ts: ts };
        lastStateByDevice.set(ctx.deviceName, merged);
        deviceStateUpdate = { deviceName: ctx.deviceName, state: merged, ts };
        if (typeof jsonObj.temperature === "number" && !lastClimateTempByDevice.has(ctx.deviceName)) {
          lastClimateTempByDevice.set(ctx.deviceName, jsonObj.temperature);
        }
      }
    } else if (trafficClass === "command" && ctx.rootPrefix === "zigbee2mqtt") {
      // Live zigbee2mqtt/<target>/set command
      const members = typeof getGroupMembers === "function" ? getGroupMembers(ctx.deviceName) : null;
      const obj = jsonObj && typeof jsonObj === "object" ? jsonObj : {};
      const hasState = obj.state !== undefined;
      const hasColorOrBrightOnly =
        !hasState && (obj.color_temp !== undefined || obj.brightness !== undefined || obj.color !== undefined);

      if (hasColorOrBrightOnly) {
        recentColorBrightSets.push({ ts, targetName: ctx.deviceName });
      }

      const trig = findMatchingTrigger(ts, ctx.deviceName, ctx.roomId);
      let actorGuess = "app_or_automation_command";
      let triggerDevice = null;
      let triggerEventType = null;

      if (trig && (trig.eventType === "button_press" || trig.eventType === "motion_detected" || trig.eventType === "contact_open")) {
        actorGuess = trig.actorGuess;
        triggerDevice = trig.deviceName;
        triggerEventType = trig.eventType;
      } else if (hasColorOrBrightOnly && isCircadianBurst(ts, ctx.deviceName)) {
        actorGuess = "automation_circadian";
      } else if (ctx.deviceName.toLowerCase() === "garage door lock") {
        const garageTrig = recentTriggers.find((t) => {
          const sig = houseContext.getApplianceSignature(t.deviceName);
          return (t.deviceName.toLowerCase() === "garage-door-plug" || (sig && sig.role === "garage_door")) && ts - t.ts <= 150000;
        });
        if (garageTrig) {
          actorGuess = "automation_nodered";
          triggerDevice = garageTrig.deviceName;
          triggerEventType = garageTrig.eventType;
        }
      }

      recentSetCommands.push({
        ts,
        targetName: ctx.deviceName,
        members,
        hasStateToggle: hasState,
        hasColorOrBrightOnly,
        actorGuess,
        triggerDevice,
      });

      pushSemantic({
        eventType: "command_set",
        actorGuess,
        triggerDevice,
        triggerEventType,
        summary: `Command ${ctx.deviceName}: ${payloadStr.slice(0, 140)}`,
        nextVal: obj.state !== undefined ? obj.state : payloadStr.slice(0, 80),
        meta: obj,
        trackTransition: false,
      });
    } else if (
      ctx.rootPrefix === "zigbee2mqtt" &&
      parsedTopic.subKind === "state" &&
      jsonObj &&
      typeof jsonObj === "object" &&
      !Array.isArray(jsonObj)
    ) {
      const prev = lastStateByDevice.get(ctx.deviceName) || null;
      const merged = { ...(prev || {}), ...jsonObj, _ts: ts };
      lastStateByDevice.set(ctx.deviceName, merged);
      deviceStateUpdate = { deviceName: ctx.deviceName, state: merged, ts };

      if (typeof jsonObj.power === "number" && Number.isFinite(jsonObj.power)) {
        powerW = jsonObj.power;
      }
      if (typeof jsonObj.temperature === "number" && Number.isFinite(jsonObj.temperature)) {
        tempC = jsonObj.temperature;
      }

      // 1. Physical remote / button action
      if (typeof jsonObj.action === "string" && jsonObj.action.trim()) {
        const act = jsonObj.action.trim();
        trafficClass = "human_action";
        recentTriggers.push({
          ts,
          deviceName: ctx.deviceName,
          roomId: ctx.roomId,
          eventType: "button_press",
          action: act,
          actorGuess: "human_physical_button",
        });
        pushSemantic({
          eventType: "button_press",
          actorGuess: "human_physical_button",
          summary: `${ctx.deviceName} button '${act}' (${ctx.roomName})`,
          nextVal: act,
          meta: { action: act, action_group: jsonObj.action_group ?? null },
        });
      }

      // 2. Door lock state change
      if (typeof jsonObj.lock_state === "string" && (!prev || prev.lock_state !== jsonObj.lock_state)) {
        const nextLock = jsonObj.lock_state.toLowerCase();
        const prevLock = prev ? prev.lock_state : null;
        trafficClass = "human_action";
        const cmd = findMatchingSetCommand(ts, ctx.deviceName);
        let actorGuess = "human_physical_lock";
        let triggerDevice = null;
        let triggerEventType = null;
        if (cmd) {
          actorGuess = cmd.actorGuess;
          triggerDevice = cmd.triggerDevice || cmd.targetName;
          triggerEventType = "command_set";
        } else if (ctx.deviceName.toLowerCase() === "garage door lock") {
          const garageTrig = recentTriggers.find((t) => {
            const sig = houseContext.getApplianceSignature(t.deviceName);
            return (t.deviceName.toLowerCase() === "garage-door-plug" || (sig && sig.role === "garage_door")) && ts - t.ts <= 150000;
          });
          if (garageTrig) {
            actorGuess = "automation_nodered";
            triggerDevice = garageTrig.deviceName;
            triggerEventType = garageTrig.eventType;
          }
        }
        pushSemantic({
          eventType: nextLock.includes("unlock") ? "lock_unlocked" : "lock_locked",
          actorGuess,
          triggerDevice,
          triggerEventType,
          summary: `${ctx.deviceName} ${nextLock} (${ctx.roomName})`,
          prevVal: prevLock,
          nextVal: nextLock,
        });
      }

      // 3. Occupancy / mmWave presence / motion change
      if (typeof jsonObj.occupancy === "boolean" && (!prev || prev.occupancy !== jsonObj.occupancy)) {
        trafficClass = "human_action";
        const evType = jsonObj.occupancy ? "motion_detected" : "motion_cleared";
        if (jsonObj.occupancy) {
          recentTriggers.push({
            ts,
            deviceName: ctx.deviceName,
            roomId: ctx.roomId,
            eventType: "motion_detected",
            action: "occupancy",
            actorGuess: "human_presence",
          });
        }
        pushSemantic({
          eventType: evType,
          actorGuess: "human_presence",
          summary: `${ctx.deviceName} ${jsonObj.occupancy ? "motion detected" : "cleared"} (${ctx.roomName})`,
          prevVal: prev ? String(prev.occupancy) : null,
          nextVal: String(jsonObj.occupancy),
        });
      }

      // 4. Contact sensor (door/pantry/closet/cabinet)
      if (typeof jsonObj.contact === "boolean" && (!prev || prev.contact !== jsonObj.contact)) {
        trafficClass = "human_action";
        const opened = jsonObj.contact === false; // Z2M contact:false means open
        const evType = opened ? "contact_open" : "contact_close";
        if (opened) {
          recentTriggers.push({
            ts,
            deviceName: ctx.deviceName,
            roomId: ctx.roomId,
            eventType: "contact_open",
            action: "open",
            actorGuess: "human_physical_sensor",
          });
        }
        pushSemantic({
          eventType: evType,
          actorGuess: "human_physical_sensor",
          summary: `${ctx.deviceName} ${opened ? "opened" : "closed"} (${ctx.roomName})`,
          prevVal: prev ? String(prev.contact) : null,
          nextVal: String(jsonObj.contact),
        });
      }

      // 5. Light / switch ON/OFF state transitions
      if (typeof jsonObj.state === "string" && prev && typeof prev.state === "string" && prev.state !== jsonObj.state) {
        const nextUpper = jsonObj.state.toUpperCase();
        const prevUpper = prev.state.toUpperCase();
        if (nextUpper === "ON" || nextUpper === "OFF") {
          if (trafficClass === "telemetry") trafficClass = "state_change";
          if (nextUpper === "ON") onDelta += 1;
          else offDelta += 1;

          const isLight = ctx.category === "light";
          const evType = isLight
            ? nextUpper === "ON"
              ? "light_on"
              : "light_off"
            : nextUpper === "ON"
              ? "plug_on"
              : "plug_off";

          const cmd = findMatchingSetCommand(ts, ctx.deviceName);
          let actorGuess = "human_manual_or_physical";
          let triggerDevice = null;
          let triggerEventType = null;
          if (cmd) {
            actorGuess = cmd.actorGuess;
            triggerDevice = cmd.triggerDevice || (cmd.targetName !== ctx.deviceName ? cmd.targetName : null);
            triggerEventType = "command_set";
          } else {
            const trig = findMatchingTrigger(ts, ctx.deviceName, ctx.roomId);
            if (trig) {
              actorGuess = trig.actorGuess;
              triggerDevice = trig.deviceName;
              triggerEventType = trig.eventType;
            }
          }

          pushSemantic({
            eventType: evType,
            actorGuess,
            triggerDevice,
            triggerEventType,
            summary: `${ctx.deviceName} turned ${nextUpper} (${ctx.roomName})`,
            prevVal: prevUpper,
            nextVal: nextUpper,
            numericVal: typeof jsonObj.brightness === "number" ? jsonObj.brightness : null,
          });
        }
      } else if (
        typeof jsonObj.state === "string" &&
        jsonObj.state.toUpperCase() === "ON" &&
        prev &&
        String(prev.state || "").toUpperCase() === "ON"
      ) {
        // 6. Significant dim or color temperature shift while ON
        const brightDelta =
          typeof jsonObj.brightness === "number" && typeof prev.brightness === "number"
            ? Math.abs(jsonObj.brightness - prev.brightness)
            : 0;
        const ctDelta =
          typeof jsonObj.color_temp === "number" && typeof prev.color_temp === "number"
            ? Math.abs(jsonObj.color_temp - prev.color_temp)
            : 0;
        if (brightDelta >= 12 || ctDelta >= 30) {
          if (trafficClass === "telemetry") trafficClass = "state_change";
          const cmd = findMatchingSetCommand(ts, ctx.deviceName);
          let actorGuess = "app_or_automation_command";
          let triggerDevice = null;
          if (cmd) {
            actorGuess = cmd.actorGuess;
            triggerDevice = cmd.triggerDevice;
          } else if (isCircadianBurst(ts, ctx.deviceName)) {
            actorGuess = "automation_circadian";
          }
          pushSemantic({
            eventType: "light_dim",
            actorGuess,
            triggerDevice,
            summary: `${ctx.deviceName} ${brightDelta >= 12 ? `brightness ${prev.brightness}->${jsonObj.brightness}` : `color_temp ${prev.color_temp}->${jsonObj.color_temp}`}`,
            prevVal: brightDelta >= 12 ? prev.brightness : prev.color_temp,
            nextVal: brightDelta >= 12 ? jsonObj.brightness : jsonObj.color_temp,
            numericVal: brightDelta >= 12 ? jsonObj.brightness : jsonObj.color_temp,
          });
        }
      }

      // 7. Appliance power signature tracking (with hysteresis; skip always-on cluster_power)
      if (
        ctx.applianceSpec &&
        ctx.applianceSpec.role !== "cluster_power" &&
        typeof jsonObj.power === "number" &&
        Number.isFinite(jsonObj.power)
      ) {
        const spec = ctx.applianceSpec;
        const watts = jsonObj.power;
        const cur = applianceActiveState.get(ctx.deviceName) || {
          active: false,
          mode: "idle",
          startedTs: ts,
          peakW: 0,
          sumW: 0,
          samples: 0,
        };
        const actor = spec.systemOnly ? "system" : "human_appliance_usage";

        if (spec.role === "garage_door") {
          const nextMode = watts > spec.activeW ? "motor_running" : watts >= spec.standbyW ? "light_on" : "idle";
          if (!cur.active && nextMode === "motor_running") {
            applianceActiveState.set(ctx.deviceName, {
              active: true,
              mode: "motor_running",
              startedTs: ts,
              peakW: watts,
              sumW: watts,
              samples: 1,
            });
            trafficClass = "state_change";
            recentTriggers.push({
              ts,
              deviceName: ctx.deviceName,
              roomId: ctx.roomId,
              eventType: "appliance_start",
              action: "garage_motor",
              actorGuess: actor,
            });
            pushSemantic({
              eventType: "appliance_start",
              actorGuess: actor,
              summary: `${spec.label} running (${watts}W)`,
              prevVal: cur.mode,
              nextVal: "motor_running",
              numericVal: watts,
            });
          } else if (cur.active) {
            cur.peakW = Math.max(cur.peakW, watts);
            cur.sumW += watts;
            cur.samples += 1;
            if (watts < spec.standbyW) {
              const durationSec = Math.max(1, Math.round((ts - cur.startedTs) / 1000));
              applianceSessionCompleted = {
                deviceName: ctx.deviceName,
                roomId: ctx.roomId,
                role: spec.role,
                startedTs: cur.startedTs,
                endedTs: ts,
                durationSec,
                peakW: Number(cur.peakW.toFixed(1)),
                avgW: Number((cur.sumW / Math.max(1, cur.samples)).toFixed(1)),
                day: timeParts.day,
                hour: timeParts.hour,
                dow: timeParts.dow,
                isWeekend: timeParts.isWeekend,
              };
              applianceActiveState.set(ctx.deviceName, {
                active: false,
                mode: "idle",
                startedTs: ts,
                peakW: 0,
                sumW: 0,
                samples: 0,
              });
              trafficClass = "state_change";
              pushSemantic({
                eventType: "appliance_stop",
                actorGuess: actor,
                summary: `${spec.label} finished (${durationSec}s, peak ${applianceSessionCompleted.peakW}W)`,
                prevVal: "motor_running",
                nextVal: "idle",
                numericVal: watts,
              });
            } else {
              applianceActiveState.set(ctx.deviceName, cur);
            }
          }
        } else {
          if (!cur.active && watts >= spec.activeW) {
            applianceActiveState.set(ctx.deviceName, {
              active: true,
              mode: "active",
              startedTs: ts,
              peakW: watts,
              sumW: watts,
              samples: 1,
            });
            if (trafficClass === "telemetry") trafficClass = "state_change";
            pushSemantic({
              eventType: "appliance_start",
              actorGuess: actor,
              summary: `${spec.label} active (${watts}W in ${ctx.roomName})`,
              prevVal: "idle",
              nextVal: "active",
              numericVal: watts,
            });
          } else if (cur.active) {
            cur.peakW = Math.max(cur.peakW, watts);
            cur.sumW += watts;
            cur.samples += 1;
            if (watts <= spec.offW) {
              const durationSec = Math.max(1, Math.round((ts - cur.startedTs) / 1000));
              applianceSessionCompleted = {
                deviceName: ctx.deviceName,
                roomId: ctx.roomId,
                role: spec.role,
                startedTs: cur.startedTs,
                endedTs: ts,
                durationSec,
                peakW: Number(cur.peakW.toFixed(1)),
                avgW: Number((cur.sumW / Math.max(1, cur.samples)).toFixed(1)),
                day: timeParts.day,
                hour: timeParts.hour,
                dow: timeParts.dow,
                isWeekend: timeParts.isWeekend,
              };
              applianceActiveState.set(ctx.deviceName, {
                active: false,
                mode: "idle",
                startedTs: ts,
                peakW: 0,
                sumW: 0,
                samples: 0,
              });
              if (trafficClass === "telemetry") trafficClass = "state_change";
              pushSemantic({
                eventType: "appliance_stop",
                actorGuess: actor,
                summary: `${spec.label} idle (${Math.round(durationSec / 60)}m active, peak ${applianceSessionCompleted.peakW}W)`,
                prevVal: "active",
                nextVal: "idle",
                numericVal: watts,
              });
            } else {
              applianceActiveState.set(ctx.deviceName, cur);
            }
          }
        }
      }

      // 8. Notable temperature shift (>= 1.0 C from last baseline)
      if (typeof jsonObj.temperature === "number" && Number.isFinite(jsonObj.temperature)) {
        const baseT = lastClimateTempByDevice.get(ctx.deviceName);
        if (baseT === undefined) {
          lastClimateTempByDevice.set(ctx.deviceName, jsonObj.temperature);
        } else if (Math.abs(jsonObj.temperature - baseT) >= 1.0) {
          lastClimateTempByDevice.set(ctx.deviceName, jsonObj.temperature);
          pushSemantic({
            eventType: "climate_shift",
            actorGuess: "environment",
            summary: `${ctx.deviceName} temp ${baseT.toFixed(1)}°C -> ${jsonObj.temperature.toFixed(1)}°C`,
            prevVal: baseT.toFixed(1),
            nextVal: jsonObj.temperature.toFixed(1),
            numericVal: jsonObj.temperature,
            trackTransition: false,
          });
        }
      }
    } else if (trafficClass === "frigate_event") {
      const obj = jsonObj && typeof jsonObj === "object" ? jsonObj : null;
      if (parsedTopic.subKind === "events" && obj && obj.after) {
        const evType = String(obj.type || "update");
        const label = String(obj.after.label || "object");
        const cam = String(obj.after.camera || ctx.deviceName);
        if (evType === "new" || evType === "end") {
          const camRoom = houseContext.resolveRoomIdForName(cam);
          const isHuman = label === "person" || label === "face";
          pushSemantic({
            eventType: "frigate_detect",
            actorGuess: isHuman ? "human_presence" : "environment",
            summary: `Frigate ${cam} (${evType}): ${label}`,
            nextVal: label,
            meta: { camera: cam, label, type: evType, roomId: camRoom },
            trackTransition: isHuman && evType === "new",
          });
        }
      } else if (topic.includes("/person") && payloadStr.trim()) {
        const cnt = parseInt(payloadStr.trim(), 10);
        if (Number.isFinite(cnt) && cnt > 0) {
          pushSemantic({
            eventType: "frigate_detect",
            actorGuess: "human_presence",
            summary: `Frigate ${ctx.deviceName}: ${cnt} person(s)`,
            nextVal: String(cnt),
            numericVal: cnt,
          });
        }
      }
    } else if (ctx.rootPrefix === "pocketcloud" && parsedTopic.subKind === "events" && retain === 0 && jsonObj && typeof jsonObj === "object") {
      const envRoomId = jsonObj.roomId && houseContext.ROOM_BY_ID.has(jsonObj.roomId) ? jsonObj.roomId : ctx.roomId;
      const envFloorObj = houseContext.ROOM_BY_ID.get(envRoomId);
      const envFloorId = envFloorObj ? envFloorObj.floorId : ctx.floorId;
      const actorRaw = String(jsonObj.actor || "system");
      const domainRaw = String(jsonObj.domain || parsedTopic.domain || "system");
      const evTypeRaw = String(jsonObj.type || parsedTopic.eventType || "event");
      let actorGuess = "system";
      if (domainRaw === "media" && actorRaw === "user") actorGuess = "human_media_control";
      else if (actorRaw === "user") actorGuess = "human_app_action";
      else if (actorRaw === "automation") actorGuess = "automation_cluster";

      const evObj = {
        ts,
        day: timeParts.day,
        hour: timeParts.hour,
        dow: timeParts.dow,
        isWeekend: timeParts.isWeekend,
        topic,
        deviceName: jsonObj.targetId || jsonObj.app || ctx.deviceName,
        roomId: envRoomId,
        floorId: envFloorId,
        category: domainRaw === "media" ? "media" : ctx.category,
        eventType: `${domainRaw}_${evTypeRaw}`,
        actorGuess,
        triggerDevice: jsonObj.app || null,
        triggerEventType: null,
        summary: jsonObj.summary || `${jsonObj.app || "cluster"}: ${domainRaw}.${evTypeRaw}`,
        prevVal: null,
        nextVal: evTypeRaw,
        numericVal: jsonObj.data && typeof jsonObj.data.positionSec === "number" ? jsonObj.data.positionSec : null,
        meta: jsonObj.data || jsonObj,
      };
      semanticEvents.push(evObj);
      if (actorGuess.startsWith("human_")) {
        if (lastTransitionEvent && lastTransitionEvent.deviceName !== evObj.deviceName) {
          const gapSec = (ts - lastTransitionEvent.ts) / 1000;
          if (gapSec >= 1 && gapSec <= 600) {
            transitions.push({
              fromRoom: lastTransitionEvent.roomId,
              fromDevice: lastTransitionEvent.deviceName,
              fromEvent: lastTransitionEvent.eventType,
              toRoom: evObj.roomId,
              toDevice: evObj.deviceName,
              toEvent: evObj.eventType,
              timeBucket: timeParts.timeBucket,
              gapSec: Number(gapSec.toFixed(2)),
              ts,
            });
          }
        }
        lastTransitionEvent = { ts, roomId: evObj.roomId, deviceName: evObj.deviceName, eventType: evObj.eventType };
      }
    } else if (trafficClass === "other" && jsonObj && typeof jsonObj === "object") {
      // Unknown / custom MQTT JSON topics that report action, state, occupancy, or contact
      const prev = lastStateByDevice.get(topic) || null;
      const merged = { ...(prev || {}), ...jsonObj, _ts: ts };
      lastStateByDevice.set(topic, merged);
      if (typeof jsonObj.action === "string" && jsonObj.action.trim()) {
        pushSemantic({
          eventType: "custom_event",
          actorGuess: "human_manual_or_physical",
          summary: `${topic}: action=${jsonObj.action}`,
          nextVal: jsonObj.action,
        });
      } else if (jsonObj.state !== undefined && (!prev || prev.state !== jsonObj.state)) {
        pushSemantic({
          eventType: "custom_event",
          actorGuess: "unknown_or_custom",
          summary: `${topic}: state=${jsonObj.state}`,
          prevVal: prev ? prev.state : null,
          nextVal: jsonObj.state,
        });
      }
    }

    const humanEventCount = semanticEvents.filter((e) => e.actorGuess.startsWith("human_")).length;
    const stateChangeCount = trafficClass === "state_change" ? 1 : 0;
    const commandCount = trafficClass === "command" ? 1 : 0;

    return {
      skipRawStore,
      rawRecord: {
        ts,
        day: timeParts.day,
        hour: timeParts.hour,
        dow: timeParts.dow,
        isWeekend: timeParts.isWeekend,
        timeBucket: timeParts.timeBucket,
        topic,
        rootPrefix: ctx.rootPrefix,
        deviceName: ctx.deviceName,
        roomId: ctx.roomId,
        floorId: ctx.floorId,
        trafficClass,
        retain,
        qos,
        payloadBytes,
        payloadTruncated,
        payloadSha1,
        jsonKeys,
      },
      semanticEvents,
      transitions,
      rollupDelta: {
        day: timeParts.day,
        hour: timeParts.hour,
        dow: timeParts.dow,
        isWeekend: timeParts.isWeekend,
        roomId: ctx.roomId,
        deviceName: ctx.deviceName,
        trafficClass,
        msgCount: 1,
        humanEventCount,
        stateChangeCount,
        commandCount,
        bytesTotal: payloadBytes,
        onDelta,
        offDelta,
        powerW,
        tempC,
      },
      applianceSessionCompleted,
      deviceStateUpdate,
    };
  }

  function getActiveAppliances() {
    const out = [];
    for (const [deviceName, st] of applianceActiveState.entries()) {
      if (st.active) {
        const spec = houseContext.getApplianceSignature(deviceName);
        out.push({
          deviceName,
          role: spec ? spec.role : "appliance",
          label: spec ? spec.label : deviceName,
          mode: st.mode,
          startedAt: new Date(st.startedTs).toISOString(),
          durationSec: Math.max(0, Math.round((Date.now() - st.startedTs) / 1000)),
          peakW: st.peakW,
        });
      }
    }
    return out;
  }

  return {
    classifyPacket,
    setTimeZone,
    setCaptureBridgeLogs,
    getActiveAppliances,
  };
}

module.exports = {
  MAX_STORED_PAYLOAD_CHARS,
  sha1Hex,
  createClassifier,
};

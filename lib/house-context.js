"use strict";

const fs = require("fs");
const path = require("path");
const { CLUSTER_DIR, readJsonSafe } = require("./config");
const { loadShared } = require("./shared-loader");

const { loadSiteConfig } = loadShared("app-kit");

function getProfilerHouseCtx() {
  const site = loadSiteConfig();
  const hp = (site && site.houseProfile) || {};
  const floors = Array.isArray(hp.floors) ? hp.floors : [];
  const rooms = Array.isArray(hp.profilerRooms) && hp.profilerRooms.length
    ? hp.profilerRooms
    : (Array.isArray(hp.rooms) ? hp.rooms : []);
  const floorById = new Map(floors.map((f) => [f.id, f]));
  const roomById = new Map(rooms.map((r) => [r.id, r]));
  const criticalDevices = new Map(Array.isArray(hp.criticalDevices) ? hp.criticalDevices : []);
  const doorLockNames = new Set(Array.isArray(hp.doorLockNames) ? hp.doorLockNames.map((n) => String(n).toLowerCase()) : []);
  const z2mExactRoom = (hp.profilerZ2mExactRoom && typeof hp.profilerZ2mExactRoom === "object" && Object.keys(hp.profilerZ2mExactRoom).length)
    ? hp.profilerZ2mExactRoom
    : ((hp.z2mExactRoom && typeof hp.z2mExactRoom === "object") ? hp.z2mExactRoom : {});
  const applianceSignatures = (hp.applianceSignatures && typeof hp.applianceSignatures === "object" && Object.keys(hp.applianceSignatures).length)
    ? hp.applianceSignatures
    : {
        "garage-door-plug": { role: "garage_door", activeW: 200, standbyW: 50, offW: 15, label: "Garage Door Motor", lightLabel: "Garage Light", systemOnly: false },
        "workstation-power": { role: "workstation", activeW: 65, offW: 25, label: "Home Office Workstation", systemOnly: false },
        "freezer-power": { role: "freezer_compressor", activeW: 40, offW: 10, label: "Garage Freezer", systemOnly: true },
        "cluster-power": { role: "cluster_power", activeW: 5, offW: 1, label: "Pocket Cloud Cluster", systemOnly: true },
      };
  return { hp, floors, rooms, floorById, roomById, criticalDevices, doorLockNames, z2mExactRoom, applianceSignatures };
}

const _hcInit = getProfilerHouseCtx();
const FLOORS = _hcInit.floors;
const FLOOR_BY_ID = _hcInit.floorById;
const ROOMS = _hcInit.rooms;
const ROOM_BY_ID = _hcInit.roomById;
const CRITICAL_DEVICES = _hcInit.criticalDevices;
const DOOR_LOCK_NAMES = _hcInit.doorLockNames;
const Z2M_EXACT_ROOM = _hcInit.z2mExactRoom;
const APPLIANCE_SIGNATURES = _hcInit.applianceSignatures;

const WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const dtfCache = new Map();

function getFormatter(timeZone) {
  const tz = timeZone || "America/New_York";
  let fmt = dtfCache.get(tz);
  if (!fmt) {
    try {
      fmt = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        weekday: "short",
        hourCycle: "h23",
      });
    } catch {
      fmt = new Intl.DateTimeFormat("en-US", {
        timeZone: "UTC",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        weekday: "short",
        hourCycle: "h23",
      });
    }
    dtfCache.set(tz, fmt);
  }
  return fmt;
}

function getTimeBucket(hour) {
  if (hour >= 0 && hour <= 4) return "late_night";
  if (hour >= 5 && hour <= 10) return "morning";
  if (hour >= 11 && hour <= 13) return "midday";
  if (hour >= 14 && hour <= 16) return "afternoon";
  if (hour >= 17 && hour <= 21) return "evening";
  return "night";
}

function getLocalTimeParts(tsMs, timeZone = "America/New_York") {
  const safeTs = Number.isFinite(tsMs) ? tsMs : Date.now();
  const fmt = getFormatter(timeZone);
  const parts = fmt.formatToParts(safeTs);
  let year = "1970";
  let month = "01";
  let dayNum = "01";
  let hour = 0;
  let minute = 0;
  let dow = 0;

  for (const p of parts) {
    if (p.type === "year") year = p.value;
    else if (p.type === "month") month = p.value;
    else if (p.type === "day") dayNum = p.value;
    else if (p.type === "hour") hour = parseInt(p.value, 10) % 24;
    else if (p.type === "minute") minute = parseInt(p.value, 10) || 0;
    else if (p.type === "weekday") dow = WEEKDAY_INDEX[p.value] ?? 0;
  }

  return {
    day: `${year}-${month}-${dayNum}`,
    hour,
    minute,
    dow,
    isWeekend: dow === 0 || dow === 6 ? 1 : 0,
    timeBucket: getTimeBucket(hour),
  };
}

let cachedFloorplanMap = new Map();
let lastFloorplanLoadMs = 0;

function loadFloorplanRoomOverrides(floorplanPath = path.join(CLUSTER_DIR, "home-hub-floorplan.json")) {
  const now = Date.now();
  if (now - lastFloorplanLoadMs < 60000) return cachedFloorplanMap;
  lastFloorplanLoadMs = now;
  const next = new Map();
  const fp = readJsonSafe(floorplanPath, null);
  const items = fp && Array.isArray(fp.items) ? fp.items : [];
  if (!items.length) {
    cachedFloorplanMap = next;
    return cachedFloorplanMap;
  }

  const roomBoxes = items.filter((it) => it && it.kind === "room" && typeof it.x === "number");
  const findRoomBox = (it) => {
    const cx = Number(it.x || 0) + Number(it.width || 0) / 2;
    const cy = Number(it.y || 0) + Number(it.height || 0) / 2;
    for (const box of roomBoxes) {
      if ((box.floor || 1) !== (it.floor || 1)) continue;
      if (cx >= box.x && cx <= box.x + (box.width || 0) && cy >= box.y && cy <= box.y + (box.height || 0)) {
        return matchRoomAlias(box.label);
      }
    }
    return null;
  };

  for (const it of items) {
    if (!it || it.kind === "room") continue;
    let roomId = null;
    if (it.roomId && ROOM_BY_ID.has(it.roomId)) roomId = it.roomId;
    if (!roomId) roomId = findRoomBox(it);
    if (!roomId) continue;

    if (it.deviceRef && it.deviceRef.id) {
      next.set(String(it.deviceRef.id).trim().toLowerCase(), roomId);
    }
    const notes = String(it.notes || "");
    const z2mMatch = notes.match(/z2m:([^|\n]+)/i);
    if (z2mMatch && z2mMatch[1]) {
      next.set(z2mMatch[1].trim().toLowerCase(), roomId);
    }
    const frigMatch = notes.match(/frigate:([^|\n]+)/i);
    if (frigMatch && frigMatch[1]) {
      next.set(frigMatch[1].trim().toLowerCase(), roomId);
    }
  }

  cachedFloorplanMap = next;
  return cachedFloorplanMap;
}

function matchRoomAlias(rawName) {
  const low = String(rawName || "").trim().toLowerCase();
  if (!low) return null;
  const { rooms } = getProfilerHouseCtx();
  for (const r of rooms) {
    if (r.id === low || r.name.toLowerCase() === low || (Array.isArray(r.aliases) && r.aliases.includes(low))) {
      return r.id;
    }
  }
  return null;
}

function resolveRoomIdForName(name, haAreaName = null) {
  const { z2mExactRoom, rooms, hp } = getProfilerHouseCtx();
  const raw = String(name || "");
  if (raw && Object.prototype.hasOwnProperty.call(z2mExactRoom, raw)) {
    return z2mExactRoom[raw];
  }
  const trimmed = raw.trim();
  if (trimmed && Object.prototype.hasOwnProperty.call(z2mExactRoom, trimmed)) {
    return z2mExactRoom[trimmed];
  }

  const fpOverrides = loadFloorplanRoomOverrides();
  const fpHit = fpOverrides.get(trimmed.toLowerCase());
  if (fpHit) return fpHit;

  if (haAreaName) {
    const areaHit = matchRoomAlias(haAreaName);
    if (areaHit) return areaHit;
  }

  const low = trimmed.toLowerCase();
  if (!low) return "utility";
  if (Array.isArray(hp.roomMatchers)) {
    for (const m of hp.roomMatchers) {
      if (m && Array.isArray(m.match) && m.roomId && m.match.some((kw) => low.includes(String(kw).toLowerCase()))) {
        return m.roomId;
      }
    }
  }
  if (low.includes("bedroom 2") || low.includes("guest room")) return rooms.some((r) => r.id === "bedroom_2") ? "bedroom_2" : "bedroom";
  if (low.includes("master bedroom") || low.includes("bedroom")) {
    return "bedroom";
  }
  if (low.includes("kitchen") || low.includes("pantry")) return "kitchen";
  if (low.includes("dining") || low.includes("dinner")) {
    return "dining_room";
  }
  if (low.includes("sitting") || low.includes("living")) {
    return "sitting_room";
  }
  if (low.includes("office") || low.includes("workstation")) {
    return "office";
  }
  if (low.includes("media room") || low.includes("theater")) return "media_room";
  if (low.includes("foyer") || low.includes("entry") || low.includes("front door") || low.includes("back door")) return "foyer";
  if (low.includes("downstairs bathroom")) return "downstairs_bathroom";
  if (low.includes("upstairs bathroom") || low.includes("bathroom")) {
    return "upstairs_bathroom";
  }
  if (/\bstairs?\b/.test(low) || low.includes("laundry") || low.includes("washer") || low.includes("dryer")) {
    return "stairs";
  }
  if (low.includes("garage") || low.includes("freezer")) {
    return "garage";
  }
  if (low.includes("basement") || low.includes("water_heater")) {
    return "basement";
  }
  if (low.includes("shed")) return "shed";
  if (low.includes("patio") || low.includes("outdoors")) return "patio";
  if (low.includes("grill")) return rooms.some((r) => r.id === "grill") ? "grill" : "patio";
  return "utility";
}

function inferCategory(deviceName, catalogEntry = null, rootPrefix = "") {
  if (rootPrefix === "frigate") return "camera";
  if (rootPrefix === "nodered") return "automation";
  if (rootPrefix === "homeassistant") return "discovery";
  if (rootPrefix === "$SYS") return "broker";
  if (rootPrefix === "pocketcloud") {
    const lowPc = String(deviceName || "").toLowerCase();
    if (lowPc.includes("media") || lowPc.includes("disc-caster") || lowPc.includes("music")) return "media";
    return "app";
  }

  const { doorLockNames } = getProfilerHouseCtx();
  if (catalogEntry) {
    if (catalogEntry.type === "Coordinator") return "coordinator";
    const c = catalogEntry.capabilities || {};
    const fn = String(catalogEntry.friendlyName || deviceName || "").toLowerCase();
    if (c.hasLock || doorLockNames.has(fn) || fn.includes("lock")) return "lock";
    if (c.hasLight) return "light";
    if (c.hasSwitch || c.hasPower || fn.startsWith("zr")) return "switch";
    if (c.hasAction && !c.hasTemp && !c.hasOccupancy) return "remote";
    if (c.hasTemp || c.hasHumidity || c.hasOccupancy || c.hasContact) return "sensor";
  }

  const low = String(deviceName || "").toLowerCase();
  if (!low) return "other";
  if (doorLockNames.has(low) || low.includes("lock")) return "lock";
  if (low.includes("button") || low.includes("remote")) return "remote";
  if (low.includes("motion") || low.includes("detection") || low.includes("-th") || low.includes("contact") || low.startsWith("th-")) {
    return "sensor";
  }
  if (low.startsWith("zr") || low.includes("plug") || low.includes("charger") || low.includes("freezer") || low.includes("coffee")) {
    return "switch";
  }
  if (
    low.includes("lamp") ||
    low.includes("light") ||
    low.includes("overhead") ||
    low.includes("over head") ||
    low.startsWith("brl") ||
    low.startsWith("br-l") ||
    low.startsWith("drl") ||
    low.startsWith("drs") ||
    low.startsWith("srs") ||
    low === "s-1" ||
    low === "s-top" ||
    low.includes("fan ")
  ) {
    return "light";
  }
  return "other";
}

function parseTopicStructure(topic) {
  const str = String(topic || "");
  const parts = str.split("/");
  const rootPrefix = parts[0] || "unknown";

  if (rootPrefix === "zigbee2mqtt") {
    if (parts[1] === "bridge") {
      return { rootPrefix, deviceName: `bridge/${parts.slice(2).join("/")}`, subKind: "bridge", bridgeSub: parts[2] || "" };
    }
    const tail = parts[parts.length - 1];
    if (parts.length >= 3 && (tail === "set" || tail === "get" || tail === "availability")) {
      const dev = parts.slice(1, -1).join("/");
      return { rootPrefix, deviceName: dev, subKind: tail };
    }
    return { rootPrefix, deviceName: parts.slice(1).join("/"), subKind: "state" };
  }

  if (rootPrefix === "frigate") {
    if (parts[1] === "events" || parts[1] === "reviews" || parts[1] === "stats") {
      return { rootPrefix, deviceName: `frigate/${parts[1]}`, subKind: parts[1] };
    }
    return { rootPrefix, deviceName: parts[1] || "frigate", subKind: parts.slice(2).join("/") || "state" };
  }

  if (rootPrefix === "homeassistant") {
    const objName = parts.length >= 4 ? parts[parts.length - 2] : parts[1] || "ha";
    return { rootPrefix, deviceName: objName, subKind: parts[parts.length - 1] || "config" };
  }

  if (rootPrefix === "nodered") {
    return { rootPrefix, deviceName: "Node-RED", subKind: parts.slice(1).join("/") || "status" };
  }

  if (rootPrefix === "pocketcloud") {
    // pocketcloud/v1/<area>/...
    const area = parts[2] || "unknown";
    if (area === "apps") {
      return { rootPrefix, deviceName: parts[3] || "app", instanceId: parts[4] || "", subKind: "apps", leaf: parts[5] || "status" };
    }
    if (area === "events") {
      return { rootPrefix, deviceName: parts[4] || parts[3] || "app", domain: parts[3] || "system", eventType: parts[5] || "event", subKind: "events" };
    }
    if (area === "media") {
      return { rootPrefix, deviceName: parts[4] || parts[3] || "media", mediaKind: parts[3] || "state", subKind: "media" };
    }
    if (area === "cmd") {
      return { rootPrefix, deviceName: parts[4] || parts[3] || "cmd", domain: parts[3] || "media", action: parts[5] || "cmd", subKind: "cmd" };
    }
    return { rootPrefix, deviceName: parts.slice(2).join("/") || "pocketcloud", subKind: area };
  }

  return {
    rootPrefix,
    deviceName: parts.slice(1).join("/") || str || "unknown",
    subKind: "message",
  };
}

function getApplianceSignature(deviceName) {
  const low = String(deviceName || "").trim().toLowerCase();
  if (!low) return null;
  const { applianceSignatures } = getProfilerHouseCtx();
  if (Object.prototype.hasOwnProperty.call(applianceSignatures, low)) {
    return applianceSignatures[low];
  }
  return null;
}

function isCriticalDevice(deviceName) {
  const low = String(deviceName || "").trim().toLowerCase();
  if (!low) return false;
  const { criticalDevices } = getProfilerHouseCtx();
  if (criticalDevices.has(low)) return true;
  for (const k of criticalDevices.keys()) {
    if (low.includes(k)) return true;
  }
  return false;
}

function resolveDeviceContext(topic, catalogEntry = null) {
  const { roomById, floorById } = getProfilerHouseCtx();
  const parsed = parseTopicStructure(topic);
  const devName = parsed.deviceName;
  let roomId = "utility";
  if (parsed.rootPrefix === "zigbee2mqtt" && parsed.subKind === "bridge") {
    roomId = "system";
  } else if (parsed.rootPrefix === "homeassistant" || parsed.rootPrefix === "nodered" || parsed.rootPrefix === "$SYS") {
    roomId = "system";
  } else if (parsed.rootPrefix === "pocketcloud") {
    roomId = parsed.subKind === "apps" ? "system" : resolveRoomIdForName(devName);
  } else {
    roomId = resolveRoomIdForName(devName);
  }

  const roomObj = roomById.get(roomId);
  const floorId = roomObj ? roomObj.floorId : "system";
  const floorObj = floorById.get(floorId);
  const category = inferCategory(devName, catalogEntry, parsed.rootPrefix);
  const applianceSpec = getApplianceSignature(devName);

  return {
    rootPrefix: parsed.rootPrefix,
    subKind: parsed.subKind,
    bridgeSub: parsed.bridgeSub || null,
    deviceName: devName,
    roomId,
    roomName: roomObj ? roomObj.name : roomId === "system" ? "System & Mesh" : "Unassigned",
    floorId,
    floorName: floorObj ? floorObj.name : "System",
    category,
    applianceRole: applianceSpec ? applianceSpec.role : null,
    applianceSpec,
    isCritical: isCriticalDevice(devName),
  };
}

module.exports = {
  FLOORS,
  ROOMS,
  ROOM_BY_ID,
  FLOOR_BY_ID,
  DOOR_LOCK_NAMES,
  Z2M_EXACT_ROOM,
  APPLIANCE_SIGNATURES,
  getTimeBucket,
  getLocalTimeParts,
  resolveRoomIdForName,
  inferCategory,
  parseTopicStructure,
  getApplianceSignature,
  isCriticalDevice,
  resolveDeviceContext,
};

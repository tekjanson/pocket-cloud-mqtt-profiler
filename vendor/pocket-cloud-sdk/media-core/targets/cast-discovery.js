"use strict";

const dgram = require("dgram");
const fs = require("fs");
const os = require("os");
const path = require("path");

const HOME = process.env.HOME || os.homedir();
const DEFAULT_CAST_CACHE_FILE = path.join(HOME, ".cluster", "cast-targets.json");
const MDNS_ADDR = "224.0.0.251";
const MDNS_PORT = 5353;

function encodeDnsName(name) {
  const parts = String(name || "")
    .split(".")
    .filter(Boolean)
    .map((p) => {
      const b = Buffer.from(p, "utf8");
      return Buffer.concat([Buffer.from([b.length]), b]);
    });
  return Buffer.concat([...parts, Buffer.from([0])]);
}

function buildMdnsPtrQuery(serviceName = "_googlecast._tcp.local") {
  return Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
    encodeDnsName(serviceName),
    Buffer.from([0x00, 0x0c, 0x00, 0x01]),
  ]);
}

function readDnsName(buf, offset) {
  const parts = [];
  let off = offset;
  let jumped = false;
  let origNext = offset;
  let hops = 0;

  while (off < buf.length && hops++ < 64) {
    const len = buf[off];
    if (len === 0) {
      if (!jumped) origNext = off + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (off + 1 >= buf.length) break;
      if (!jumped) origNext = off + 2;
      off = ((len & 0x3f) << 8) | buf[off + 1];
      jumped = true;
    } else {
      off += 1;
      if (off + len > buf.length) break;
      parts.push(buf.slice(off, off + len).toString("utf8"));
      off += len;
    }
  }
  return [parts.join("."), origNext];
}

function parseMdnsPacket(buf, remoteIp = null) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return [];
  const qd = buf.readUInt16BE(4);
  const an = buf.readUInt16BE(6);
  const ns = buf.readUInt16BE(8);
  const ar = buf.readUInt16BE(10);
  let off = 12;

  for (let i = 0; i < qd && off < buf.length; i++) {
    [, off] = readDnsName(buf, off);
    off += 4;
  }

  const byInstance = new Map();
  const aRecords = new Map();
  const total = an + ns + ar;

  for (let i = 0; i < total && off + 10 <= buf.length; i++) {
    let name;
    [name, off] = readDnsName(buf, off);
    if (off + 10 > buf.length) break;
    const type = buf.readUInt16BE(off);
    const rdlen = buf.readUInt16BE(off + 8);
    off += 10;
    if (off + rdlen > buf.length) break;
    const rdataStart = off;
    const rdata = buf.slice(off, off + rdlen);
    off += rdlen;

    if (type === 1 && rdlen === 4) {
      const ip = `${rdata[0]}.${rdata[1]}.${rdata[2]}.${rdata[3]}`;
      aRecords.set(name.toLowerCase(), ip);
    } else if (type === 12 && name.toLowerCase().includes("_googlecast._tcp")) {
      const [instanceName] = readDnsName(buf, rdataStart);
      if (instanceName && !byInstance.has(instanceName)) {
        byInstance.set(instanceName, { instanceName, ip: remoteIp, port: null, targetHost: null, txt: {} });
      }
    } else if (type === 33 && name.toLowerCase().includes("_googlecast._tcp")) {
      const port = rdata.length >= 6 ? rdata.readUInt16BE(4) : 8009;
      const [targetHost] = rdata.length > 6 ? readDnsName(buf, rdataStart + 6) : [""];
      const rec = byInstance.get(name) || { instanceName: name, ip: remoteIp, port: null, targetHost: null, txt: {} };
      rec.port = port;
      rec.targetHost = targetHost || rec.targetHost;
      byInstance.set(name, rec);
    } else if (type === 16 && name.toLowerCase().includes("_googlecast._tcp")) {
      const rec = byInstance.get(name) || { instanceName: name, ip: remoteIp, port: null, targetHost: null, txt: {} };
      let p = 0;
      while (p < rdata.length) {
        const l = rdata[p++];
        if (p + l > rdata.length) break;
        const kv = rdata.slice(p, p + l).toString("utf8");
        p += l;
        const eq = kv.indexOf("=");
        if (eq > 0) rec.txt[kv.slice(0, eq)] = kv.slice(eq + 1);
      }
      byInstance.set(name, rec);
    }
  }

  const results = [];
  for (const rec of byInstance.values()) {
    const resolvedIp = (rec.targetHost && aRecords.get(rec.targetHost.toLowerCase())) || rec.ip || remoteIp;
    if (!resolvedIp) continue;
    if (!rec.txt.fn && !rec.port) continue;
    results.push({
      instanceName: rec.instanceName,
      ip: resolvedIp,
      port: rec.port || 8009,
      targetHost: rec.targetHost || null,
      txt: rec.txt,
    });
  }
  return results;
}

function slugifyCastId(name, isGroup = false) {
  const base = String(name || "speaker")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "speaker";
  const prefix = isGroup ? "cast:group-" : "cast:";
  return prefix + base;
}

function inferCastRoomId(friendlyName, isGroup = false, roomOverrides = {}) {
  const s = String(friendlyName || "").trim();
  if (roomOverrides && roomOverrides[s]) return roomOverrides[s];
  if (isGroup) return null;
  if (/kitchen/i.test(s)) return "kitchen";
  if (/sitting|living/i.test(s)) return "sitting_room";
  if (/bedroom\s*2|guest/i.test(s)) return "bedroom_2";
  if (/master\s*bed|bedroom/i.test(s)) return "bedroom";
  if (/media\s*room/i.test(s)) return "media_room";
  if (/bath/i.test(s)) return "upstairs_bathroom";
  if (/office/i.test(s)) return "office";
  if (/dining/i.test(s)) return "dining_room";
  if (/garage/i.test(s)) return "garage";
  if (/basement/i.test(s)) return "basement";
  if (/foyer|entry/i.test(s)) return "foyer";
  return null;
}

function normalizeDiscoveredCast(raw, roomOverrides = {}) {
  const txt = raw.txt || {};
  const fn = String(txt.fn || raw.instanceName || raw.ip).trim();
  const md = String(txt.md || "Google Cast").trim();
  const isGroup = /group/i.test(md) || (Number(raw.port) || 8009) !== 8009;
  const id = slugifyCastId(fn, isGroup);
  const roomId = (roomOverrides && roomOverrides[id]) || inferCastRoomId(fn, isGroup, roomOverrides);

  return {
    id,
    label: fn,
    name: fn,
    subtitle: isGroup ? `Cast Group · ${raw.ip}:${raw.port}` : `${md} · ${raw.ip}:${raw.port}`,
    group: isGroup ? "cast-group" : "cast",
    kind: "cast",
    platform: "cast",
    isGroup,
    model: md,
    castUuid: txt.id || null,
    host: raw.ip,
    lanIp: raw.ip,
    port: Number(raw.port) || 8009,
    roomId,
    runningApp: txt.rs || null,
    capabilitiesRaw: txt.ca || null,
    online: true,
    playerStreamKind: "audio",
    requiresTranscode: false,
    supportsTransport: true,
    supportsVolume: true,
    sortRank: isGroup ? 25 : 30,
  };
}

function getLanIpv4Interfaces() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!Array.isArray(addrs)) continue;
    for (const a of addrs) {
      if (!a || a.family !== "IPv4" || a.internal) continue;
      if (/^(docker|br-|veth|tun|tailscale)/i.test(name)) continue;
      if (/^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(a.address)) {
        out.push(a.address);
      }
    }
  }
  return out;
}

function saveCachedCastDevices(devices, cachePath = DEFAULT_CAST_CACHE_FILE) {
  try {
    const dir = path.dirname(cachePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ updatedAt: new Date().toISOString(), targets: devices }, null, 2) + "\n",
      "utf8"
    );
    fs.renameSync(tmp, cachePath);
  } catch {}
}

function loadCachedCastDevices(cachePath = DEFAULT_CAST_CACHE_FILE) {
  try {
    if (!fs.existsSync(cachePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    return Array.isArray(parsed && parsed.targets) ? parsed.targets : [];
  } catch {
    return [];
  }
}

async function discoverCastDevices({
  timeoutMs = 2800,
  cachePath = DEFAULT_CAST_CACHE_FILE,
  roomOverrides = {},
  persist = true,
} = {}) {
  const foundMap = new Map();
  const query = buildMdnsPtrQuery("_googlecast._tcp.local");
  const lanIps = getLanIpv4Interfaces();

  await new Promise((resolve) => {
    const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
    let closed = false;
    let t1 = null;
    let t2 = null;

    function finish() {
      if (closed) return;
      closed = true;
      if (t1) clearTimeout(t1);
      if (t2) clearTimeout(t2);
      try {
        sock.close();
      } catch {}
      resolve();
    }

    sock.on("message", (msg, rinfo) => {
      const items = parseMdnsPacket(msg, rinfo.address);
      for (const item of items) {
        const key = `${item.ip}:${item.port}`;
        const prev = foundMap.get(key);
        if (!prev) {
          foundMap.set(key, item);
        } else {
          foundMap.set(key, {
            ...prev,
            ...item,
            txt: { ...(prev.txt || {}), ...(item.txt || {}) },
          });
        }
      }
    });

    sock.on("error", () => finish());

    sock.bind(0, () => {
      if (lanIps.length) {
        for (const ip of lanIps) {
          try {
            sock.addMembership(MDNS_ADDR, ip);
          } catch {}
        }
      } else {
        try {
          sock.addMembership(MDNS_ADDR);
        } catch {}
      }

      const sendQuery = () => {
        if (lanIps.length) {
          for (const ip of lanIps) {
            try {
              sock.setMulticastInterface(ip);
              sock.send(query, MDNS_PORT, MDNS_ADDR);
            } catch {}
          }
        } else {
          try {
            sock.send(query, MDNS_PORT, MDNS_ADDR);
          } catch {}
        }
      };

      sendQuery();
      t1 = setTimeout(sendQuery, Math.min(800, Math.floor(timeoutMs / 3)));
      t2 = setTimeout(finish, timeoutMs);
    });
  });

  const deduped = new Map();
  for (const raw of foundMap.values()) {
    const norm = normalizeDiscoveredCast(raw, roomOverrides);
    const existing = deduped.get(norm.id);
    if (!existing) {
      deduped.set(norm.id, norm);
    } else if (!existing.runningApp && norm.runningApp) {
      deduped.set(norm.id, norm);
    }
  }

  const devices = Array.from(deduped.values()).sort(
    (a, b) => (a.sortRank - b.sortRank) || a.label.localeCompare(b.label)
  );
  if (persist && devices.length > 0 && cachePath) {
    saveCachedCastDevices(devices, cachePath);
  }
  return devices;
}

module.exports = {
  DEFAULT_CAST_CACHE_FILE,
  buildMdnsPtrQuery,
  parseMdnsPacket,
  slugifyCastId,
  inferCastRoomId,
  normalizeDiscoveredCast,
  discoverCastDevices,
  loadCachedCastDevices,
  saveCachedCastDevices,
};

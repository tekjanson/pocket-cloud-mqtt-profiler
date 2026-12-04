"use strict";

function encodeRemainingLength(len) {
  const bytes = [];
  let x = Math.max(0, Number(len) || 0);
  do {
    let encoded = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) encoded |= 128;
    bytes.push(encoded);
  } while (x > 0);
  return Buffer.from(bytes);
}

function encodeMqttString(str) {
  const buf = Buffer.from(String(str === undefined || str === null ? "" : str), "utf8");
  const len = Buffer.allocUnsafe(2);
  len.writeUInt16BE(buf.length, 0);
  return Buffer.concat([len, buf]);
}

function buildConnectPacket(clientId, optsOrKeepAlive = 30) {
  let keepAliveSec = 30;
  let cleanSession = true;
  let will = null;

  if (typeof optsOrKeepAlive === "number") {
    keepAliveSec = optsOrKeepAlive;
  } else if (optsOrKeepAlive && typeof optsOrKeepAlive === "object") {
    if (typeof optsOrKeepAlive.keepAliveSec === "number") keepAliveSec = optsOrKeepAlive.keepAliveSec;
    if (typeof optsOrKeepAlive.cleanSession === "boolean") cleanSession = optsOrKeepAlive.cleanSession;
    if (optsOrKeepAlive.will && optsOrKeepAlive.will.topic) will = optsOrKeepAlive.will;
  }

  let connectFlags = cleanSession ? 0x02 : 0x00;
  const payloadParts = [encodeMqttString(clientId)];

  if (will) {
    const willQos = Number(will.qos) === 1 ? 1 : 0;
    const willRetain = Boolean(will.retain);
    connectFlags |= 0x04;
    connectFlags |= (willQos & 0x03) << 3;
    if (willRetain) connectFlags |= 0x20;
    const willMsg =
      typeof will.message === "string"
        ? will.message
        : will.message === undefined || will.message === null
          ? ""
          : JSON.stringify(will.message);
    payloadParts.push(encodeMqttString(will.topic), encodeMqttString(willMsg));
  }

  const proto = encodeMqttString("MQTT");
  const vh = Buffer.concat([
    proto,
    Buffer.from([0x04, connectFlags, (keepAliveSec >> 8) & 0xff, keepAliveSec & 0xff]),
  ]);
  const pl = Buffer.concat(payloadParts);
  const rem = encodeRemainingLength(vh.length + pl.length);
  return Buffer.concat([Buffer.from([0x10]), rem, vh, pl]);
}

function buildSubscribePacket(packetId, topics) {
  const pid = Buffer.allocUnsafe(2);
  pid.writeUInt16BE(packetId & 0xffff, 0);
  const parts = [pid];
  const list = Array.isArray(topics) ? topics : [topics];
  for (const entry of list) {
    const topic = typeof entry === "string" ? entry : entry && entry.topic;
    const qos = typeof entry === "object" && entry && Number(entry.qos) === 1 ? 1 : 0;
    if (!topic) continue;
    parts.push(encodeMqttString(topic), Buffer.from([qos]));
  }
  const pl = Buffer.concat(parts);
  const rem = encodeRemainingLength(pl.length);
  return Buffer.concat([Buffer.from([0x82]), rem, pl]);
}

function buildUnsubscribePacket(packetId, topics) {
  const pid = Buffer.allocUnsafe(2);
  pid.writeUInt16BE(packetId & 0xffff, 0);
  const parts = [pid];
  const list = Array.isArray(topics) ? topics : [topics];
  for (const entry of list) {
    const topic = typeof entry === "string" ? entry : entry && entry.topic;
    if (!topic) continue;
    parts.push(encodeMqttString(topic));
  }
  const pl = Buffer.concat(parts);
  const rem = encodeRemainingLength(pl.length);
  return Buffer.concat([Buffer.from([0xa2]), rem, pl]);
}

function buildPublishPacket(topic, message, opts = {}) {
  const retain = Boolean(opts && opts.retain);
  const qos = opts && Number(opts.qos) === 1 ? 1 : 0;
  const packetId = opts && opts.packetId ? Number(opts.packetId) & 0xffff : 1;

  const tb = encodeMqttString(topic);
  let mb;
  if (Buffer.isBuffer(message)) {
    mb = message;
  } else if (message === undefined || message === null) {
    mb = Buffer.alloc(0);
  } else if (typeof message === "string") {
    mb = Buffer.from(message, "utf8");
  } else {
    mb = Buffer.from(JSON.stringify(message), "utf8");
  }

  const parts = [tb];
  if (qos > 0) {
    const pid = Buffer.allocUnsafe(2);
    pid.writeUInt16BE(packetId || 1, 0);
    parts.push(pid);
  }
  parts.push(mb);

  const pl = Buffer.concat(parts);
  const rem = encodeRemainingLength(pl.length);
  const header = 0x30 | ((qos & 0x03) << 1) | (retain ? 0x01 : 0x00);
  return Buffer.concat([Buffer.from([header]), rem, pl]);
}

function buildPubackPacket(packetId) {
  const buf = Buffer.allocUnsafe(4);
  buf[0] = 0x40;
  buf[1] = 0x02;
  buf.writeUInt16BE(packetId & 0xffff, 2);
  return buf;
}

function buildPingreqPacket() {
  return Buffer.from([0xc0, 0x00]);
}

function buildDisconnectPacket() {
  return Buffer.from([0xe0, 0x00]);
}

function parsePacketsFromBuffer(rxBuf) {
  const packets = [];
  let offset = 0;
  while (rxBuf.length - offset >= 2) {
    const headerByte = rxBuf[offset];
    const type = headerByte >> 4;
    const flags = headerByte & 0x0f;

    let mul = 1;
    let remLen = 0;
    let idx = offset + 1;
    let complete = false;
    while (idx < rxBuf.length) {
      const b = rxBuf[idx++];
      remLen += (b & 127) * mul;
      mul *= 128;
      if ((b & 128) === 0) {
        complete = true;
        break;
      }
      if (idx - offset > 5) {
        return { packets, remainder: Buffer.alloc(0), error: "Malformed MQTT remaining length" };
      }
    }
    if (!complete || rxBuf.length < idx + remLen) break;

    const payload = rxBuf.subarray(idx, idx + remLen);
    offset = idx + remLen;

    if (type === 2 && payload.length >= 2) {
      packets.push({ type: "connack", sessionPresent: Boolean(payload[0] & 0x01), returnCode: payload[1] });
    } else if (type === 3 && payload.length >= 2) {
      const qos = (flags & 0x06) >> 1;
      const retain = Boolean(flags & 0x01);
      const dup = Boolean(flags & 0x08);
      const tlen = payload.readUInt16BE(0);
      if (2 + tlen <= payload.length) {
        const topic = payload.subarray(2, 2 + tlen).toString("utf8");
        let pOff = 2 + tlen;
        let packetId = null;
        if (qos > 0) {
          if (pOff + 2 > payload.length) continue;
          packetId = payload.readUInt16BE(pOff);
          pOff += 2;
        }
        const msgSlice = payload.subarray(pOff);
        packets.push({
          type: "publish",
          qos,
          retain,
          dup,
          packetId,
          topic,
          payloadBytes: msgSlice.length,
          message: msgSlice.toString("utf8"),
        });
      }
    } else if (type === 4 && payload.length >= 2) {
      packets.push({ type: "puback", packetId: payload.readUInt16BE(0) });
    } else if (type === 9) {
      packets.push({ type: "suback", packetId: payload.length >= 2 ? payload.readUInt16BE(0) : null });
    } else if (type === 11) {
      packets.push({ type: "unsuback", packetId: payload.length >= 2 ? payload.readUInt16BE(0) : null });
    } else if (type === 13) {
      packets.push({ type: "pingresp" });
    }
  }
  return {
    packets,
    remainder: offset > 0 ? Buffer.from(rxBuf.subarray(offset)) : rxBuf,
    error: null,
  };
}

function matchTopic(filter, topic) {
  const fStr = String(filter || "");
  const tStr = String(topic || "");
  if (!fStr || !tStr) return false;

  // MQTT spec: wildcard filters starting with + or # must not match $SYS / $-prefixed topics
  if (tStr.charCodeAt(0) === 36 && fStr.charCodeAt(0) !== 36) {
    return false;
  }
  if (fStr === tStr) return true;

  const fParts = fStr.split("/");
  const tParts = tStr.split("/");

  for (let i = 0; i < fParts.length; i += 1) {
    const f = fParts[i];
    if (f === "#") {
      return i === fParts.length - 1;
    }
    if (i >= tParts.length) {
      return false;
    }
    if (f !== "+" && f !== tParts[i]) {
      return false;
    }
  }
  return fParts.length === tParts.length;
}

module.exports = {
  encodeRemainingLength,
  encodeMqttString,
  buildConnectPacket,
  buildSubscribePacket,
  buildUnsubscribePacket,
  buildPublishPacket,
  buildPubackPacket,
  buildPingreqPacket,
  buildDisconnectPacket,
  parsePacketsFromBuffer,
  matchTopic,
};

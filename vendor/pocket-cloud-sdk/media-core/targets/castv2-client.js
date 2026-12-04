"use strict";

const tls = require("tls");

const DEFAULT_MEDIA_RECEIVER = "CC1AD845";
const NS_CONNECTION = "urn:x-cast:com.google.cast.tp.connection";
const NS_HEARTBEAT = "urn:x-cast:com.google.cast.tp.heartbeat";
const NS_RECEIVER = "urn:x-cast:com.google.cast.receiver";
const NS_MEDIA = "urn:x-cast:com.google.cast.media";

function encodeVarint(val) {
  const out = [];
  let n = val >>> 0;
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  return Buffer.from(out);
}

function encodeFieldVarint(field, val) {
  return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(val)]);
}

function encodeFieldBytes(field, buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), "utf8");
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(b.length), b]);
}

function decodeVarint(buf, off) {
  let val = 0;
  let shift = 0;
  while (off < buf.length) {
    const b = buf[off++];
    val |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return [val >>> 0, off];
}

function encodeCastMessage({
  sourceId = "sender-0",
  destinationId = "receiver-0",
  namespace,
  payload,
  payloadType = 0,
} = {}) {
  if (!namespace) throw new Error("Missing CastMessage namespace");
  const parts = [
    encodeFieldVarint(1, 0),
    encodeFieldBytes(2, sourceId),
    encodeFieldBytes(3, destinationId),
    encodeFieldBytes(4, namespace),
    encodeFieldVarint(5, payloadType),
  ];
  if (payloadType === 1 && Buffer.isBuffer(payload)) {
    parts.push(encodeFieldBytes(7, payload));
  } else {
    const str = typeof payload === "string" ? payload : JSON.stringify(payload || {});
    parts.push(encodeFieldBytes(6, str));
  }
  const body = Buffer.concat(parts);
  const hdr = Buffer.alloc(4);
  hdr.writeUInt32BE(body.length, 0);
  return Buffer.concat([hdr, body]);
}

function decodeCastMessage(buf) {
  let off = 0;
  const msg = {
    protocolVersion: 0,
    sourceId: "",
    destinationId: "",
    namespace: "",
    payloadType: 0,
    payloadUtf8: "",
    payloadBinary: null,
  };
  while (off < buf.length) {
    let tag;
    [tag, off] = decodeVarint(buf, off);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === 0) {
      let v;
      [v, off] = decodeVarint(buf, off);
      if (field === 1) msg.protocolVersion = v;
      else if (field === 5) msg.payloadType = v;
    } else if (wire === 2) {
      let len;
      [len, off] = decodeVarint(buf, off);
      if (off + len > buf.length) break;
      const slice = buf.slice(off, off + len);
      off += len;
      if (field === 2) msg.sourceId = slice.toString("utf8");
      else if (field === 3) msg.destinationId = slice.toString("utf8");
      else if (field === 4) msg.namespace = slice.toString("utf8");
      else if (field === 6) msg.payloadUtf8 = slice.toString("utf8");
      else if (field === 7) msg.payloadBinary = slice;
    } else if (wire === 1) {
      off += 8;
    } else if (wire === 5) {
      off += 4;
    } else {
      break;
    }
  }
  return msg;
}

async function withCastConnection(host, port = 8009, fn, { timeoutMs = 6500, sourceId = "sender-0" } = {}) {
  if (!host) throw new Error("Missing Cast host");
  const targetPort = Number(port) || 8009;

  return new Promise((resolve, reject) => {
    let settled = false;
    let reqSeq = 1;
    let rx = Buffer.alloc(0);
    const waiters = new Map();
    const listeners = new Set();
    const connectedDests = new Set();

    const sock = tls.connect({ host, port: targetPort, rejectUnauthorized: false });

    const overallTimer = setTimeout(() => {
      cleanup(new Error(`Cast timeout (${timeoutMs}ms) talking to ${host}:${targetPort}`));
    }, timeoutMs);
    if (typeof overallTimer.unref === "function") overallTimer.unref();

    function cleanup(err, result) {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      for (const w of waiters.values()) {
        clearTimeout(w.timer);
        w.reject(err || new Error("Cast connection closed"));
      }
      waiters.clear();
      listeners.clear();
      if (!sock.destroyed) {
        try {
          for (const dest of connectedDests) {
            sock.write(encodeCastMessage({ sourceId, destinationId: dest, namespace: NS_CONNECTION, payload: { type: "CLOSE" } }));
          }
        } catch {}
        try {
          sock.destroy();
        } catch {}
      }
      if (err) reject(err);
      else resolve(result);
    }

    function send(namespace, destinationId, payload) {
      if (sock.destroyed) throw new Error("Cast socket closed");
      sock.write(encodeCastMessage({ sourceId, destinationId, namespace, payload }));
    }

    function connectDest(destinationId = "receiver-0") {
      if (connectedDests.has(destinationId)) return;
      connectedDests.add(destinationId);
      send(NS_CONNECTION, destinationId, { type: "CONNECT" });
    }

    function request(namespace, destinationId, payload, { waitType = null, reqTimeoutMs = 4500 } = {}) {
      connectDest(destinationId);
      const requestId = reqSeq++;
      const msg = { ...payload, requestId };
      return new Promise((resReq, rejReq) => {
        const t = setTimeout(() => {
          waiters.delete(requestId);
          rejReq(new Error(`Cast request ${payload.type || namespace} timed out`));
        }, reqTimeoutMs);
        if (typeof t.unref === "function") t.unref();
        waiters.set(requestId, { resolve: resReq, reject: rejReq, timer: t, waitType });
        try {
          send(namespace, destinationId, msg);
        } catch (err) {
          clearTimeout(t);
          waiters.delete(requestId);
          rejReq(err);
        }
      });
    }

    function waitForMessage(predicate, reqTimeoutMs = 5000) {
      return new Promise((resWait, rejWait) => {
        const entry = { predicate, resolve: null, timer: null };
        entry.timer = setTimeout(() => {
          listeners.delete(entry);
          rejWait(new Error("Timed out waiting for Cast state update"));
        }, reqTimeoutMs);
        if (typeof entry.timer.unref === "function") entry.timer.unref();
        entry.resolve = (val) => {
          clearTimeout(entry.timer);
          listeners.delete(entry);
          resWait(val);
        };
        listeners.add(entry);
      });
    }

    sock.on("data", (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      while (rx.length >= 4) {
        const len = rx.readUInt32BE(0);
        if (len <= 0 || len > 1024 * 1024) {
          cleanup(new Error(`Invalid Cast frame size ${len}`));
          return;
        }
        if (rx.length < 4 + len) break;
        const frame = rx.slice(4, 4 + len);
        rx = rx.slice(4 + len);
        let decoded;
        try {
          decoded = decodeCastMessage(frame);
        } catch {
          continue;
        }
        let data = null;
        if (decoded.payloadUtf8) {
          try {
            data = JSON.parse(decoded.payloadUtf8);
          } catch {
            data = { raw: decoded.payloadUtf8 };
          }
        }
        if (decoded.namespace === NS_HEARTBEAT && data && data.type === "PING") {
          try {
            send(NS_HEARTBEAT, decoded.sourceId || "receiver-0", { type: "PONG" });
          } catch {}
          continue;
        }
        if (data && typeof data.requestId === "number" && waiters.has(data.requestId)) {
          const w = waiters.get(data.requestId);
          if (!w.waitType || data.type === w.waitType || data.type === "LOAD_FAILED" || data.type === "INVALID_REQUEST" || data.type === "LAUNCH_ERROR") {
            waiters.delete(data.requestId);
            clearTimeout(w.timer);
            if (data.type === "LOAD_FAILED" || data.type === "INVALID_REQUEST" || data.type === "LAUNCH_ERROR") {
              w.reject(new Error(data.reason || data.type));
            } else {
              w.resolve({ msg: decoded, data });
            }
          }
        }
        for (const l of Array.from(listeners)) {
          try {
            if (l.predicate(decoded, data)) {
              l.resolve({ msg: decoded, data });
            }
          } catch {}
        }
      }
    });

    sock.on("error", (err) => cleanup(err));
    sock.on("close", () => {
      if (!settled) cleanup(new Error("Cast connection closed unexpectedly"));
    });

    sock.on("secureConnect", async () => {
      try {
        connectDest("receiver-0");
        const out = await fn({ send, connectDest, request, waitForMessage });
        cleanup(null, out);
      } catch (err) {
        cleanup(err);
      }
    });
  });
}

function normalizeReceiverStatus(data) {
  const st = (data && data.status) || {};
  const vol = st.volume || {};
  const apps = Array.isArray(st.applications) ? st.applications : [];
  return {
    volume: {
      level: typeof vol.level === "number" ? Math.max(0, Math.min(1, vol.level)) : null,
      percent: typeof vol.level === "number" ? Math.round(Math.max(0, Math.min(1, vol.level)) * 100) : null,
      muted: Boolean(vol.muted),
      stepInterval: typeof vol.stepInterval === "number" ? vol.stepInterval : 0.05,
    },
    applications: apps.map((a) => ({
      appId: a.appId || null,
      displayName: a.displayName || null,
      sessionId: a.sessionId || null,
      transportId: a.transportId || null,
      statusText: a.statusText || "",
      isIdleScreen: Boolean(a.isIdleScreen),
    })),
    raw: st,
  };
}

async function getReceiverStatus(host, port = 8009, opts = {}) {
  return withCastConnection(
    host,
    port,
    async ({ request }) => {
      const { data } = await request(NS_RECEIVER, "receiver-0", { type: "GET_STATUS" }, { waitType: "RECEIVER_STATUS" });
      return normalizeReceiverStatus(data);
    },
    opts
  );
}

async function getMediaStatus(host, port = 8009, opts = {}) {
  return withCastConnection(
    host,
    port,
    async ({ request }) => {
      const recRes = await request(NS_RECEIVER, "receiver-0", { type: "GET_STATUS" }, { waitType: "RECEIVER_STATUS" });
      const receiver = normalizeReceiverStatus(recRes.data);
      const activeApp = receiver.applications.find((a) => a.transportId && !a.isIdleScreen) || receiver.applications[0] || null;
      if (!activeApp || !activeApp.transportId) {
        return {
          receiver,
          app: activeApp,
          mediaSessionId: null,
          playerState: "IDLE",
          idleReason: null,
          currentTime: 0,
          duration: 0,
          title: null,
          subtitle: null,
          artworkUrl: null,
          contentId: null,
          contentType: null,
          volume: receiver.volume.percent,
          muted: receiver.volume.muted,
        };
      }
      let mediaItem = null;
      try {
        const medRes = await request(NS_MEDIA, activeApp.transportId, { type: "GET_STATUS" }, { waitType: "MEDIA_STATUS", reqTimeoutMs: 2800 });
        mediaItem = Array.isArray(medRes.data && medRes.data.status) ? medRes.data.status[0] || null : null;
      } catch {}

      const mediaObj = (mediaItem && mediaItem.media) || {};
      const meta = mediaObj.metadata || {};
      const img = Array.isArray(meta.images) && meta.images[0] ? meta.images[0].url : null;

      return {
        receiver,
        app: activeApp,
        mediaSessionId: mediaItem ? mediaItem.mediaSessionId : null,
        playerState: mediaItem ? mediaItem.playerState || "IDLE" : "IDLE",
        idleReason: mediaItem ? mediaItem.idleReason || null : null,
        currentTime: mediaItem && typeof mediaItem.currentTime === "number" ? mediaItem.currentTime : 0,
        duration: typeof mediaObj.duration === "number" ? mediaObj.duration : 0,
        title: meta.title || activeApp.statusText || activeApp.displayName || null,
        subtitle: meta.artist || meta.subtitle || null,
        artworkUrl: img || null,
        contentId: mediaObj.contentId || null,
        contentType: mediaObj.contentType || null,
        volume: receiver.volume.percent,
        muted: receiver.volume.muted,
      };
    },
    opts
  );
}

async function setVolume(host, port = 8009, { level = null, muted = null } = {}, opts = {}) {
  const volPayload = {};
  if (typeof level === "number" && Number.isFinite(level)) {
    volPayload.level = Math.max(0, Math.min(1, level));
  }
  if (typeof muted === "boolean") {
    volPayload.muted = muted;
  }
  if (!Object.keys(volPayload).length) {
    throw new Error("setVolume requires level or muted");
  }
  return withCastConnection(
    host,
    port,
    async ({ request }) => {
      const { data } = await request(NS_RECEIVER, "receiver-0", { type: "SET_VOLUME", volume: volPayload }, { waitType: "RECEIVER_STATUS" });
      return normalizeReceiverStatus(data);
    },
    opts
  );
}

async function stopReceiver(host, port = 8009, sessionId = null, opts = {}) {
  return withCastConnection(
    host,
    port,
    async ({ request }) => {
      let sid = sessionId;
      if (!sid) {
        const recRes = await request(NS_RECEIVER, "receiver-0", { type: "GET_STATUS" }, { waitType: "RECEIVER_STATUS" });
        const rec = normalizeReceiverStatus(recRes.data);
        const app = rec.applications.find((a) => !a.isIdleScreen) || rec.applications[0];
        sid = app ? app.sessionId : null;
      }
      if (!sid) return { stopped: false, reason: "no_active_app" };
      const { data } = await request(NS_RECEIVER, "receiver-0", { type: "STOP", sessionId: sid }, { waitType: "RECEIVER_STATUS" });
      return { stopped: true, receiver: normalizeReceiverStatus(data) };
    },
    opts
  );
}

async function loadMedia(
  host,
  port = 8009,
  {
    contentId,
    contentType = "audio/mpeg",
    streamType = "BUFFERED",
    title = "Pocket Cloud Audio",
    subtitle = "Pocket Cloud",
    artworkUrl = null,
    currentTime = 0,
    autoplay = true,
    volume = null,
    appId = DEFAULT_MEDIA_RECEIVER,
  } = {},
  opts = {}
) {
  if (!contentId) throw new Error("Missing contentId for Cast loadMedia");
  return withCastConnection(
    host,
    port,
    async ({ request, waitForMessage }) => {
      if (typeof volume === "number" && Number.isFinite(volume)) {
        const level = volume > 1 ? Math.max(0, Math.min(1, volume / 100)) : Math.max(0, Math.min(1, volume));
        await request(NS_RECEIVER, "receiver-0", { type: "SET_VOLUME", volume: { level, muted: false } }, { waitType: "RECEIVER_STATUS" }).catch(() => {});
      }

      const recRes = await request(NS_RECEIVER, "receiver-0", { type: "GET_STATUS" }, { waitType: "RECEIVER_STATUS" });
      let rec = normalizeReceiverStatus(recRes.data);
      let app = rec.applications.find((a) => a.appId === appId && a.transportId);

      if (!app) {
        const waitLaunch = waitForMessage((decoded, data) => {
          if (decoded.namespace !== NS_RECEIVER || !data || data.type !== "RECEIVER_STATUS") return false;
          const norm = normalizeReceiverStatus(data);
          return norm.applications.some((a) => a.appId === appId && a.transportId);
        }, 8000);
        const launchRes = await request(NS_RECEIVER, "receiver-0", { type: "LAUNCH", appId }, { waitType: "RECEIVER_STATUS", reqTimeoutMs: 7500 });
        rec = normalizeReceiverStatus(launchRes.data);
        app = rec.applications.find((a) => a.appId === appId && a.transportId);
        if (!app) {
          const awaited = await waitLaunch;
          rec = normalizeReceiverStatus(awaited.data);
          app = rec.applications.find((a) => a.appId === appId && a.transportId);
        } else {
          waitLaunch.catch(() => {});
        }
      }

      if (!app || !app.transportId) {
        throw new Error(`Cast app ${appId} failed to expose transportId`);
      }

      const metadata = {
        metadataType: 3,
        title: String(title || "Pocket Cloud Audio"),
        artist: String(subtitle || "Pocket Cloud"),
      };
      if (artworkUrl) {
        metadata.images = [{ url: String(artworkUrl) }];
      }

      const loadPayload = {
        type: "LOAD",
        autoplay: autoplay !== false,
        currentTime: Math.max(0, Number(currentTime) || 0),
        media: {
          contentId: String(contentId),
          streamType: streamType === "LIVE" ? "LIVE" : "BUFFERED",
          contentType: String(contentType || "audio/mpeg"),
          metadata,
        },
      };

      const medRes = await request(NS_MEDIA, app.transportId, loadPayload, { waitType: "MEDIA_STATUS", reqTimeoutMs: 8500 });
      const item = Array.isArray(medRes.data && medRes.data.status) ? medRes.data.status[0] || {} : {};
      return {
        ok: true,
        appId,
        sessionId: app.sessionId,
        transportId: app.transportId,
        mediaSessionId: item.mediaSessionId || null,
        playerState: item.playerState || "BUFFERING",
      };
    },
    { timeoutMs: opts.timeoutMs || 12000, sourceId: opts.sourceId }
  );
}

async function mediaCommand(host, port = 8009, command, params = {}, opts = {}) {
  const cmd = String(command || "").toUpperCase();
  if (!["PLAY", "PAUSE", "STOP", "SEEK"].includes(cmd)) {
    throw new Error(`Unsupported Cast media command '${command}'`);
  }
  return withCastConnection(
    host,
    port,
    async ({ request }) => {
      const recRes = await request(NS_RECEIVER, "receiver-0", { type: "GET_STATUS" }, { waitType: "RECEIVER_STATUS" });
      const rec = normalizeReceiverStatus(recRes.data);
      const app = rec.applications.find((a) => a.transportId && !a.isIdleScreen) || rec.applications.find((a) => a.transportId);
      if (!app || !app.transportId) {
        if (cmd === "STOP") {
          const anyApp = rec.applications[0];
          if (anyApp && anyApp.sessionId) {
            await request(NS_RECEIVER, "receiver-0", { type: "STOP", sessionId: anyApp.sessionId }, { waitType: "RECEIVER_STATUS" });
          }
          return { ok: true, command: cmd, stoppedReceiver: true };
        }
        throw new Error("No active Cast media application");
      }

      let mediaSessionId = params.mediaSessionId || null;
      if (!mediaSessionId) {
        try {
          const medRes = await request(NS_MEDIA, app.transportId, { type: "GET_STATUS" }, { waitType: "MEDIA_STATUS", reqTimeoutMs: 3000 });
          const item = Array.isArray(medRes.data && medRes.data.status) ? medRes.data.status[0] : null;
          if (item) mediaSessionId = item.mediaSessionId;
        } catch {}
      }

      if (!mediaSessionId) {
        if (cmd === "STOP") {
          await request(NS_RECEIVER, "receiver-0", { type: "STOP", sessionId: app.sessionId }, { waitType: "RECEIVER_STATUS" });
          return { ok: true, command: cmd, stoppedReceiver: true };
        }
        throw new Error("No active Cast mediaSessionId");
      }

      const payload = { type: cmd, mediaSessionId };
      if (cmd === "SEEK") {
        payload.currentTime = Math.max(0, Number(params.currentTime || 0));
      }

      const res = await request(NS_MEDIA, app.transportId, payload, { waitType: "MEDIA_STATUS", reqTimeoutMs: 4500 });
      const item = Array.isArray(res.data && res.data.status) ? res.data.status[0] || {} : {};
      return {
        ok: true,
        command: cmd,
        mediaSessionId,
        playerState: item.playerState || null,
        currentTime: typeof item.currentTime === "number" ? item.currentTime : null,
      };
    },
    opts
  );
}

module.exports = {
  DEFAULT_MEDIA_RECEIVER,
  NS_CONNECTION,
  NS_HEARTBEAT,
  NS_RECEIVER,
  NS_MEDIA,
  encodeCastMessage,
  decodeCastMessage,
  withCastConnection,
  getReceiverStatus,
  getMediaStatus,
  setVolume,
  stopReceiver,
  loadMedia,
  mediaCommand,
};

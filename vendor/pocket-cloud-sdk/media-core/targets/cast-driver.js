"use strict";

const castv2 = require("./castv2-client");
const { secToHms } = require("../media-model");

function inferAudioContentType(streamUrl = "", media = {}) {
  const explicit = media && media.metadata && media.metadata.contentType;
  if (explicit) return explicit;
  const clean = String(streamUrl || "").split("?")[0].toLowerCase();
  if (clean.endsWith(".wav") || clean.includes("/stream/tone/") || clean.includes("/stream/clip/")) return "audio/wav";
  if (clean.endsWith(".flac")) return "audio/flac";
  if (clean.endsWith(".ogg") || clean.endsWith(".opus")) return "audio/ogg";
  if (clean.endsWith(".m4a") || clean.endsWith(".aac")) return "audio/mp4";
  if (clean.endsWith(".m3u8")) return "application/x-mpegURL";
  if (clean.endsWith(".mp4")) return "video/mp4";
  return "audio/mpeg";
}

function resolveHostPort(target) {
  const host = target.host || target.lanIp || (target._node && target._node.lanIp);
  const port = Number(target.port || (target._node && target._node.port) || 8009) || 8009;
  if (!host) throw new Error(`Cast target '${target.id}' has no LAN IP`);
  return { host, port };
}

async function play(target, { streamUrl, media = {}, startAtSec = 0, volume = null, contentType = null, streamType = null } = {}) {
  const { host, port } = resolveHostPort(target);
  const resolvedType = contentType || inferAudioContentType(streamUrl, media);
  const resolvedStreamType =
    streamType ||
    (media && media.sourceKind === "live" ? "LIVE" : "BUFFERED");
  const startPos = media && media.timelineOwner !== "source" && startAtSec > 1 ? Number(startAtSec) : 0;

  const res = await castv2.loadMedia(host, port, {
    contentId: streamUrl,
    contentType: resolvedType,
    streamType: resolvedStreamType,
    title: (media && media.title) || "Pocket Cloud Audio",
    subtitle: (media && media.subtitle) || "Pocket Cloud",
    artworkUrl: (media && media.artworkUrl) || null,
    currentTime: startPos,
    autoplay: true,
    volume: typeof volume === "number" ? volume : null,
  });

  return { ok: true, launchMode: "castv2", ...res };
}

async function pause(target) {
  const { host, port } = resolveHostPort(target);
  const res = await castv2.mediaCommand(host, port, "PAUSE");
  return { ok: true, action: "pause", ...res };
}

async function resume(target) {
  const { host, port } = resolveHostPort(target);
  const res = await castv2.mediaCommand(host, port, "PLAY");
  return { ok: true, action: "resume", ...res };
}

async function stop(target) {
  const { host, port } = resolveHostPort(target);
  const res = await castv2.mediaCommand(host, port, "STOP");
  return { ok: true, action: "stop", ...res };
}

async function seek(target, params = {}) {
  const { host, port } = resolveHostPort(target);
  let targetSec = 0;
  if (params.positionSec !== undefined && params.positionSec !== null && params.positionSec !== "") {
    targetSec = Math.max(0, Number(params.positionSec) || 0);
  } else {
    const cur = await getStatus(target).catch(() => ({ positionSec: 0 }));
    const delta = Number(params.seconds !== undefined ? params.seconds : params.deltaSec || 30);
    targetSec = Math.max(0, (cur.positionSec || 0) + delta);
  }
  const res = await castv2.mediaCommand(host, port, "SEEK", { currentTime: targetSec });
  return { ok: true, action: "seek", positionSec: targetSec, ...res };
}

async function setVolume(target, params = {}) {
  const { host, port } = resolveHostPort(target);
  const volPct = Math.max(0, Math.min(100, Math.round(Number(params.volume !== undefined ? params.volume : params.level * 100) || 0)));
  const rec = await castv2.setVolume(host, port, { level: volPct / 100, muted: false });
  return { ok: true, action: "volume", volume: rec.volume.percent !== null ? rec.volume.percent : volPct, muted: rec.volume.muted };
}

async function setMute(target, params = {}) {
  const { host, port } = resolveHostPort(target);
  const muted = Boolean(params.muted);
  const rec = await castv2.setVolume(host, port, { muted });
  return { ok: true, action: "mute", muted: rec.volume.muted, volume: rec.volume.percent };
}

async function getStatus(target) {
  const { host, port } = resolveHostPort(target);
  const st = await castv2.getMediaStatus(host, port);
  const posSec = Math.max(0, Math.round(st.currentTime || 0));
  const durSec = Math.max(0, Math.round(st.duration || 0));
  const playerState = st.playerState || "IDLE";
  const isPlayingState = playerState === "PLAYING" || playerState === "BUFFERING" || playerState === "PAUSED";

  return {
    playing: isPlayingState,
    paused: playerState === "PAUSED",
    buffering: playerState === "BUFFERING",
    playerState,
    idleReason: st.idleReason || null,
    targetId: target.id,
    targetLabel: target.label,
    targetKind: "cast",
    speed: playerState === "PAUSED" ? 0 : isPlayingState ? 1 : 0,
    positionSec: posSec,
    durationSec: durSec,
    time: secToHms(posSec),
    totalTime: durSec > 0 ? secToHms(durSec) : null,
    volume: typeof st.volume === "number" ? st.volume : 50,
    muted: Boolean(st.muted),
    app: st.app || null,
    title: st.title || null,
    subtitle: st.subtitle || null,
    file: st.contentId || null,
  };
}

async function announce(target, { streamUrl, contentType = "audio/wav", title = "Announcement", subtitle = "Pocket Cloud Intercom", volume = null, durationSec = 5, restoreVolume = true } = {}) {
  const { host, port } = resolveHostPort(target);
  let prevVol = null;
  if (restoreVolume && typeof volume === "number") {
    try {
      const rec = await castv2.getReceiverStatus(host, port, { timeoutMs: 3000 });
      prevVol = rec.volume;
    } catch {}
  }

  const playRes = await castv2.loadMedia(host, port, {
    contentId: streamUrl,
    contentType,
    streamType: "BUFFERED",
    title,
    subtitle,
    currentTime: 0,
    autoplay: true,
    volume: typeof volume === "number" ? volume : null,
  });

  if (restoreVolume && prevVol && typeof prevVol.level === "number") {
    const waitMs = Math.min(45000, Math.max(2500, Math.round((Number(durationSec) || 4) * 1000) + 1500));
    const timer = setTimeout(() => {
      castv2.setVolume(host, port, { level: prevVol.level, muted: Boolean(prevVol.muted) }).catch(() => {});
    }, waitMs);
    if (typeof timer.unref === "function") timer.unref();
  }

  return { ok: true, action: "announce", ...playRes };
}

module.exports = {
  inferAudioContentType,
  play,
  pause,
  resume,
  stop,
  seek,
  setVolume,
  setMute,
  getStatus,
  announce,
};

"use strict";

const { secToHms } = require("../media-model");
const { execOnNode, httpNodeBridge } = require("./node-rpc");

async function play(target, { streamUrl, media = {}, startAtSec = 0, playerPageUrl = null, volume = 75 } = {}) {
  const node = target._node;
  const mediaTitle = (media && media.title) || "Disc Stream";
  const mediaKind = (media && media.mediaKind) || "video";
  const offsetMs = media && media.timelineOwner !== "source" && startAtSec > 3 ? Math.round(startAtSec * 1000) : 0;

  let usedBridge = false;
  let launchMode = "cluster-bridge";
  try {
    const payload = { url: streamUrl, title: mediaTitle, kind: mediaKind, volume };
    if (offsetMs > 0) payload.startPositionMs = offsetMs;
    const br = await httpNodeBridge(node, "POST", "/media/play", payload, 8000);
    if (br.ok && br.data && br.data.ok) {
      usedBridge = true;
    }
  } catch {}

  if (!usedBridge) {
    const openUrl = (playerPageUrl || streamUrl).replace(/'/g, "'\\''");
    const safeRawUrl = streamUrl.replace(/'/g, "'\\''");
    const mime = mediaKind === "audio" ? "audio/*" : "video/*";
    const r = await execOnNode(
      node,
      `am start -a android.intent.action.VIEW -d '${openUrl}' >/dev/null 2>&1 || am start -a android.intent.action.VIEW -d '${safeRawUrl}' -t '${mime}' >/dev/null 2>&1 || termux-open-url '${openUrl}'`,
      10000
    );
    if (r.exitCode !== 0) {
      throw new Error((r.stderr || r.stdout || "Failed opening stream on Android device").trim());
    }
    launchMode = "android-intent-fallback";
  }

  return { ok: true, launchMode };
}

async function pause(target, params = {}) {
  const body = typeof params.paused === "boolean" ? { paused: params.paused } : {};
  const r = await httpNodeBridge(target._node, "POST", "/media/pause", body);
  if (!r.ok) throw new Error(`Android /media/pause HTTP ${r.status}`);
  return { ok: true, action: "pause", result: r.data };
}

async function resume(target, params = {}) {
  return pause(target, { ...params, paused: false });
}

async function stop(target, { pushPlayerCommand = null } = {}) {
  try {
    await httpNodeBridge(target._node, "POST", "/media/stop", {});
  } catch {}
  if (typeof pushPlayerCommand === "function") {
    pushPlayerCommand(target.id, { type: "stop" });
  }
  return { ok: true, action: "stop" };
}

async function seek(target, params = {}) {
  let posMs = null;
  if (params.positionSec !== undefined && params.positionSec !== null && params.positionSec !== "") {
    posMs = Math.max(0, Math.round(Number(params.positionSec) * 1000));
  } else {
    const cur = await getStatus(target).catch(() => ({ positionSec: 0 }));
    const delta = Number(params.seconds !== undefined ? params.seconds : params.deltaSec || 30);
    posMs = Math.max(0, Math.round(((cur.positionSec || 0) + delta) * 1000));
  }
  const r = await httpNodeBridge(target._node, "POST", "/media/seek", { positionMs: posMs });
  if (!r.ok) throw new Error(`Android /media/seek HTTP ${r.status}`);
  return { ok: true, action: "seek", positionMs: posMs, result: r.data };
}

async function setVolume(target, params = {}) {
  const vol = Math.min(100, Math.max(0, parseInt(params.volume, 10) || 0));
  const r = await httpNodeBridge(target._node, "POST", "/media/volume", { volume: vol });
  if (!r.ok) throw new Error(`Android /media/volume HTTP ${r.status}`);
  return { ok: true, action: "volume", volume: vol };
}

async function getStatus(target) {
  const r = await httpNodeBridge(target._node, "GET", "/media/status", null, 4000);
  if (r.ok && r.data && r.data.ok) {
    const b = r.data;
    const posSec = Math.max(0, Math.round((b.positionMs || 0) / 1000));
    const durSec = b.durationMs > 0 ? Math.round(b.durationMs / 1000) : 0;
    return {
      playing: Boolean(b.playing),
      paused: Boolean(b.paused),
      buffering: Boolean(b.buffering),
      targetId: target.id,
      targetLabel: target.label,
      targetKind: target.kind,
      speed: b.paused ? 0 : 1,
      positionSec: posSec,
      durationSec: durSec,
      time: secToHms(posSec),
      totalTime: durSec > 0 ? secToHms(durSec) : null,
      video: b.videoWidth > 0 ? { codec: "h264", width: b.videoWidth, height: b.videoHeight } : null,
      audio: null,
      volume: typeof b.volume === "number" ? b.volume : 75,
      muted: Boolean(b.muted),
      file: b.url || null,
    };
  }
  throw new Error(`Android /media/status HTTP ${r.status}`);
}

module.exports = {
  play,
  pause,
  resume,
  stop,
  seek,
  setVolume,
  getStatus,
};

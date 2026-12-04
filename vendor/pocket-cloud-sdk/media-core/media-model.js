"use strict";

const crypto = require("crypto");

const DEFAULT_TARGET_ROOMS = {};

function sha1Hex(str) {
  return crypto.createHash("sha1").update(String(str || ""), "utf8").digest("hex");
}

function secToHms(totalSec) {
  const s = Math.max(0, Math.floor(Number(totalSec) || 0));
  const hours = Math.floor(s / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const seconds = s % 60;
  return { hours, minutes, seconds, milliseconds: 0 };
}

function hmsToSec(hms) {
  if (typeof hms === "number" && Number.isFinite(hms)) return Math.max(0, hms);
  if (!hms || typeof hms !== "object") return 0;
  const h = Number(hms.hours || 0);
  const m = Number(hms.minutes || 0);
  const s = Number(hms.seconds || 0);
  const ms = Number(hms.milliseconds || 0);
  return Math.max(0, Math.round(h * 3600 + m * 60 + s + ms / 1000));
}

function formatDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const pad = (n) => (n < 10 ? "0" + n : String(n));
  return `${pad(h)}:${pad(m)}:${pad(rem)}`;
}

function normalizeMediaItem(raw = {}) {
  const mediaKind = raw.mediaKind === "audio" ? "audio" : "video";
  const sourceKind = raw.sourceKind || "file";
  const timelineOwner = raw.timelineOwner === "source" ? "source" : "target";
  const provider = String(raw.provider || "media").trim() || "media";
  const title = String(raw.title || "Media Stream").trim() || "Media Stream";
  const mediaId = String(raw.mediaId || `${provider}:${sha1Hex(title + ":" + (raw.streamUrl || "")).slice(0, 12)}`);
  const containerId = raw.containerId ? String(raw.containerId) : null;
  const trackNumber = raw.trackNumber !== undefined && raw.trackNumber !== null ? Number(raw.trackNumber) : null;
  const durationSec = typeof raw.durationSec === "number" && Number.isFinite(raw.durationSec) && raw.durationSec > 0
    ? Math.round(raw.durationSec)
    : 0;

  return {
    mediaId,
    containerId,
    provider,
    mediaKind,
    sourceKind,
    timelineOwner,
    title,
    subtitle: raw.subtitle ? String(raw.subtitle) : null,
    trackNumber,
    durationSec,
    artworkUrl: raw.artworkUrl || null,
    metadata: raw.metadata && typeof raw.metadata === "object" ? { ...raw.metadata } : {},
  };
}

function createSessionSnapshot(session) {
  if (!session) return null;
  const pos = Math.max(0, Math.round(Number(session.positionSec) || 0));
  const dur = Math.max(0, Math.round(Number(session.durationSec || (session.media && session.media.durationSec) || 0)));
  const progressPct = dur > 0 ? Number(Math.min(100, (pos / dur) * 100).toFixed(1)) : 0;
  return {
    sessionId: session.sessionId,
    ownerInstanceId: session.ownerInstanceId || null,
    provider: session.provider,
    media: session.media,
    targetId: session.targetId,
    targetLabel: session.targetLabel || session.targetId,
    targetKind: session.targetKind || null,
    roomId: session.roomId || null,
    state: session.state || "playing",
    positionSec: pos,
    durationSec: dur,
    progressPct,
    chapter: session.chapter !== undefined ? session.chapter : null,
    chapters: session.chapters !== undefined ? session.chapters : null,
    rate: typeof session.rate === "number" ? session.rate : 1,
    volume: typeof session.volume === "number" ? session.volume : 100,
    muted: Boolean(session.muted),
    clockAnchorMs: session.clockAnchorMs || Date.now(),
    startedAt: session.startedAt || null,
    updatedAt: session.updatedAt || new Date().toISOString(),
    capabilities: session.capabilities || {
      seek: true,
      pause: true,
      chapters: false,
      tracks: false,
      rate: false,
      volume: true,
      quality: false,
      handoff: true,
    },
    streamUrl: session.streamUrl || null,
    playerPageUrl: session.playerPageUrl || null,
    launchMode: session.launchMode || null,
  };
}

module.exports = {
  DEFAULT_TARGET_ROOMS,
  sha1Hex,
  secToHms,
  hmsToSec,
  formatDuration,
  normalizeMediaItem,
  createSessionSnapshot,
};

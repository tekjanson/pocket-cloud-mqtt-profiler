"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { sha1Hex } = require("./media-model");

const DEFAULT_RULES = {
  video: {
    minRecordSec: 15,
    completePct: 92,
    completeRemainingSec: 90,
    rewindCushionSec: 5,
  },
  audioLong: {
    minRecordSec: 10,
    completePct: 95,
    completeRemainingSec: 30,
    rewindCushionSec: 3,
  },
  audioShort: {
    minRecordSec: 10,
    completePct: 95,
    completeRemainingSec: 10,
    rewindCushionSec: 0,
  },
};

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function createProgressStore({
  provider = "media",
  storePath = null,
  bus = null,
  maxEntries = 500,
  minSaveIntervalMs = 15000,
  minSaveDeltaSec = 15,
  rules = {},
} = {}) {
  const home = process.env.HOME || os.homedir();
  const resolvedPath = storePath || path.join(home, ".cluster", "media-progress", `${provider}.json`);
  const mergedRules = {
    video: { ...DEFAULT_RULES.video, ...(rules.video || {}) },
    audioLong: { ...DEFAULT_RULES.audioLong, ...(rules.audioLong || {}) },
    audioShort: { ...DEFAULT_RULES.audioShort, ...(rules.audioShort || {}) },
  };

  const items = new Map(); // mediaId -> record
  const containers = new Map(); // containerId -> record
  const lastPersistedByMedia = new Map(); // mediaId -> { tsMs, positionSec }
  let dirty = false;
  let unsubProgress = null;
  let unsubContainers = null;

  function loadFromDisk() {
    const raw = readJsonSafe(resolvedPath, null);
    if (!raw || typeof raw !== "object") return;
    if (raw.items && typeof raw.items === "object") {
      for (const [k, v] of Object.entries(raw.items)) {
        if (v && typeof v === "object" && v.mediaId) {
          items.set(k, v);
        }
      }
    }
    if (raw.containers && typeof raw.containers === "object") {
      for (const [k, v] of Object.entries(raw.containers)) {
        if (v && typeof v === "object" && v.containerId) {
          containers.set(k, v);
        }
      }
    }
  }

  function trimToCap() {
    if (items.size <= maxEntries) return;
    const sorted = Array.from(items.values()).sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
    items.clear();
    for (const rec of sorted.slice(0, maxEntries)) {
      items.set(rec.mediaId, rec);
    }
  }

  function saveToDisk() {
    trimToCap();
    writeJsonAtomic(resolvedPath, {
      v: 1,
      provider,
      updatedAt: new Date().toISOString(),
      items: Object.fromEntries(items.entries()),
      containers: Object.fromEntries(containers.entries()),
    });
    dirty = false;
  }

  function ruleFor(mediaKind, durationSec) {
    if (mediaKind !== "audio") return mergedRules.video;
    if (durationSec > 0 && durationSec <= 180) return mergedRules.audioShort;
    return mergedRules.audioLong;
  }

  function mergeExternalItem(rec) {
    if (!rec || typeof rec !== "object" || !rec.mediaId) return false;
    const cur = items.get(rec.mediaId);
    if (!cur || (rec.updatedAtMs || 0) > (cur.updatedAtMs || 0)) {
      items.set(rec.mediaId, rec);
      dirty = true;
      return true;
    }
    return false;
  }

  function mergeExternalContainer(rec) {
    if (!rec || typeof rec !== "object" || !rec.containerId) return false;
    const cur = containers.get(rec.containerId);
    if (!cur || (rec.updatedAtMs || 0) > (cur.updatedAtMs || 0)) {
      containers.set(rec.containerId, rec);
      dirty = true;
      return true;
    }
    return false;
  }

  function attachBus(busClient) {
    if (!busClient || typeof busClient.subscribe !== "function") return;
    unsubProgress = busClient.subscribe("pocketcloud/v1/media/progress/+", (msg) => {
      if (!msg.payload) return;
      if (msg.json && msg.json.mediaId) mergeExternalItem(msg.json);
    });
    unsubContainers = busClient.subscribe("pocketcloud/v1/media/containers/+", (msg) => {
      if (!msg.payload) return;
      if (msg.json && msg.json.containerId) mergeExternalContainer(msg.json);
    });
  }

  loadFromDisk();
  if (bus) attachBus(bus);

  function publishRecordToBus(rec, containerRec) {
    if (!bus || typeof bus.setState !== "function") return;
    if (rec && rec.mediaId) {
      bus.setState(`media/progress/${sha1Hex(rec.mediaId)}`, rec, { retain: true, qos: 1 });
    }
    if (containerRec && containerRec.containerId) {
      bus.setState(`media/containers/${sha1Hex(containerRec.containerId)}`, containerRec, { retain: true, qos: 1 });
    }
  }

  function recordProgress(media, opts = {}) {
    if (!media || !media.mediaId) return null;
    const nowMs = Date.now();
    const pos = Math.max(0, Math.round(Number(opts.positionSec) || 0));
    const dur = Math.max(0, Math.round(Number(opts.durationSec || media.durationSec) || 0));
    const rule = ruleFor(media.mediaKind, dur);
    const existing = items.get(media.mediaId) || null;
    const force = Boolean(opts.force);

    const progressPct = dur > 0 ? Number(Math.min(100, (pos / dur) * 100).toFixed(1)) : 0;
    const remaining = dur > 0 ? Math.max(0, dur - pos) : Infinity;
    const completed = Boolean(
      opts.completed ||
        (dur > 0 && (progressPct >= rule.completePct || (pos >= rule.minRecordSec && remaining <= rule.completeRemainingSec)))
    );

    // Don't clobber a deeper saved bookmark with a tiny start position unless forced/completed
    if (!completed && !force && pos < rule.minRecordSec) {
      return existing;
    }

    const nextPlayCount = existing
      ? (opts.newSession ? (existing.playCount || 1) + 1 : existing.playCount || 1)
      : 1;

    const record = {
      mediaId: media.mediaId,
      containerId: media.containerId || (existing && existing.containerId) || null,
      provider: media.provider || provider,
      mediaKind: media.mediaKind || "video",
      sourceKind: media.sourceKind || "file",
      title: media.title || (existing && existing.title) || "Media",
      subtitle: media.subtitle || (existing && existing.subtitle) || null,
      positionSec: pos,
      durationSec: dur || (existing && existing.durationSec) || 0,
      progressPct,
      chapter: opts.chapter !== undefined && opts.chapter !== null ? Number(opts.chapter) : existing ? existing.chapter : null,
      trackNumber: media.trackNumber !== undefined && media.trackNumber !== null ? Number(media.trackNumber) : existing ? existing.trackNumber : null,
      audioLang: opts.audioLang || (media.metadata && media.metadata.audioLang) || (existing && existing.audioLang) || null,
      bitrate: opts.bitrate || (media.metadata && media.metadata.bitrate) || (existing && existing.bitrate) || null,
      lastTargetId: opts.targetId || (existing && existing.lastTargetId) || null,
      lastRoomId: opts.roomId || (existing && existing.lastRoomId) || null,
      completed,
      playCount: nextPlayCount,
      updatedAt: new Date(nowMs).toISOString(),
      updatedAtMs: nowMs,
    };

    items.set(media.mediaId, record);

    let containerRec = null;
    if (record.containerId) {
      containerRec = {
        containerId: record.containerId,
        provider: record.provider,
        mediaKind: record.mediaKind,
        lastMediaId: record.mediaId,
        lastTrackNumber: record.trackNumber,
        title: record.title,
        positionSec: record.positionSec,
        durationSec: record.durationSec,
        progressPct: record.progressPct,
        completed: record.completed,
        lastTargetId: record.lastTargetId,
        updatedAt: record.updatedAt,
        updatedAtMs: nowMs,
      };
      containers.set(record.containerId, containerRec);
    }

    const lastPersisted = lastPersistedByMedia.get(media.mediaId);
    const shouldPersist =
      force ||
      completed ||
      !lastPersisted ||
      nowMs - lastPersisted.tsMs >= minSaveIntervalMs ||
      Math.abs(pos - lastPersisted.positionSec) >= minSaveDeltaSec;

    if (shouldPersist) {
      lastPersistedByMedia.set(media.mediaId, { tsMs: nowMs, positionSec: pos });
      saveToDisk();
      publishRecordToBus(record, containerRec);
    } else {
      dirty = true;
    }

    return record;
  }

  function getProgress(mediaId) {
    if (!mediaId) return null;
    return items.get(mediaId) || null;
  }

  function getContainerProgress(containerId) {
    if (!containerId) return null;
    const c = containers.get(containerId) || null;
    if (!c) return null;
    const itemRec = c.lastMediaId ? items.get(c.lastMediaId) || null : null;
    return { ...c, itemRecord: itemRec };
  }

  function getResumeOffset(mediaId) {
    const rec = getProgress(mediaId);
    if (!rec) return { resumable: false, resumeSec: 0, record: null };
    const rule = ruleFor(rec.mediaKind, rec.durationSec || 0);
    if (rec.completed || rec.positionSec < rule.minRecordSec) {
      return { resumable: false, resumeSec: 0, record: rec };
    }
    const resumeSec = Math.max(0, rec.positionSec - rule.rewindCushionSec);
    return {
      resumable: resumeSec > 0,
      resumeSec,
      record: rec,
    };
  }

  function listRecent({ limit = 30, providerOnly = false, includeCompleted = false } = {}) {
    const arr = [];
    for (const rec of items.values()) {
      if (providerOnly && rec.provider !== provider) continue;
      if (!includeCompleted && rec.completed) continue;
      const rule = ruleFor(rec.mediaKind, rec.durationSec || 0);
      if (!includeCompleted && rec.positionSec < rule.minRecordSec) continue;
      arr.push(rec);
    }
    arr.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
    return arr.slice(0, limit);
  }

  function clearProgress(mediaId) {
    if (!mediaId) return false;
    const existed = items.delete(mediaId);
    lastPersistedByMedia.delete(mediaId);
    for (const [cid, c] of containers.entries()) {
      if (c.lastMediaId === mediaId) {
        containers.delete(cid);
        if (bus && typeof bus.clearState === "function") {
          bus.clearState(`media/containers/${sha1Hex(cid)}`);
        }
      }
    }
    saveToDisk();
    if (bus && typeof bus.clearState === "function") {
      bus.clearState(`media/progress/${sha1Hex(mediaId)}`);
    }
    return existed;
  }

  function flush() {
    if (dirty) {
      saveToDisk();
    }
  }

  function close() {
    flush();
    if (unsubProgress) {
      unsubProgress();
      unsubProgress = null;
    }
    if (unsubContainers) {
      unsubContainers();
      unsubContainers = null;
    }
  }

  return {
    storePath: resolvedPath,
    recordProgress,
    getProgress,
    getContainerProgress,
    getResumeOffset,
    listRecent,
    clearProgress,
    flush,
    close,
  };
}

module.exports = {
  DEFAULT_RULES,
  createProgressStore,
};

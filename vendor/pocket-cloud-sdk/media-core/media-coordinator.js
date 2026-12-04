"use strict";

const crypto = require("crypto");
const EventEmitter = require("events");
const { normalizeMediaItem, createSessionSnapshot } = require("./media-model");

function makeSessionId(providerId) {
  return `sess_${providerId}_${Date.now()}_${crypto.randomBytes(2).toString("hex")}`;
}

function createMediaCoordinator({
  provider,
  providerId = "media",
  instanceId = "default",
  nodeId = "default",
  bus = null,
  progressStore,
  targetRegistry,
  drivers,
  trackerIntervalMs = 5000,
  sessionPublishIntervalMs = 15000,
  onChange = null,
} = {}) {
  const emitter = new EventEmitter();
  let activeSession = null;
  let trackerTimer = null;
  let lastSessionBusPublishAt = 0;

  // Live HLS sync state for timelineOwner === "source"
  let postSeekTimer = null;
  let seekEpoch = 0;
  let pendingRecueAfterResume = false;
  let recueInFlight = null;

  const commandUnsubs = [];

  function emitChange(kind, extra = {}) {
    const snap = activeSession ? createSessionSnapshot(activeSession) : null;
    emitter.emit("change", { kind, session: snap, ...extra });
    if (typeof onChange === "function") {
      try {
        onChange({ kind, session: snap, ...extra });
      } catch {}
    }
  }

  function clearPendingPostSeek({ keepResumeRecue = false } = {}) {
    seekEpoch += 1;
    if (postSeekTimer) {
      clearTimeout(postSeekTimer);
      postSeekTimer = null;
    }
    if (!keepResumeRecue) {
      pendingRecueAfterResume = false;
    }
  }

  function publishSessionState(force = false) {
    if (!bus || typeof bus.setState !== "function") return;
    if (!activeSession) return;
    const now = Date.now();
    if (!force && now - lastSessionBusPublishAt < sessionPublishIntervalMs) return;
    lastSessionBusPublishAt = now;
    const snap = createSessionSnapshot(activeSession);
    bus.setState(`media/sessions/${activeSession.sessionId}`, snap, { retain: true, qos: 0 });
  }

  function clearSessionState(sessionId) {
    if (!bus || typeof bus.clearState !== "function" || !sessionId) return;
    bus.clearState(`media/sessions/${sessionId}`);
  }

  function emitMediaEvent(type, session, { actor = "user", summary = "", data = {} } = {}) {
    if (!bus || typeof bus.emitEvent !== "function") return;
    bus.emitEvent("media", type, {
      actor,
      roomId: session ? session.roomId : null,
      targetId: session ? session.targetId : null,
      entityId: session && session.media ? session.media.mediaId : null,
      summary,
      data: {
        sessionId: session ? session.sessionId : null,
        provider: providerId,
        targetId: session ? session.targetId : null,
        positionSec: session ? session.positionSec : 0,
        durationSec: session ? session.durationSec : 0,
        ...data,
      },
    });
  }

  function stopTracker() {
    if (trackerTimer) {
      clearInterval(trackerTimer);
      trackerTimer = null;
    }
  }

  function startTracker() {
    stopTracker();
    if (trackerIntervalMs <= 0) return;
    trackerTimer = setInterval(() => {
      pollActiveSession().catch(() => {});
    }, trackerIntervalMs);
    if (typeof trackerTimer.unref === "function") trackerTimer.unref();
  }

  async function refreshSessionPosition() {
    if (!activeSession) return null;
    const s = activeSession;
    if (s.media.timelineOwner === "source" && typeof provider.getSourceStatus === "function") {
      const src = await provider.getSourceStatus().catch(() => ({ available: false }));
      if (src && src.available) {
        s.positionSec = Math.max(0, Math.round(Number(src.time) || 0));
        if (src.length > 0) s.durationSec = Math.round(Number(src.length));
        s.state = src.paused ? "paused" : "playing";
        s.chapter = src.chapter !== undefined ? src.chapter : s.chapter;
        s.chapters = src.chapters !== undefined ? src.chapters : s.chapters;
        s.rate = typeof src.rate === "number" ? src.rate : s.rate;
        s.clockAnchorMs = Date.now();
        s.updatedAt = new Date().toISOString();
        return { alive: true, sourceStatus: src };
      }
      return { alive: false };
    }

    const target = s._target;
    const drv = target && drivers ? drivers.getDriver(target.kind) : null;
    if (drv && typeof drv.getStatus === "function") {
      const st = await drv.getStatus(target).catch(() => null);
      if (st) {
        if (!st.playing) {
          return { alive: false, targetStatus: st };
        }
        if (typeof st.positionSec === "number") s.positionSec = Math.max(0, Math.round(st.positionSec));
        if (typeof st.durationSec === "number" && st.durationSec > 0) s.durationSec = Math.round(st.durationSec);
        if (typeof st.volume === "number") s.volume = st.volume;
        if (typeof st.muted === "boolean") s.muted = st.muted;
        s.state = st.buffering ? "buffering" : st.paused ? "paused" : "playing";
        s.clockAnchorMs = Date.now();
        s.updatedAt = new Date().toISOString();
        return { alive: true, targetStatus: st };
      }
    }
    return { alive: true };
  }

  async function pollActiveSession() {
    if (!activeSession) {
      stopTracker();
      return;
    }
    const s = activeSession;
    const prevPos = s.positionSec;
    const prevState = s.state;
    const check = await refreshSessionPosition();
    if (!activeSession || activeSession.sessionId !== s.sessionId) return;

    if (check && check.alive === false) {
      // Natural end or unexpected stop
      const endedNaturally = prevPos > 10 && s.durationSec > 0 && s.durationSec - prevPos <= 120;
      const finalPos = endedNaturally ? s.durationSec : prevPos;
      s.positionSec = finalPos;
      if (progressStore && s.media) {
        progressStore.recordProgress(s.media, {
          positionSec: finalPos,
          durationSec: s.durationSec,
          chapter: s.chapter,
          targetId: s.targetId,
          roomId: s.roomId,
          completed: endedNaturally,
          force: true,
        });
      }
      const oldId = s.sessionId;
      emitMediaEvent(endedNaturally ? "playback_completed" : "playback_stopped", s, {
        actor: "system",
        summary: `${endedNaturally ? "Completed" : "Stopped"} '${s.media.title}' on ${s.targetLabel}`,
      });
      activeSession = null;
      stopTracker();
      clearSessionState(oldId);
      if (targetRegistry) targetRegistry.publishTargets([]).catch(() => {});
      emitChange(endedNaturally ? "completed" : "stopped");
      if (endedNaturally && typeof provider.onPlaybackEnded === "function") {
        provider.onPlaybackEnded(s).catch(() => {});
      }
      return;
    }

    if (progressStore && s.media && s.state === "playing") {
      progressStore.recordProgress(s.media, {
        positionSec: s.positionSec,
        durationSec: s.durationSec,
        chapter: s.chapter,
        targetId: s.targetId,
        roomId: s.roomId,
      });
    }

    if (s.state !== prevState) {
      publishSessionState(true);
      emitChange("state");
    } else {
      publishSessionState(false);
    }
  }

  function schedulePostSeekRecue(session) {
    clearPendingPostSeek();
    if (!session || session.media.timelineOwner !== "source") return;
    const epoch = seekEpoch;
    const baseMarker = typeof provider.getHlsMarker === "function" ? provider.getHlsMarker() : 0;
    const target = session._target;
    const wantsHls = Boolean(target ? target.playerStreamKind === "hls" && session.media.mediaKind !== "audio" : session.media.mediaKind !== "audio");
    const streamUrlRel = session.streamUrlRel || "/hls/stream.m3u8";

    postSeekTimer = setTimeout(async () => {
      postSeekTimer = null;
      if (epoch !== seekEpoch || !activeSession || activeSession.sessionId !== session.sessionId) return;
      if (wantsHls && typeof provider.getHlsMarker === "function") {
        const deadline = Date.now() + 5000;
        while (epoch === seekEpoch && Date.now() < deadline) {
          if (provider.getHlsMarker() > baseMarker) break;
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      if (epoch !== seekEpoch || !activeSession || activeSession.sessionId !== session.sessionId) return;
      if (typeof provider.getSourceStatus === "function") {
        const srcNow = await provider.getSourceStatus().catch(() => ({ available: false }));
        if (epoch !== seekEpoch) return;
        if (srcNow.available && srcNow.paused) {
          pendingRecueAfterResume = true;
          return;
        }
      }
      if (drivers && drivers.browser) {
        drivers.browser.broadcastPlayerCommand({ type: "seek-sync", streamUrl: streamUrlRel });
      }
      if (target && target.online && (target.kind === "kodi" || target.kind === "android")) {
        const drv = drivers.getDriver(target.kind);
        if (drv) {
          recueInFlight = drv
            .play(target, {
              streamUrl: session.streamUrl,
              media: session.media,
              playerPageUrl: session.playerPageUrl,
            })
            .catch(() => {})
            .finally(() => {
              recueInFlight = null;
            });
        }
      }
    }, 1200);
    if (typeof postSeekTimer.unref === "function") postSeekTimer.unref();
  }

  async function play({
    media: rawMedia,
    targetId,
    resume = "auto",
    startAtSec = null,
    options = {},
    actor = "user",
  } = {}) {
    clearPendingPostSeek();
    if (!targetId) throw new Error("Missing targetId");
    const target = await targetRegistry.getTarget(targetId);
    if (!target) throw new Error(`Unknown target '${targetId}'`);
    if (!target.online) throw new Error(`Target '${target.label}' is offline`);

    const normMedia = normalizeMediaItem({ ...(rawMedia || {}), provider: providerId });

    let resumeFromSec = 0;
    if (typeof startAtSec === "number" && Number.isFinite(startAtSec) && startAtSec > 0) {
      resumeFromSec = Math.floor(startAtSec);
    } else if (resume !== "restart" && resume !== false && progressStore) {
      const off = progressStore.getResumeOffset(normMedia.mediaId);
      if (off.resumable) resumeFromSec = off.resumeSec;
    }

    const prep = await provider.preparePlayback({
      media: normMedia,
      target,
      resumeFromSec,
      options,
    });
    const finalMedia = normalizeMediaItem({ ...normMedia, ...(prep.media || {}), provider: providerId });
    const driver = drivers.getDriver(target.kind);
    if (!driver) throw new Error(`Unsupported target driver '${target.kind}'`);

    const playRes = await driver.play(target, {
      streamUrl: prep.streamUrl,
      media: finalMedia,
      startAtSec: finalMedia.timelineOwner === "target" ? resumeFromSec : 0,
      playerPageUrl: prep.playerPageUrl || null,
      volume: options.volume !== undefined ? options.volume : 75,
    });

    if (activeSession && activeSession.sessionId) {
      clearSessionState(activeSession.sessionId);
    }

    const now = Date.now();
    activeSession = {
      sessionId: makeSessionId(providerId),
      ownerInstanceId: instanceId,
      provider: providerId,
      media: finalMedia,
      targetId: target.id,
      targetLabel: target.label,
      targetKind: target.kind,
      roomId: target.roomId || null,
      state: "playing",
      positionSec: resumeFromSec,
      durationSec: finalMedia.durationSec || 0,
      chapter: prep.chapter !== undefined ? prep.chapter : null,
      chapters: prep.chapters !== undefined ? prep.chapters : null,
      rate: 1,
      volume: options.volume !== undefined ? options.volume : 75,
      muted: false,
      clockAnchorMs: now,
      startedAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
      capabilities: prep.capabilities || {
        seek: true,
        pause: true,
        chapters: finalMedia.timelineOwner === "source" && finalMedia.mediaKind === "video",
        tracks: false,
        rate: finalMedia.timelineOwner === "source",
        volume: Boolean(target.supportsVolume),
        quality: Boolean(prep.supportsQuality),
        handoff: true,
      },
      streamUrl: prep.streamUrl,
      streamUrlRel: prep.streamUrlRel || null,
      playerPageUrl: prep.playerPageUrl || null,
      launchMode: playRes && playRes.launchMode ? playRes.launchMode : target.kind,
      _target: target,
    };

    if (progressStore && resumeFromSec > 0) {
      progressStore.recordProgress(finalMedia, {
        positionSec: resumeFromSec,
        durationSec: finalMedia.durationSec,
        targetId: target.id,
        roomId: target.roomId,
        newSession: true,
        force: true,
      });
    }

    startTracker();
    publishSessionState(true);
    if (targetRegistry) targetRegistry.publishTargets([activeSession]).catch(() => {});
    emitMediaEvent(resumeFromSec > 0 ? "playback_resumed" : "playback_started", activeSession, {
      actor,
      summary: `${resumeFromSec > 0 ? "Resumed" : "Started"} '${finalMedia.title}' on ${target.label}${resumeFromSec > 0 ? ` at ${resumeFromSec}s` : ""}`,
      data: { resumeFromSec, launchMode: activeSession.launchMode },
    });
    emitChange("started", { reusedStream: Boolean(prep.reusedStream) });

    return {
      ok: true,
      session: createSessionSnapshot(activeSession),
      streamUrl: prep.streamUrl,
      reusedStream: Boolean(prep.reusedStream),
      stream: prep.streamMeta || null,
    };
  }

  async function stopSession({ stopSource = true, actor = "user" } = {}) {
    clearPendingPostSeek();
    const s = activeSession;
    if (s) {
      await refreshSessionPosition().catch(() => {});
      if (progressStore && s.media) {
        progressStore.recordProgress(s.media, {
          positionSec: s.positionSec,
          durationSec: s.durationSec,
          chapter: s.chapter,
          targetId: s.targetId,
          roomId: s.roomId,
          force: true,
        });
      }
      const drv = s._target ? drivers.getDriver(s._target.kind) : null;
      if (drv && typeof drv.stop === "function") {
        await drv.stop(s._target).catch(() => {});
      }
      emitMediaEvent("playback_stopped", s, {
        actor,
        summary: `Stopped '${s.media.title}' on ${s.targetLabel} at ${s.positionSec}s`,
      });
      const oldId = s.sessionId;
      activeSession = null;
      stopTracker();
      clearSessionState(oldId);
      if (targetRegistry) targetRegistry.publishTargets([]).catch(() => {});
    }
    let stopSrcRes = null;
    if (stopSource && typeof provider.stopSource === "function") {
      stopSrcRes = await provider.stopSource().catch(() => null);
    }
    emitChange("stopped");
    return { ok: true, action: "stop-all", stream: stopSrcRes && stopSrcRes.stream ? stopSrcRes.stream : null };
  }

  async function control(targetOrSessionId, action, params = {}, { actor = "user" } = {}) {
    if (!action) throw new Error("Missing action");

    if (action === "stop-all" || action === "stop") {
      if (action === "stop-all") {
        return stopSession({ stopSource: true, actor });
      }
      if (activeSession && (!targetOrSessionId || activeSession.targetId === targetOrSessionId || activeSession.sessionId === targetOrSessionId)) {
        return stopSession({ stopSource: activeSession.media.timelineOwner === "source", actor });
      }
      if (targetOrSessionId) {
        const tgt = await targetRegistry.getTarget(targetOrSessionId);
        if (tgt && tgt.online) {
          const drv = drivers.getDriver(tgt.kind);
          if (drv) return drv.stop(tgt);
        }
      }
      return { ok: true, action: "stop" };
    }

    if (action === "switch-target" && params.newTargetId) {
      return switchTarget(activeSession ? activeSession.sessionId : null, params.newTargetId, { actor });
    }

    const s = activeSession;
    const targetId = (params && params.targetId) || (s && s.targetId) || (targetOrSessionId && !String(targetOrSessionId).startsWith("sess_") ? targetOrSessionId : null);

    // Source-owned timeline (e.g. live DVD/CD stream)
    if (s && s.media.timelineOwner === "source" && typeof provider.getSourceStatus === "function") {
      const srcBefore = await provider.getSourceStatus().catch(() => ({ available: false }));
      if (srcBefore.available) {
        const target = s._target || (targetId ? await targetRegistry.getTarget(targetId).catch(() => null) : null);
        const drv = target ? drivers.getDriver(target.kind) : null;

        if (action === "pause" || action === "resume" || action === "play" || action === "toggle") {
          const hadPendingRecue = Boolean(postSeekTimer || recueInFlight);
          if (action === "pause" || action === "toggle") {
            if (hadPendingRecue) pendingRecueAfterResume = true;
            clearPendingPostSeek({ keepResumeRecue: true });
          }
          const targetPausedWant =
            action === "pause"
              ? (params.toggle ? !srcBefore.paused : true)
              : action === "resume" || action === "play"
                ? false
                : !srcBefore.paused;

          if (targetPausedWant) {
            if (postSeekTimer || recueInFlight) pendingRecueAfterResume = true;
            clearPendingPostSeek({ keepResumeRecue: true });
            if (recueInFlight) {
              await recueInFlight;
              await new Promise((r) => setTimeout(r, 350));
            }
            if (drivers && drivers.browser) drivers.browser.broadcastPlayerCommand({ type: "pause-set", paused: true });
            let targetSync = null;
            if (target && drv) {
              if (target.kind === "kodi") {
                targetSync = await drv.pause(target, { paused: true, waitSettle: true }).catch((e) => ({ ok: false, error: e.message }));
                if (targetSync && targetSync.stoppedForPause) pendingRecueAfterResume = true;
              } else {
                const st = await drv.getStatus(target).catch(() => null);
                if (st && !st.paused) {
                  targetSync = await drv.pause(target, { paused: true }).catch((e) => ({ ok: false, error: e.message }));
                }
              }
            }
            const newRes = await provider.controlSource("pause", {});
            await refreshSessionPosition();
            if (progressStore && s.media) {
              progressStore.recordProgress(s.media, {
                positionSec: s.positionSec,
                durationSec: s.durationSec,
                chapter: s.chapter,
                targetId: s.targetId,
                roomId: s.roomId,
                force: true,
              });
            }
            publishSessionState(true);
            emitMediaEvent("playback_paused", s, { actor, summary: `Paused '${s.media.title}' at ${s.positionSec}s` });
            emitChange("paused");
            return { ...newRes, targetSync };
          }

          const baseMarker = typeof provider.getHlsMarker === "function" ? provider.getHlsMarker() : 0;
          const newRes = await provider.controlSource("resume", {});
          if (drivers && drivers.browser) drivers.browser.broadcastPlayerCommand({ type: "pause-set", paused: false });
          let targetSync = null;
          if (target && drv) {
            if (target.kind === "kodi") {
              const reopen = async () => {
                if (s.media.mediaKind !== "audio" && typeof provider.getHlsMarker === "function") {
                  const deadline = Date.now() + 3500;
                  while (Date.now() < deadline) {
                    if (provider.getHlsMarker() > baseMarker) break;
                    await new Promise((r) => setTimeout(r, 250));
                  }
                }
                await drv.play(target, { streamUrl: s.streamUrl, media: s.media, playerPageUrl: s.playerPageUrl });
                return { ok: true, action: "resume", mode: "reopened" };
              };
              if (pendingRecueAfterResume) {
                pendingRecueAfterResume = false;
                targetSync = await reopen().catch((e) => ({ ok: false, error: e.message }));
              } else {
                targetSync = await drv.resume(target, { paused: false, waitSettle: true }).catch((e) => ({ ok: false, error: e.message }));
                if (targetSync && targetSync.needsReopen) {
                  targetSync = await reopen().catch((e) => ({ ok: false, error: e.message }));
                }
              }
            } else {
              const st = await drv.getStatus(target).catch(() => null);
              if (st && st.paused) {
                targetSync = await drv.resume(target, { paused: false }).catch((e) => ({ ok: false, error: e.message }));
              }
              if (pendingRecueAfterResume) {
                pendingRecueAfterResume = false;
                schedulePostSeekRecue(s);
              }
            }
          } else if (pendingRecueAfterResume) {
            pendingRecueAfterResume = false;
            schedulePostSeekRecue(s);
          }
          await refreshSessionPosition();
          publishSessionState(true);
          emitMediaEvent("playback_resumed", s, { actor, summary: `Resumed '${s.media.title}' at ${s.positionSec}s` });
          emitChange("resumed");
          return { ...newRes, targetSync };
        }

        if (action === "seek" || action === "chapter" || action === "rate") {
          if (action === "seek" || action === "chapter") clearPendingPostSeek();
          const r = await provider.controlSource(action, params);
          await refreshSessionPosition();
          if (progressStore && s.media) {
            progressStore.recordProgress(s.media, {
              positionSec: s.positionSec,
              durationSec: s.durationSec,
              chapter: s.chapter,
              targetId: s.targetId,
              roomId: s.roomId,
              force: true,
            });
          }
          if (action === "seek" || action === "chapter") {
            schedulePostSeekRecue(s);
          }
          publishSessionState(true);
          emitMediaEvent(action === "seek" ? "playback_seeked" : `playback_${action}`, s, {
            actor,
            summary: `${action} on '${s.media.title}' -> ${s.positionSec}s`,
          });
          emitChange(action);
          return r;
        }
      }
    }

    // Target-owned timeline OR volume control on any target
    if (!targetId) throw new Error("No active target for control command");
    const target = await targetRegistry.getTarget(targetId);
    if (!target) throw new Error(`Target '${targetId}' not found`);
    if (!target.online) throw new Error(`Target '${target.label}' is offline`);
    const drv = drivers.getDriver(target.kind);
    if (!drv) throw new Error(`Unsupported target kind '${target.kind}'`);

    let res;
    if (action === "volume" || action === "mute") {
      const vol = action === "mute" ? 0 : params.volume;
      res = await drv.setVolume(target, { volume: vol });
      if (s && s.targetId === target.id) {
        s.volume = typeof res.volume === "number" ? res.volume : s.volume;
        s.muted = s.volume === 0;
        publishSessionState(true);
      }
      return res;
    }

    if (action === "pause" || action === "resume" || action === "play" || action === "toggle") {
      const wantPaused =
        action === "pause"
          ? (params.toggle ? !(s && s.state === "paused") : true)
          : action === "resume" || action === "play"
            ? false
            : !(s && s.state === "paused");
      res = wantPaused ? await drv.pause(target, { paused: true }) : await drv.resume(target, { paused: false });
      if (s && s.targetId === target.id) {
        await refreshSessionPosition().catch(() => {});
        s.state = wantPaused ? "paused" : "playing";
        s.clockAnchorMs = Date.now();
        if (progressStore && s.media) {
          progressStore.recordProgress(s.media, {
            positionSec: s.positionSec,
            durationSec: s.durationSec,
            targetId: s.targetId,
            roomId: s.roomId,
            force: true,
          });
        }
        publishSessionState(true);
        emitMediaEvent(wantPaused ? "playback_paused" : "playback_resumed", s, {
          actor,
          summary: `${wantPaused ? "Paused" : "Resumed"} '${s.media.title}' on ${target.label}`,
        });
        emitChange(wantPaused ? "paused" : "resumed");
      }
      return res;
    }

    if (action === "seek") {
      if (typeof drv.seek !== "function") throw new Error(`Seek not supported on '${target.kind}'`);
      res = await drv.seek(target, params);
      if (s && s.targetId === target.id) {
        if (typeof params.positionSec === "number") s.positionSec = Math.max(0, Math.round(params.positionSec));
        else if (typeof params.seconds === "number") s.positionSec = Math.max(0, s.positionSec + Math.round(params.seconds));
        s.clockAnchorMs = Date.now();
        if (progressStore && s.media) {
          progressStore.recordProgress(s.media, {
            positionSec: s.positionSec,
            durationSec: s.durationSec,
            targetId: s.targetId,
            roomId: s.roomId,
            force: true,
          });
        }
        publishSessionState(true);
        emitMediaEvent("playback_seeked", s, { actor, summary: `Seeked '${s.media.title}' to ${s.positionSec}s` });
        emitChange("seek");
      }
      return res;
    }

    throw new Error(`Action '${action}' not supported on '${target.kind}' target`);
  }

  async function switchTarget(sessionIdOrNull, newTargetId, { actor = "user" } = {}) {
    if (!activeSession || (sessionIdOrNull && activeSession.sessionId !== sessionIdOrNull)) {
      throw new Error("No matching active session to switch target");
    }
    const oldSession = activeSession;
    if (oldSession.targetId === newTargetId) {
      return { ok: true, unchanged: true, session: createSessionSnapshot(oldSession) };
    }
    const newTarget = await targetRegistry.getTarget(newTargetId);
    if (!newTarget) throw new Error(`Unknown target '${newTargetId}'`);
    if (!newTarget.online) throw new Error(`Target '${newTarget.label}' is offline`);

    clearPendingPostSeek();
    await refreshSessionPosition().catch(() => {});
    const savedPos = oldSession.positionSec || 0;
    const oldTargetLabel = oldSession.targetLabel;
    const oldTargetId = oldSession.targetId;

    if (progressStore && oldSession.media) {
      progressStore.recordProgress(oldSession.media, {
        positionSec: savedPos,
        durationSec: oldSession.durationSec,
        chapter: oldSession.chapter,
        targetId: oldSession.targetId,
        roomId: oldSession.roomId,
        force: true,
      });
    }

    // Stop old target only (keep source alive if compatible)
    const oldDrv = oldSession._target ? drivers.getDriver(oldSession._target.kind) : null;
    if (oldDrv && typeof oldDrv.stop === "function") {
      await oldDrv.stop(oldSession._target).catch(() => {});
    }

    const prep = await provider.preparePlayback({
      media: oldSession.media,
      target: newTarget,
      resumeFromSec: savedPos,
      options: { ...(oldSession.media.metadata || {}), reuseIfCompatible: true },
    });

    const newDrv = drivers.getDriver(newTarget.kind);
    if (!newDrv) throw new Error(`Unsupported target driver '${newTarget.kind}'`);
    const playRes = await newDrv.play(newTarget, {
      streamUrl: prep.streamUrl,
      media: oldSession.media,
      startAtSec: oldSession.media.timelineOwner === "target" ? savedPos : 0,
      playerPageUrl: prep.playerPageUrl || null,
      volume: oldSession.volume,
    });

    activeSession.targetId = newTarget.id;
    activeSession.targetLabel = newTarget.label;
    activeSession.targetKind = newTarget.kind;
    activeSession.roomId = newTarget.roomId || null;
    activeSession.streamUrl = prep.streamUrl;
    activeSession.streamUrlRel = prep.streamUrlRel || activeSession.streamUrlRel;
    activeSession.playerPageUrl = prep.playerPageUrl || activeSession.playerPageUrl;
    activeSession.launchMode = playRes && playRes.launchMode ? playRes.launchMode : newTarget.kind;
    activeSession.state = "playing";
    activeSession.clockAnchorMs = Date.now();
    activeSession.updatedAt = new Date().toISOString();
    activeSession._target = newTarget;

    publishSessionState(true);
    if (targetRegistry) targetRegistry.publishTargets([activeSession]).catch(() => {});
    emitMediaEvent("target_switched", activeSession, {
      actor,
      summary: `Moved '${activeSession.media.title}' from ${oldTargetLabel} to ${newTarget.label} at ${savedPos}s`,
      data: { fromTargetId: oldTargetId, toTargetId: newTarget.id, positionSec: savedPos },
    });
    emitChange("switched");

    return { ok: true, session: createSessionSnapshot(activeSession) };
  }

  function wireMqttCommands() {
    if (!bus || typeof bus.onCommand !== "function") return;
    commandUnsubs.push(
      bus.onCommand("media", providerId, async (action, params) => {
        if (action === "play" && params.media) {
          return play({ media: params.media, targetId: params.targetId, resume: params.resume, startAtSec: params.startAtSec, options: params.options || {}, actor: params.actor || "automation" });
        }
        return control(params.targetId || null, action, params, { actor: params.actor || "automation" });
      })
    );
    commandUnsubs.push(
      bus.onCommand("media", "session/+", async (action, params, meta) => {
        const sessId = meta.scope.split("/")[1];
        if (!activeSession || activeSession.sessionId !== sessId) return null;
        return control(sessId, action, params, { actor: params.actor || "user" });
      })
    );
    commandUnsubs.push(
      bus.onCommand("media", "target/+", async (action, params, meta) => {
        const tgtId = meta.scope.split("/")[1];
        if (!activeSession || activeSession.targetId !== tgtId) return null;
        return control(tgtId, action, params, { actor: params.actor || "user" });
      })
    );
  }

  wireMqttCommands();

  function getActiveSession() {
    return activeSession ? createSessionSnapshot(activeSession) : null;
  }

  function getSessions() {
    return activeSession ? [createSessionSnapshot(activeSession)] : [];
  }

  function adoptOrClearActiveSession(sessOrNull) {
    activeSession = sessOrNull;
  }

  async function shutdown({ clearSession = true } = {}) {
    clearPendingPostSeek();
    stopTracker();
    for (const u of commandUnsubs) {
      try {
        u();
      } catch {}
    }
    commandUnsubs.length = 0;

    if (activeSession) {
      await refreshSessionPosition().catch(() => {});
      if (progressStore && activeSession.media) {
        progressStore.recordProgress(activeSession.media, {
          positionSec: activeSession.positionSec,
          durationSec: activeSession.durationSec,
          chapter: activeSession.chapter,
          targetId: activeSession.targetId,
          roomId: activeSession.roomId,
          force: true,
        });
      }
      if (clearSession) {
        clearSessionState(activeSession.sessionId);
      }
    }
    if (progressStore) progressStore.flush();
  }

  return {
    play,
    control,
    switchTarget,
    stopSession,
    refreshSessionPosition,
    getActiveSession,
    getSessions,
    adoptOrClearActiveSession,
    shutdown,
    on: (ev, fn) => emitter.on(ev, fn),
    off: (ev, fn) => emitter.off(ev, fn),
  };
}

module.exports = {
  createMediaCoordinator,
};

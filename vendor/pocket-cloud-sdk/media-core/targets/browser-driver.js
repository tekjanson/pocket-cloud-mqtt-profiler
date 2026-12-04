"use strict";

const { secToHms } = require("../media-model");
const { execOnNode, buildLinuxSessionPrefix } = require("./node-rpc");

function createBrowserDriver() {
  const playerClients = new Map();
  const playerHeartbeats = new Map();

  function registerPlayerClient(deviceId, res, initialPayload = {}) {
    const id = String(deviceId || "browser").trim() || "browser";
    if (!playerClients.has(id)) playerClients.set(id, new Set());
    const set = playerClients.get(id);
    set.add(res);

    res.write("retry: 3000\n\n");
    res.write(`event: init\ndata: ${JSON.stringify(initialPayload)}\n\n`);

    const pingTimer = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {}
    }, 15000);
    if (typeof pingTimer.unref === "function") pingTimer.unref();

    res.on("close", () => {
      clearInterval(pingTimer);
      set.delete(res);
      if (set.size === 0) playerClients.delete(id);
    });
  }

  function pushPlayerCommand(deviceId, command) {
    const id = String(deviceId || "").trim();
    const set = playerClients.get(id);
    if (!set || set.size === 0) return 0;
    let delivered = 0;
    const line = `event: command\ndata: ${JSON.stringify(command)}\n\n`;
    for (const res of set) {
      try {
        res.write(line);
        delivered += 1;
      } catch {}
    }
    return delivered;
  }

  function broadcastPlayerCommand(command) {
    let delivered = 0;
    for (const id of playerClients.keys()) {
      delivered += pushPlayerCommand(id, command);
    }
    return delivered;
  }

  function recordPlayerHeartbeat(deviceId, payload) {
    const id = String(deviceId || "").trim();
    if (!id) return;
    playerHeartbeats.set(id, {
      ...payload,
      deviceId: id,
      updatedAt: Date.now(),
    });
  }

  async function play(target, { streamUrl, media = {}, startAtSec = 0, playerPageUrl = null } = {}) {
    const offset = media && media.timelineOwner !== "source" && startAtSec > 3 ? Math.round(startAtSec) : 0;
    const delivered = pushPlayerCommand(target.id, {
      type: "play",
      url: streamUrl,
      title: (media && media.title) || "Disc Stream",
      kind: (media && media.mediaKind) || "video",
      mediaId: media && media.mediaId ? media.mediaId : null,
      startAtSec: offset,
    });
    if (delivered === 0 && target._node && target.kind === "crostini") {
      let openTarget = playerPageUrl || streamUrl;
      if (offset > 0 && playerPageUrl) {
        const sep = playerPageUrl.includes("?") ? "&" : "?";
        openTarget = `${playerPageUrl}${sep}startAt=${offset}`;
      }
      const openUrl = openTarget.replace(/'/g, "'\\''");
      const cmd = [
        buildLinuxSessionPrefix("sommelier|garcon|chrome|wayland"),
        `nohup garcon-url-handler '${openUrl}' </dev/null >/dev/null 2>&1 || nohup xdg-open '${openUrl}' </dev/null >/dev/null 2>&1 &`,
      ].join("\n");
      await execOnNode(target._node, cmd, 8000);
    }
    return {
      ok: true,
      launchMode: delivered > 0 ? "sse-player" : "crostini-browser",
    };
  }

  async function pause(target, params = {}) {
    if (typeof params.paused === "boolean") {
      pushPlayerCommand(target.id, { type: "pause-set", paused: params.paused });
    } else {
      pushPlayerCommand(target.id, { type: "pause" });
    }
    return { ok: true, action: "pause" };
  }

  async function resume(target) {
    pushPlayerCommand(target.id, { type: "pause-set", paused: false });
    return { ok: true, action: "resume" };
  }

  async function stop(target) {
    pushPlayerCommand(target.id, { type: "stop" });
    playerHeartbeats.delete(target.id);
    return { ok: true, action: "stop" };
  }

  async function seek(target, params = {}) {
    pushPlayerCommand(target.id, {
      type: "seek",
      positionSec: params.positionSec !== undefined ? Number(params.positionSec) : null,
      deltaSec: params.seconds !== undefined ? Number(params.seconds) : (params.deltaSec !== undefined ? Number(params.deltaSec) : null),
    });
    return { ok: true, action: "seek" };
  }

  async function setVolume(target, params = {}) {
    const vol = Math.min(100, Math.max(0, parseInt(params.volume, 10) || 0));
    pushPlayerCommand(target.id, { type: "volume", volume: vol });
    return { ok: true, action: "volume", volume: vol };
  }

  async function getStatus(target) {
    const hb = playerHeartbeats.get(target.id);
    if (hb && Date.now() - hb.updatedAt < 15000) {
      const posSec = Math.max(0, Math.round(Number(hb.currentTime) || 0));
      const durSec = hb.duration > 0 ? Math.round(Number(hb.duration)) : 0;
      return {
        playing: Boolean(hb.playing),
        paused: Boolean(hb.paused),
        targetId: target.id,
        targetLabel: target.label,
        targetKind: target.kind,
        speed: hb.paused ? 0 : 1,
        positionSec: posSec,
        durationSec: durSec,
        time: secToHms(posSec),
        totalTime: durSec > 0 ? secToHms(durSec) : null,
        video: { codec: "hls" },
        audio: null,
        volume: typeof hb.volume === "number" ? Math.round(hb.volume * 100) : 100,
        muted: Boolean(hb.muted),
      };
    }
    return null;
  }

  return {
    registerPlayerClient,
    pushPlayerCommand,
    broadcastPlayerCommand,
    recordPlayerHeartbeat,
    play,
    pause,
    resume,
    stop,
    seek,
    setVolume,
    getStatus,
  };
}

module.exports = {
  createBrowserDriver,
};

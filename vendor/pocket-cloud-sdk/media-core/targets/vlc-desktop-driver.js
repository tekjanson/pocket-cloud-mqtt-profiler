"use strict";

const path = require("path");
const { secToHms } = require("../media-model");
const {
  HOME,
  httpJsonRequest,
  execOnNode,
  runLocalBash,
  extractMarkedJson,
  buildLinuxSessionPrefix,
} = require("./node-rpc");

const PLAYER_PID_FILE = path.join(HOME, ".cluster", "media-player.pid");

async function execVlcHttp(node, isMac, query = "") {
  const reqPath = `/requests/status.json${query ? `?${query}` : ""}`;
  if (isMac) {
    const auth = Buffer.from(":disc", "utf8").toString("base64");
    const r = await httpJsonRequest({
      hostname: "127.0.0.1",
      port: 8099,
      path: reqPath,
      method: "GET",
      headers: { Authorization: `Basic ${auth}` },
      timeoutMs: 3000,
    });
    if (!r.ok || typeof r.data !== "object") {
      throw new Error(`Mac VLC HTTP status ${r.status}`);
    }
    return r.data;
  }

  const pyCode = [
    "import urllib.request, base64, json",
    `url = 'http://127.0.0.1:8099${reqPath}'`,
    "req = urllib.request.Request(url)",
    "req.add_header('Authorization', 'Basic ' + base64.b64encode(b':disc').decode())",
    "with urllib.request.urlopen(req, timeout=3) as resp:",
    "    data = json.loads(resp.read().decode('utf-8', 'replace'))",
    "print('__VLC_JSON__' + json.dumps(data))",
  ].join("\n");
  const scriptB64 = Buffer.from(pyCode, "utf8").toString("base64");
  const r = await execOnNode(node, `python3 -c "import base64;exec(base64.b64decode('${scriptB64}'))"`, 6000);
  if (r.exitCode !== 0) {
    throw new Error(r.stderr || r.stdout || `VLC HTTP exited ${r.exitCode}`);
  }
  return extractMarkedJson(r.stdout, "__VLC_JSON__");
}

async function castToLinuxDesktop(node, streamUrl, startAtSec = 0) {
  const safeUrl = streamUrl.replace(/'/g, "'\\''");
  const startFlag = startAtSec > 3 ? ` --start-time=${Math.floor(startAtSec)}` : "";
  const script = [
    buildLinuxSessionPrefix(),
    "mkdir -p \"$HOME/.cluster\"",
    "if [ -f \"$HOME/.cluster/disc-cast-vlc.pid\" ]; then",
    "  old=$(cat \"$HOME/.cluster/disc-cast-vlc.pid\" 2>/dev/null || true)",
    "  [ -n \"$old\" ] && kill \"$old\" 2>/dev/null || true",
    "  sleep 0.4",
    "  [ -n \"$old\" ] && kill -9 \"$old\" 2>/dev/null || true",
    "  rm -f \"$HOME/.cluster/disc-cast-vlc.pid\"",
    "fi",
    "for _vp in $(pgrep -x vlc 2>/dev/null || true); do",
    "  if [ \"$_vp\" != \"$$\" ] && tr '\\0' ' ' < \"/proc/$_vp/cmdline\" 2>/dev/null | grep -q -- \"--http-port 8099\"; then",
    "    kill \"$_vp\" 2>/dev/null || true",
    "  fi",
    "done",
    "dbus-send --session --dest=org.gnome.ScreenSaver --type=method_call /org/gnome/ScreenSaver org.gnome.ScreenSaver.SetActive boolean:false >/dev/null 2>&1 || true",
    "command -v xset >/dev/null 2>&1 && xset s reset dpms force on >/dev/null 2>&1 || true",
    `nohup vlc --fullscreen --video-on-top --no-video-title-show${startFlag} --extraintf http --http-host 127.0.0.1 --http-port 8099 --http-password disc '${safeUrl}' </dev/null >/tmp/disc-cast-vlc.log 2>&1 &`,
    "VPID=$!",
    "echo \"$VPID\" > \"$HOME/.cluster/disc-cast-vlc.pid\"",
    "sleep 1",
    "kill -0 \"$VPID\" 2>/dev/null || { tail -n 15 /tmp/disc-cast-vlc.log >&2; exit 1; }",
    "echo \"VLC_PID=$VPID DISPLAY=${DISPLAY:-} WAYLAND=${WAYLAND_DISPLAY:-}\"",
  ].join("\n");
  const r = await execOnNode(node, script, 10000);
  if (r.exitCode !== 0) {
    throw new Error((r.stderr || r.stdout || "Failed starting VLC on desktop").trim());
  }
}

async function castToMacDesktop(streamUrl, startAtSec = 0) {
  const safeUrl = streamUrl.replace(/'/g, "'\\''");
  const startFlag = startAtSec > 3 ? ` --start-time=${Math.floor(startAtSec)}` : "";
  const script = [
    `mkdir -p "${HOME}/.cluster"`,
    `if [ -f "${PLAYER_PID_FILE}" ]; then`,
    `  old="$(cat "${PLAYER_PID_FILE}" 2>/dev/null || true)"`,
    `  [ -n "$old" ] && kill "$old" 2>/dev/null || true`,
    "  sleep 0.4",
    `  [ -n "$old" ] && kill -9 "$old" 2>/dev/null || true`,
    `  rm -f "${PLAYER_PID_FILE}"`,
    "fi",
    "for _vp in $(pgrep -x VLC 2>/dev/null || true); do",
    "  ps -p \"$_vp\" -o args= 2>/dev/null | grep -q -- \"--http-port 8099\" && kill \"$_vp\" 2>/dev/null || true",
    "done",
    "/usr/bin/caffeinate -u -t 2 >/dev/null 2>&1 || true",
    `nohup /Applications/VLC.app/Contents/MacOS/VLC --fullscreen --no-video-title-show${startFlag} --extraintf http --http-host 127.0.0.1 --http-port 8099 --http-password disc '${safeUrl}' </dev/null >/tmp/disc-caster-vlc.log 2>&1 &`,
    "VPID=$!",
    `echo "$VPID" > "${PLAYER_PID_FILE}"`,
    "sleep 1",
    "kill -0 \"$VPID\" 2>/dev/null || { tail -n 15 /tmp/disc-caster-vlc.log >&2; exit 1; }",
    "/usr/bin/osascript -e 'tell application \"VLC\" to activate' >/dev/null 2>&1 || true",
  ].join("\n");
  await runLocalBash(script, 10000);
}

async function play(target, { streamUrl, media = {}, startAtSec = 0 } = {}) {
  const offset = media && media.timelineOwner === "source" ? 0 : Number(startAtSec) || 0;
  if (target.platform === "macos") {
    await castToMacDesktop(streamUrl, offset);
  } else {
    await castToLinuxDesktop(target._node, streamUrl, offset);
  }
  return { ok: true, launchMode: "desktop-vlc" };
}

async function stop(target) {
  const isMac = target.platform === "macos";
  if (isMac) {
    await runLocalBash(
      `if [ -f "${PLAYER_PID_FILE}" ]; then old="$(cat "${PLAYER_PID_FILE}" 2>/dev/null || true)"; [ -n "$old" ] && kill "$old" 2>/dev/null || true; sleep 0.3; [ -n "$old" ] && kill -9 "$old" 2>/dev/null || true; rm -f "${PLAYER_PID_FILE}"; fi; for _vp in $(pgrep -x VLC 2>/dev/null || true); do ps -p "$_vp" -o args= 2>/dev/null | grep -q -- "--http-port 8099" && kill "$_vp" 2>/dev/null || true; done`,
      6000
    );
  } else {
    await execOnNode(
      target._node,
      "if [ -f \"$HOME/.cluster/disc-cast-vlc.pid\" ]; then old=$(cat \"$HOME/.cluster/disc-cast-vlc.pid\" 2>/dev/null || true); [ -n \"$old\" ] && kill \"$old\" 2>/dev/null || true; sleep 0.3; [ -n \"$old\" ] && kill -9 \"$old\" 2>/dev/null || true; rm -f \"$HOME/.cluster/disc-cast-vlc.pid\"; fi; for _vp in $(pgrep -x vlc 2>/dev/null || true); do tr '\\0' ' ' < \"/proc/$_vp/cmdline\" 2>/dev/null | grep -q -- \"--http-port 8099\" && kill \"$_vp\" 2>/dev/null || true; done",
      6000
    );
  }
  return { ok: true, action: "stop" };
}

async function pause(target, params = {}) {
  const isMac = target.platform === "macos";
  if (typeof params.paused === "boolean") {
    const cur = await execVlcHttp(target._node, isMac, "");
    const curPaused = cur.state === "paused";
    if (curPaused === params.paused) {
      return { ok: true, action: "pause", state: cur.state };
    }
  }
  const st = await execVlcHttp(target._node, isMac, "command=pl_pause");
  return { ok: true, action: "pause", state: st.state };
}

async function resume(target, params = {}) {
  return pause(target, { ...params, paused: false });
}

async function setVolume(target, params = {}) {
  const isMac = target.platform === "macos";
  const volPct = Math.min(100, Math.max(0, parseInt(params.volume, 10) || 0));
  const vlcVal = Math.round((volPct / 100) * 256);
  await execVlcHttp(target._node, isMac, `command=volume&val=${vlcVal}`);
  return { ok: true, action: "volume", volume: volPct };
}

async function seek(target, params = {}) {
  const isMac = target.platform === "macos";
  let val;
  if (params.positionSec !== undefined && params.positionSec !== null && params.positionSec !== "") {
    val = String(Math.max(0, Math.floor(Number(params.positionSec) || 0)));
  } else {
    const sec = parseInt(params.seconds !== undefined ? params.seconds : params.deltaSec || "30", 10) || 30;
    val = sec >= 0 ? `%2B${sec}s` : `${sec}s`;
  }
  await execVlcHttp(target._node, isMac, `command=seek&val=${val}`);
  return { ok: true, action: "seek" };
}

async function getStatus(target) {
  const st = await execVlcHttp(target._node, target.platform === "macos");
  const vlcPlaying = st.state === "playing" || st.state === "paused";
  if (!vlcPlaying) {
    return { playing: false, positionSec: 0, durationSec: 0 };
  }
  const volPct = typeof st.volume === "number" ? Math.min(100, Math.round((st.volume / 256) * 100)) : 100;
  const posSec = Math.max(0, Number(st.time || 0));
  const durSec = st.length > 0 ? Math.max(0, Number(st.length)) : 0;
  return {
    playing: true,
    paused: st.state === "paused",
    targetId: target.id,
    targetLabel: target.label,
    targetKind: target.kind,
    speed: st.state === "paused" ? 0 : 1,
    positionSec: posSec,
    durationSec: durSec,
    time: secToHms(posSec),
    totalTime: durSec > 0 ? secToHms(durSec) : null,
    video: { codec: "vlc" },
    audio: null,
    volume: volPct,
    muted: volPct === 0,
  };
}

module.exports = {
  PLAYER_PID_FILE,
  execVlcHttp,
  play,
  pause,
  resume,
  stop,
  seek,
  setVolume,
  getStatus,
};

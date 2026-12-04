"use strict";

const { hmsToSec } = require("../media-model");
const { execOnNode, extractMarkedJson } = require("./node-rpc");

async function execKodiRpcBatch(node, calls) {
  const payloadB64 = Buffer.from(JSON.stringify(calls), "utf8").toString("base64");
  const pyCode = [
    "import socket, json, base64",
    `calls = json.loads(base64.b64decode('${payloadB64}').decode())`,
    "dec = json.JSONDecoder()",
    "out = []",
    "for idx, (method, params) in enumerate(calls, 1):",
    "    s = socket.create_connection(('127.0.0.1', 9090), timeout=4)",
    "    req = {'jsonrpc': '2.0', 'id': idx, 'method': method}",
    "    if params is not None: req['params'] = params",
    "    s.sendall((json.dumps(req) + '\\n').encode())",
    "    s.settimeout(4)",
    "    raw_bytes = b''",
    "    reply = None",
    "    while reply is None:",
    "        d = s.recv(8192)",
    "        if not d: break",
    "        raw_bytes += d",
    "        txt = raw_bytes.decode('utf-8', 'replace')",
    "        pos = 0",
    "        while pos < len(txt):",
    "            while pos < len(txt) and txt[pos].isspace(): pos += 1",
    "            if pos >= len(txt): break",
    "            try:",
    "                obj, end = dec.raw_decode(txt, pos)",
    "                pos = end",
    "                if isinstance(obj, dict) and obj.get('id') == idx:",
    "                    reply = obj",
    "                    break",
    "            except ValueError:",
    "                break",
    "    s.close()",
    "    if reply is None:",
    "        raise RuntimeError('Incomplete Kodi RPC reply for ' + method)",
    "    out.append(reply)",
    "print('__KODI_JSON__' + json.dumps(out))",
  ].join("\n");
  const scriptB64 = Buffer.from(pyCode, "utf8").toString("base64");
  const cmd = `python3 -c "import base64;exec(base64.b64decode('${scriptB64}'))"`;
  const r = await execOnNode(node, cmd, 12000);
  if (r.exitCode !== 0) {
    throw new Error(r.stderr || r.stdout || `Kodi RPC exited with code ${r.exitCode}`);
  }
  return extractMarkedJson(r.stdout, "__KODI_JSON__");
}

async function ensureKodiRunning(node) {
  const probeCmd =
    "python3 -c \"import socket; s=socket.create_connection(('127.0.0.1',9090),1); s.close(); print('__KODI_UP__')\" 2>/dev/null || echo __KODI_DOWN__";
  const check = await execOnNode(node, probeCmd, 5000);
  if (String(check.stdout || "").includes("__KODI_UP__")) return;

  const drmReleasePy = [
    "import os, signal, time",
    "uid = os.getuid()",
    "skip_pids = {os.getpid(), os.getppid()}",
    "cur = os.getppid()",
    "for _ in range(8):",
    "    if cur <= 1: break",
    "    try:",
    "        with open('/proc/%d/stat' % cur, 'r') as f:",
    "            rest = f.read().rsplit(')', 1)[1].split()",
    "            cur = int(rest[1])",
    "            skip_pids.add(cur)",
    "    except Exception:",
    "        break",
    "skip_bases = {'kodi', 'kodi.bin', 'kodi.bin_v7', 'kodi-gbm', 'Xorg', 'Xwayland', 'weston', 'labwc', 'wayfire', 'cage', 'gnome-shell', 'kwin_wayland', 'kwin_x11', 'sway'}",
    "frontend_bases = {'emulationstation', 'moonlight-qt', 'retroarch', 'dialog'}",
    "autostart_pids = []",
    "frontend_pids = []",
    "for name in os.listdir('/proc'):",
    "    if not name.isdigit(): continue",
    "    pid = int(name)",
    "    if pid in skip_pids: continue",
    "    try:",
    "        if os.stat('/proc/%d' % pid).st_uid != uid: continue",
    "        with open('/proc/%d/cmdline' % pid, 'rb') as f:",
    "            argv = [a.decode('utf-8', 'replace') for a in f.read().split(b'\\0') if a]",
    "    except Exception:",
    "        continue",
    "    if not argv: continue",
    "    base = os.path.basename(argv[0])",
    "    if base in skip_bases: continue",
    "    if base in ('bash', 'sh') and len(argv) >= 2 and argv[1].endswith('/autostart.sh'):",
    "        autostart_pids.append(pid)",
    "        continue",
    "    if base in frontend_bases:",
    "        frontend_pids.append(pid)",
    "        continue",
    "    try:",
    "        fd_dir = '/proc/%d/fd' % pid",
    "        for fd in os.listdir(fd_dir):",
    "            try:",
    "                if os.readlink(fd_dir + '/' + fd).startswith('/dev/dri/card'):",
    "                    frontend_pids.append(pid)",
    "                    break",
    "            except Exception:",
    "                pass",
    "    except Exception:",
    "        pass",
    "def send_sig(pids, sig):",
    "    for p in pids:",
    "        try: os.kill(p, sig)",
    "        except Exception: pass",
    "def alive(pid):",
    "    try:",
    "        with open('/proc/%d/stat' % pid, 'r') as f:",
    "            state = f.read().rsplit(')', 1)[1].split()[0]",
    "            return state != 'Z'",
    "    except Exception:",
    "        return False",
    "send_sig(autostart_pids, signal.SIGTERM)",
    "send_sig(frontend_pids, signal.SIGTERM)",
    "all_pids = list(dict.fromkeys(autostart_pids + frontend_pids))",
    "if all_pids:",
    "    deadline = time.time() + 4.0",
    "    while time.time() < deadline:",
    "        all_pids = [p for p in all_pids if alive(p)]",
    "        if not all_pids: break",
    "        time.sleep(0.2)",
    "    if all_pids:",
    "        send_sig(all_pids, signal.SIGKILL)",
    "    time.sleep(0.4)",
  ].join("\n");
  const drmReleaseB64 = Buffer.from(drmReleasePy, "utf8").toString("base64");

  const startScript = [
    "if ! pgrep -x kodi.bin >/dev/null 2>&1 && ! pgrep -x kodi.bin_v7 >/dev/null 2>&1 && ! pgrep -x kodi-gbm >/dev/null 2>&1; then",
    "  command -v vcgencmd >/dev/null 2>&1 && vcgencmd display_power 1 >/dev/null 2>&1 || true",
    "  export XDG_RUNTIME_DIR=\"${XDG_RUNTIME_DIR:-/run/user/$(id -u)}\"",
    "  if [ ! -S /tmp/.X11-unix/X0 ]; then",
    `    python3 -c "import base64;exec(base64.b64decode('${drmReleaseB64}'))" >/dev/null 2>&1 || true`,
    "  fi",
    "  if [ -S /tmp/.X11-unix/X0 ]; then",
    "    DISPLAY=:0 setsid nohup kodi-standalone </dev/null >/tmp/kodi-cast.log 2>&1 &",
    "  else",
    "    setsid nohup kodi-standalone </dev/null >/tmp/kodi-cast.log 2>&1 &",
    "  fi",
    "fi",
    "for i in $(seq 1 20); do",
    "  if python3 -c \"import socket; s=socket.create_connection(('127.0.0.1',9090),1); s.close()\" 2>/dev/null; then",
    "    sleep 1",
    "    exit 0",
    "  fi",
    "  sleep 1",
    "done",
    "echo 'Kodi failed to start or open TCP port 9090 (verify HDMI display is connected)' >&2",
    "tail -n 15 /tmp/kodi-cast.log >&2 2>/dev/null || true",
    "grep -iE 'error|drm|fatal|jsonrpc' \"$HOME/.kodi/temp/kodi.log\" 2>/dev/null | tail -n 10 >&2 || true",
    "exit 1",
  ].join("\n");
  const res = await execOnNode(node, startScript, 30000);
  if (res.exitCode !== 0) {
    throw new Error((res.stderr || res.stdout || "Could not start Kodi on target").trim());
  }
}

async function seekKodiAbsolute(node, playerid, positionSec) {
  const sec = Math.max(0, Math.floor(Number(positionSec) || 0));
  const hours = Math.floor(sec / 3600);
  const minutes = Math.floor((sec % 3600) / 60);
  const seconds = sec % 60;
  return execKodiRpcBatch(node, [
    ["Player.Seek", { playerid, value: { time: { hours, minutes, seconds, milliseconds: 0 } } }],
  ]);
}

async function play(target, { streamUrl, media = {}, startAtSec = 0 } = {}) {
  const node = target._node;
  await ensureKodiRunning(node);
  const activeRes = await execKodiRpcBatch(node, [["Player.GetActivePlayers", null]]);
  const players = (activeRes[0] && activeRes[0].result) || [];
  const calls = [];
  for (const p of players) {
    if (p && p.playerid !== undefined) {
      calls.push(["Player.Stop", { playerid: p.playerid }]);
    }
  }
  calls.push(["Player.Open", { item: { file: streamUrl } }]);
  const res = await execKodiRpcBatch(node, calls);
  const openResp = res[res.length - 1];
  if (!openResp || openResp.error || openResp.result !== "OK") {
    throw new Error(`Kodi Player.Open failed: ${JSON.stringify(openResp)}`);
  }

  // For target-owned files/streams with startAtSec, wait briefly for player and seek
  if (startAtSec > 3 && (!media || media.timelineOwner !== "source")) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try {
        const act = await execKodiRpcBatch(node, [["Player.GetActivePlayers", null]]);
        const pl = (act[0] && act[0].result) || [];
        if (pl.length && pl[0].playerid !== undefined) {
          await seekKodiAbsolute(node, pl[0].playerid, startAtSec);
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  return { ok: true, launchMode: "kodi" };
}

async function pauseOrResume(target, action, params = {}) {
  const node = target._node;
  const playVal =
    typeof params.paused === "boolean"
      ? !params.paused
      : action === "resume" || action === "play"
        ? true
        : action === "pause"
          ? false
          : "toggle";
  const wantSettle = Boolean(params.waitSettle || typeof params.paused === "boolean");
  if (wantSettle && typeof playVal === "boolean") {
    const expectedSpeed = playVal ? 1 : 0;
    const pyCode = [
      "import socket, json, time",
      "dec = json.JSONDecoder()",
      "s = socket.create_connection(('127.0.0.1', 9090), timeout=4)",
      "s.settimeout(4)",
      "req_id = [0]",
      "def rpc(m, p=None):",
      "    req_id[0] += 1",
      "    rid = req_id[0]",
      "    req = {'jsonrpc': '2.0', 'id': rid, 'method': m}",
      "    if p is not None: req['params'] = p",
      "    s.sendall((json.dumps(req) + '\\n').encode())",
      "    raw_bytes = b''",
      "    while True:",
      "        d = s.recv(8192)",
      "        if not d: break",
      "        raw_bytes += d",
      "        txt = raw_bytes.decode('utf-8', 'replace')",
      "        pos = 0",
      "        while pos < len(txt):",
      "            while pos < len(txt) and txt[pos].isspace(): pos += 1",
      "            if pos >= len(txt): break",
      "            try:",
      "                obj, end = dec.raw_decode(txt, pos)",
      "                pos = end",
      "                if isinstance(obj, dict) and obj.get('id') == rid: return obj",
      "            except ValueError:",
      "                break",
      "    return {}",
      "act = rpc('Player.GetActivePlayers').get('result') or []",
      "pid = act[0]['playerid'] if act else 1",
      `play_val = ${playVal ? "True" : "False"}`,
      `exp_spd = ${expectedSpeed}`,
      "if not play_val:",
      "    if not act:",
      "        s.close()",
      "        print('__KODI_JSON__' + json.dumps({'mode': 'already-stopped', 'stoppedForPause': True, 'finalProps': {'result': {'speed': 0}}, 'pid': pid}))",
      "        raise SystemExit(0)",
      "    pp_reply = rpc('Player.PlayPause', {'playerid': pid, 'play': False})",
      "    if pp_reply.get('error'):",
      "        stop_reply = rpc('Player.Stop', {'playerid': pid})",
      "        s.close()",
      "        print('__KODI_JSON__' + json.dumps({'mode': 'stop-pause', 'stoppedForPause': True, 'playPauseReply': pp_reply, 'stopReply': stop_reply, 'finalProps': {'result': {'speed': 0}}, 'pid': pid}))",
      "        raise SystemExit(0)",
      "else:",
      "    if not act:",
      "        s.close()",
      "        print('__KODI_JSON__' + json.dumps({'mode': 'needs-reopen', 'needsReopen': True, 'finalProps': {'result': {'speed': 0}}, 'pid': pid}))",
      "        raise SystemExit(0)",
      "    pp_reply = rpc('Player.PlayPause', {'playerid': pid, 'play': True})",
      "final_props = rpc('Player.GetProperties', {'playerid': pid, 'properties': ['speed']})",
      "deadline = time.time() + 2.4",
      "resent = False",
      "start_t = time.time()",
      "while (final_props.get('result') or {}).get('speed') != exp_spd and time.time() < deadline:",
      "    if not resent and time.time() - start_t >= 1.05:",
      "        resent = True",
      "        pp_reply = rpc('Player.PlayPause', {'playerid': pid, 'play': play_val})",
      "    time.sleep(0.15)",
      "    final_props = rpc('Player.GetProperties', {'playerid': pid, 'properties': ['speed']})",
      "s.close()",
      "print('__KODI_JSON__' + json.dumps({'mode': 'playpause', 'playPauseReply': pp_reply, 'finalProps': final_props, 'pid': pid}))",
    ].join("\n");
    const scriptB64 = Buffer.from(pyCode, "utf8").toString("base64");
    const r = await execOnNode(node, `python3 -c "import base64;exec(base64.b64decode('${scriptB64}'))"`, 12000);
    if (r.exitCode !== 0) {
      throw new Error(r.stderr || r.stdout || `Kodi pause/resume exited with code ${r.exitCode}`);
    }
    const out = extractMarkedJson(r.stdout, "__KODI_JSON__");
    return {
      ok: true,
      action,
      mode: out.mode || "playpause",
      stoppedForPause: Boolean(out.stoppedForPause),
      needsReopen: Boolean(out.needsReopen),
      result: out.playPauseReply && out.playPauseReply.result,
      error: out.playPauseReply && out.playPauseReply.error,
      finalSpeed: out.finalProps && out.finalProps.result ? out.finalProps.result.speed : null,
    };
  }

  const activeRes = await execKodiRpcBatch(node, [["Player.GetActivePlayers", null]]);
  const players = (activeRes[0] && activeRes[0].result) || [];
  const pid = players[0] ? players[0].playerid : 1;
  const res = await execKodiRpcBatch(node, [["Player.PlayPause", { playerid: pid, play: playVal }]]);
  return { ok: true, action, result: res[0] && res[0].result };
}

async function pause(target, params = {}) {
  return pauseOrResume(target, "pause", params);
}

async function resume(target, params = {}) {
  return pauseOrResume(target, "resume", params);
}

async function stop(target) {
  const node = target._node;
  const activeRes = await execKodiRpcBatch(node, [["Player.GetActivePlayers", null]]);
  const players = (activeRes[0] && activeRes[0].result) || [];
  for (const p of players) {
    await execKodiRpcBatch(node, [["Player.Stop", { playerid: p.playerid }]]).catch(() => {});
  }
  return { ok: true, action: "stop" };
}

async function seek(target, params = {}) {
  const node = target._node;
  const activeRes = await execKodiRpcBatch(node, [["Player.GetActivePlayers", null]]);
  const players = (activeRes[0] && activeRes[0].result) || [];
  const pid = players[0] ? players[0].playerid : 1;
  if (params.positionSec !== undefined && params.positionSec !== null && params.positionSec !== "") {
    const res = await seekKodiAbsolute(node, pid, params.positionSec);
    return { ok: true, action: "seek", result: res[0] && res[0].result };
  }
  const sec = parseInt(params.seconds !== undefined ? params.seconds : params.deltaSec || "30", 10) || 30;
  const res = await execKodiRpcBatch(node, [["Player.Seek", { playerid: pid, value: { seconds: sec } }]]);
  return { ok: true, action: "seek", result: res[0] && res[0].result };
}

async function setVolume(target, params = {}) {
  const node = target._node;
  const vol = Math.min(100, Math.max(0, parseInt(params.volume, 10) || 0));
  const res = await execKodiRpcBatch(node, [["Application.SetVolume", { volume: vol }]]);
  return { ok: true, action: "volume", volume: res[0] && res[0].result };
}

async function getStatus(target) {
  const node = target._node;
  const res = await execKodiRpcBatch(node, [
    ["Player.GetActivePlayers", null],
    ["Application.GetProperties", { properties: ["volume", "muted"] }],
  ]);
  const players = (res[0] && res[0].result) || [];
  const appProps = (res[1] && res[1].result) || {};
  if (!players.length) {
    return { playing: false, volume: appProps.volume, muted: appProps.muted, positionSec: 0, durationSec: 0 };
  }
  const pid = players[0].playerid;
  const pRes = await execKodiRpcBatch(node, [
    ["Player.GetProperties", { playerid: pid, properties: ["time", "totaltime", "speed", "currentvideostream", "currentaudiostream"] }],
    ["Player.GetItem", { playerid: pid, properties: ["file", "title"] }],
  ]);
  const props = (pRes[0] && pRes[0].result) || {};
  const item = (pRes[1] && pRes[1].result && pRes[1].result.item) || {};
  const playingFile = item.file || "";
  return {
    playing: true,
    paused: props.speed === 0,
    targetId: target.id,
    targetLabel: target.label,
    targetKind: target.kind,
    speed: props.speed,
    time: props.time || null,
    totalTime: props.totaltime || null,
    positionSec: hmsToSec(props.time),
    durationSec: hmsToSec(props.totaltime),
    video: props.currentvideostream || null,
    audio: props.currentaudiostream || null,
    volume: appProps.volume,
    muted: appProps.muted,
    file: playingFile,
    title: item.title || item.label || null,
  };
}

module.exports = {
  execKodiRpcBatch,
  ensureKodiRunning,
  play,
  pause,
  resume,
  stop,
  seek,
  setVolume,
  getStatus,
};

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { execFile } = require("child_process");

const HOME = process.env.HOME || os.homedir();
const ENV_FILE = path.join(HOME, ".cluster", "node.env");

function loadClusterEnv() {
  const out = {};
  try {
    const raw = fs.readFileSync(ENV_FILE, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq < 1) continue;
      const k = trimmed.slice(0, eq).trim();
      let v = trimmed.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      out[k] = v;
    }
  } catch {}
  return out;
}

const clusterEnv = loadClusterEnv();
const AGENT_PORT = parseInt(process.env.AGENT_PORT || clusterEnv.AGENT_PORT || clusterEnv.PORT || "8080", 10) || 8080;
const CLUSTER_TOKEN = (process.env.CLUSTER_TOKEN || clusterEnv.CLUSTER_TOKEN || "").trim();
const SELF_NODE_ID = (process.env.NODE_ID || clusterEnv.NODE_ID || os.hostname().replace(/\.local$/i, "")).trim();

function httpJsonRequest({ hostname, port = 8080, path: reqPath, method = "GET", headers = {}, body = null, timeoutMs = 8000 }) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    let payload = null;
    if (body !== null && body !== undefined && method !== "GET" && method !== "HEAD") {
      payload = typeof body === "string" ? body : JSON.stringify(body);
      if (!reqHeaders["Content-Type"]) reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = String(Buffer.byteLength(payload));
    }
    const req = http.request(
      {
        hostname,
        port,
        path: reqPath,
        method,
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data = text;
          try {
            data = JSON.parse(text);
          } catch {}
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data });
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms (${hostname}:${port}${reqPath})`));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function getNodeHost(node) {
  if (!node) return null;
  if (node.nodeId === SELF_NODE_ID) return "127.0.0.1";
  if (node.lanIp && node.lanIp !== "unknown") return node.lanIp;
  if (node.hostname) return node.hostname;
  if (node.tailscaleIp) return node.tailscaleIp;
  return null;
}

async function execOnNode(node, command, timeoutMs = 15000) {
  const host = getNodeHost(node);
  if (!host) throw new Error(`No reachable host for node '${node && node.nodeId}'`);
  const port = node.port || 8080;
  const headers = {};
  if (CLUSTER_TOKEN) headers["X-Cluster-Token"] = CLUSTER_TOKEN;
  const r = await httpJsonRequest({
    hostname: host,
    port,
    path: "/api/exec",
    method: "POST",
    headers,
    body: { command, timeoutMs },
    timeoutMs: timeoutMs + 3000,
  });
  if (!r.ok) {
    throw new Error(`Node ${node.nodeId} /api/exec HTTP ${r.status}: ${JSON.stringify(r.data)}`);
  }
  return r.data;
}

async function httpNodeBridge(node, method, subPath, body = null, timeoutMs = 8000) {
  const host = getNodeHost(node);
  if (!host) throw new Error(`No reachable host for node '${node && node.nodeId}'`);
  const port = node.port || 8080;
  const headers = {};
  if (CLUSTER_TOKEN) headers["X-Cluster-Token"] = CLUSTER_TOKEN;
  return await httpJsonRequest({
    hostname: host,
    port,
    path: `/api/android${subPath}`,
    method,
    headers,
    body,
    timeoutMs,
  });
}

function runLocalBash(script, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    execFile("/bin/bash", ["-c", script], { timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || stdout || err.message).trim()));
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

function extractMarkedJson(stdout, marker = "__KODI_JSON__") {
  const raw = String(stdout || "");
  const idx = raw.lastIndexOf(marker);
  if (idx >= 0) {
    const firstLine = raw.slice(idx + marker.length).trim().split(/\r?\n/)[0].trim();
    return JSON.parse(firstLine || "[]");
  }
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const ch = lines[i][0];
    if (ch === "[" || ch === "{") {
      try {
        return JSON.parse(lines[i]);
      } catch {}
    }
  }
  return JSON.parse(raw.trim() || "[]");
}

function buildLinuxSessionPrefix(procsRegex = "gnome-shell|gnome-session|Xwayland|kwin|xfce4-session|lxsession") {
  return [
    `for _pid in $(pgrep -u "$(id -u)" -f "${procsRegex}" 2>/dev/null); do`,
    `  while IFS= read -r _kv; do`,
    `    case "$_kv" in`,
    `      DISPLAY=*|WAYLAND_DISPLAY=*|XDG_RUNTIME_DIR=*|DBUS_SESSION_BUS_ADDRESS=*|XAUTHORITY=*) export "$_kv" ;;`,
    `    esac`,
    `  done < <(tr '\\0' '\\n' < "/proc/$_pid/environ" 2>/dev/null || true)`,
    `  [ -n "\${DISPLAY:-}" ] || [ -n "\${WAYLAND_DISPLAY:-}" ] && break`,
    `done`,
    `export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"`,
    `[ -n "\${DISPLAY:-}" ] || [ ! -S /tmp/.X11-unix/X0 ] || export DISPLAY=:0`,
    `[ -n "\${DISPLAY:-}" ] || [ ! -S /tmp/.X11-unix/X1 ] || export DISPLAY=:1`,
    `[ -n "\${WAYLAND_DISPLAY:-}" ] || [ ! -S "$XDG_RUNTIME_DIR/wayland-0" ] || export WAYLAND_DISPLAY=wayland-0`,
    `export DBUS_SESSION_BUS_ADDRESS="\${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"`,
  ].join("\n");
}

module.exports = {
  HOME,
  AGENT_PORT,
  CLUSTER_TOKEN,
  SELF_NODE_ID,
  loadClusterEnv,
  httpJsonRequest,
  getNodeHost,
  execOnNode,
  httpNodeBridge,
  runLocalBash,
  extractMarkedJson,
  buildLinuxSessionPrefix,
};

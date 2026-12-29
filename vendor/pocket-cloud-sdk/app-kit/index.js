"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { ensureSelfSignedCert } = require("./tls-cert");
const {
  DEFAULT_SITE_CONFIG,
  resolveSiteConfigPath,
  loadSiteConfig,
  getEndpoint,
  getNodeId,
  getSiteSection,
} = require("./site-config");
const { resolveAppDataDir, resolveClusterToken } = require("./runtime");
const { createAgyClient } = require("./agy-client");
const { createLocalAiClient } = require("./local-ai");
const { normalizeForSpeech, truncateAtSentence } = require("./speech-text");
const { HUD_MQTT_TOPICS, createHudClient } = require("./hud-client");
const {
  NODE_CLASSES,
  ENDPOINT_ROLES,
  getNodeClass,
  isUserEndpoint,
  isComputeWorker,
  getPowerMode,
  getNodePresence,
  applyNodeClassDefaults,
} = require("./node-class");

const SECURITY_HEADERS = Object.freeze({
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
});

const MIME_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".stl": "model/stl",
  ".3mf": "application/vnd.ms-package.3dmanufacturing-3dmodel+xml",
  ".step": "application/step",
  ".stp": "application/step",
  ".m3u8": "application/vnd.apple.mpegurl",
  ".ts": "video/mp2t",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".ogg": "audio/ogg",
  ".ogv": "video/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".bin": "application/octet-stream",
});

const COMPRESSIBLE_MIME_RE = /^(?:text\/|application\/(?:javascript|json|xml)|image\/svg\+xml)/i;

function normalizeBasePath(raw) {
  const s = String(raw || "").trim();
  if (!s || s === "/") return "";
  const withLead = s.startsWith("/") ? s : "/" + s;
  return withLead.replace(/\/+$/, "");
}

function stripBasePath(pathname, basePath) {
  const cleanPath = String(pathname || "/");
  const bp = normalizeBasePath(basePath);
  if (!bp) return cleanPath;
  if (cleanPath === bp || cleanPath === bp + "/") return "/";
  if (cleanPath.startsWith(bp + "/")) return cleanPath.slice(bp.length);
  return cleanPath;
}

function acceptsGzip(req) {
  const enc = req && req.headers && req.headers["accept-encoding"];
  return typeof enc === "string" && /\bgzip\b/i.test(enc);
}

function sendJson(res, statusCode, payload, opts = {}) {
  const {
    req = null,
    cors = false,
    extraHeaders = null,
    cacheControl = "no-store",
    compress = true,
  } = opts || {};

  const bodyBuf = Buffer.from(JSON.stringify(payload), "utf8");
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    ...SECURITY_HEADERS,
    "Cache-Control": cacheControl,
  };
  if (cors) {
    headers["Access-Control-Allow-Origin"] = "*";
    headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization, X-Cluster-Token";
  }
  if (extraHeaders && typeof extraHeaders === "object") {
    Object.assign(headers, extraHeaders);
  }

  let outBuf = bodyBuf;
  if (compress && bodyBuf.length >= 1024 && acceptsGzip(req)) {
    outBuf = zlib.gzipSync(bodyBuf, { level: 6 });
    headers["Content-Encoding"] = "gzip";
    headers["Vary"] = "Accept-Encoding";
  }
  headers["Content-Length"] = String(outBuf.length);
  res.writeHead(statusCode, headers);
  res.end(req && req.method === "HEAD" ? undefined : outBuf);
}

function readBody(req, maxBytes = 1048576) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        try { req.destroy(); } catch {}
        reject(new Error(`Request body exceeded ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function readJsonBody(req, maxBytes = 1048576) {
  const sfs = String((req && req.headers && req.headers["sec-fetch-site"]) || "").trim().toLowerCase();
  if (sfs === "cross-site") {
    throw Object.assign(new Error("Blocked cross-site JSON request"), { statusCode: 403 });
  }
  const raw = await readBody(req, maxBytes);
  if (!raw || !raw.trim()) return {};
  return JSON.parse(raw);
}

function resolveSharedUiDir(appDir) {
  const base = path.resolve(appDir || process.cwd());
  const sdkDir = process.env.POCKET_CLOUD_SDK_DIR && process.env.POCKET_CLOUD_SDK_DIR.trim();
  const candidates = [
    sdkDir ? path.resolve(sdkDir, "ui-kit") : null,
    path.join(base, "lib", "_shared", "ui-kit"),
    path.join(base, "_shared", "ui-kit"),
    path.join(base, "vendor", "pocket-cloud-sdk", "ui-kit"),
    path.resolve(base, "..", "..", "shared", "ui-kit"),
    path.resolve(__dirname, "..", "ui-kit"),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      return dir;
    }
  }
  return null;
}

function serveStaticFile(rootDir, relPath, res, opts = {}) {
  const {
    req = null,
    cacheControl = "public, max-age=60",
    fallbackIndex = false,
    extraHeaders = null,
  } = opts || {};

  const absRoot = path.resolve(rootDir);
  const cleaned = String(relPath || "")
    .replace(/^\/+/, "")
    .split("?")[0];
  let safeRel = cleaned || "index.html";
  try {
    safeRel = decodeURIComponent(safeRel);
  } catch {}

  let target = path.resolve(absRoot, safeRel);
  if (target !== absRoot && !target.startsWith(absRoot + path.sep)) {
    sendJson(res, 403, { error: "Forbidden" }, { req });
    return false;
  }

  let st = null;
  try {
    st = fs.statSync(target);
  } catch {}
  if (st && st.isDirectory()) {
    target = path.join(target, "index.html");
    try {
      st = fs.statSync(target);
    } catch {
      st = null;
    }
  }

  if ((!st || !st.isFile()) && fallbackIndex) {
    const idx = path.join(absRoot, "index.html");
    try {
      const idxSt = fs.statSync(idx);
      if (idxSt.isFile()) {
        target = idx;
        st = idxSt;
      }
    } catch {}
  }

  if (!st || !st.isFile()) {
    sendJson(res, 404, { error: "Asset not found" }, { req });
    return false;
  }

  const ext = path.extname(target).toLowerCase();
  const mime = MIME_TYPES[ext] || "application/octet-stream";
  const buf = fs.readFileSync(target);
  const etag = `"${crypto.createHash("sha1").update(buf).digest("hex").slice(0, 16)}"`;

  const isMedia = /^(?:video|audio)\//i.test(mime);
  const baseHeaders = {
    "Content-Type": mime,
    "Cache-Control": ext === ".html" ? "no-cache" : cacheControl,
    ETag: etag,
    ...(isMedia ? { "Accept-Ranges": "bytes" } : {}),
    ...SECURITY_HEADERS,
  };
  if (extraHeaders && typeof extraHeaders === "object") {
    Object.assign(baseHeaders, extraHeaders);
  }

  const ifNoneMatch = req && req.headers && req.headers["if-none-match"];
  if (ifNoneMatch && String(ifNoneMatch).split(",").map((s) => s.trim()).includes(etag)) {
    res.writeHead(304, baseHeaders);
    res.end();
    return true;
  }

  const isHead = req && req.method === "HEAD";
  const rangeHeader = req && req.headers && req.headers.range;
  if (typeof rangeHeader === "string" && /^bytes=/i.test(rangeHeader) && !COMPRESSIBLE_MIME_RE.test(mime)) {
    const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
    if (m) {
      const total = buf.length;
      let start;
      let end;
      if (m[1] === "" && m[2] !== "") {
        const suffix = parseInt(m[2], 10);
        start = Math.max(0, total - suffix);
        end = total - 1;
      } else {
        start = m[1] === "" ? 0 : parseInt(m[1], 10);
        end = m[2] === "" ? total - 1 : Math.min(total - 1, parseInt(m[2], 10));
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
        res.writeHead(416, { ...baseHeaders, "Accept-Ranges": "bytes", "Content-Range": `bytes */${total}` });
        res.end();
        return true;
      }
      const chunk = buf.subarray(start, end + 1);
      res.writeHead(206, {
        ...baseHeaders,
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${start}-${end}/${total}`,
        "Content-Length": String(chunk.length),
      });
      res.end(isHead ? undefined : chunk);
      return true;
    }
  }

  let outBuf = buf;
  if (buf.length >= 1024 && COMPRESSIBLE_MIME_RE.test(mime) && acceptsGzip(req)) {
    outBuf = zlib.gzipSync(buf, { level: 6 });
    baseHeaders["Content-Encoding"] = "gzip";
    baseHeaders["Vary"] = "Accept-Encoding";
  }
  baseHeaders["Content-Length"] = String(outBuf.length);
  res.writeHead(200, baseHeaders);
  res.end(isHead ? undefined : outBuf);
  return true;
}

function serveSharedUiAsset(appDir, relPath, res, req = null) {
  const uiDir = resolveSharedUiDir(appDir);
  if (!uiDir) {
    sendJson(res, 404, { error: "Shared UI kit not found" }, { req });
    return false;
  }
  return serveStaticFile(uiDir, relPath, res, {
    req,
    cacheControl: "public, max-age=300",
  });
}

function resolveSharedPaperDir(appDir) {
  const base = path.resolve(appDir || process.cwd());
  const sdkDir = process.env.POCKET_CLOUD_SDK_DIR && process.env.POCKET_CLOUD_SDK_DIR.trim();
  const candidates = [
    sdkDir ? path.resolve(sdkDir, "paper-motion") : null,
    path.join(base, "lib", "_shared", "paper-motion"),
    path.join(base, "_shared", "paper-motion"),
    path.join(base, "vendor", "pocket-cloud-sdk", "paper-motion"),
    path.resolve(base, "..", "..", "shared", "paper-motion"),
    path.resolve(__dirname, "..", "paper-motion"),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      return dir;
    }
  }
  return null;
}

function serveSharedPaperAsset(appDir, relPath, res, req = null) {
  const pmDir = resolveSharedPaperDir(appDir);
  if (!pmDir) {
    sendJson(res, 404, { error: "Shared paper-motion kit not found" }, { req });
    return false;
  }
  return serveStaticFile(pmDir, relPath, res, {
    req,
    cacheControl: "public, max-age=300",
  });
}

function createStaticHandler({
  publicDir,
  appDir = null,
  basePath = "",
  fallbackIndex = false,
  cacheControl = "public, max-age=60",
} = {}) {
  const resolvedAppDir = appDir || path.resolve(publicDir, "..");
  return function handleStaticRequest(pathname, req, res) {
    const clean = stripBasePath(pathname, basePath);
    if (clean.startsWith("/shared-ui/")) {
      const rel = clean.slice("/shared-ui/".length);
      return serveSharedUiAsset(resolvedAppDir, rel, res, req);
    }
    if (clean.startsWith("/shared-paper/")) {
      const rel = clean.slice("/shared-paper/".length);
      return serveSharedPaperAsset(resolvedAppDir, rel, res, req);
    }
    const rel = clean === "/" ? "index.html" : clean.replace(/^\/+/, "");
    return serveStaticFile(publicDir, rel, res, {
      req,
      cacheControl,
      fallbackIndex,
    });
  };
}

module.exports = {
  SECURITY_HEADERS,
  MIME_TYPES,
  normalizeBasePath,
  stripBasePath,
  acceptsGzip,
  sendJson,
  readBody,
  readJsonBody,
  resolveSharedUiDir,
  resolveSharedPaperDir,
  serveStaticFile,
  serveSharedUiAsset,
  serveSharedPaperAsset,
  createStaticHandler,
  ensureSelfSignedCert,
  DEFAULT_SITE_CONFIG,
  resolveSiteConfigPath,
  loadSiteConfig,
  getEndpoint,
  getNodeId,
  getSiteSection,
  resolveAppDataDir,
  resolveClusterToken,
  createAgyClient,
  createLocalAiClient,
  normalizeForSpeech,
  truncateAtSentence,
  HUD_MQTT_TOPICS,
  createHudClient,
  NODE_CLASSES,
  ENDPOINT_ROLES,
  getNodeClass,
  isUserEndpoint,
  isComputeWorker,
  getPowerMode,
  getNodePresence,
  applyNodeClassDefaults,
};

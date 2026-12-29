"use strict";

const crypto = require("crypto");
const http = require("http");
const https = require("https");
const { getEndpoint } = require("./site-config");

function requestJson(urlStr, { method = "GET", headers = {}, body = null, timeoutMs = 4000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      return reject(err);
    }
    const mod = parsed.protocol === "https:" ? https : http;
    const reqHeaders = { Accept: "application/json", ...headers };
    let payload = null;
    if (body !== null && body !== undefined) {
      payload = typeof body === "string" ? body : JSON.stringify(body);
      if (!reqHeaders["Content-Type"]) reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = String(Buffer.byteLength(payload));
    }
    const req = mod.request(parsed, { method, headers: reqHeaders, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let data = null;
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          data = text;
        }
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          data,
        });
      });
    });
    req.on("timeout", () => req.destroy(new Error(`Timeout after ${timeoutMs}ms (${urlStr})`)));
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function parseJsonLoose(raw) {
  if (raw && typeof raw === "object") return raw;
  const text = String(raw || "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {}
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced) {
    try {
      return JSON.parse(fenced[1]);
    } catch {}
  }
  const objMatch = text.match(/\{[\s\S]*\}/);
  if (objMatch) {
    try {
      return JSON.parse(objMatch[0]);
    } catch {}
  }
  return null;
}

/**
 * Create a fail-open HTTP client for Pocket Cloud's local GPU AI services (Ollama, CUDA Whisper, Kokoro TTS).
 */
function createLocalAiClient(opts = {}) {
  const ollamaUrl = String(
    opts.ollamaUrl || process.env.LOCAL_AI_URL || process.env.OLLAMA_URL || getEndpoint("ollamaUrl", "http://127.0.0.1:11434")
  )
    .trim()
    .replace(/\/+$/, "");
  const whisperUrl = String(
    opts.whisperUrl || process.env.LOCAL_WHISPER_URL || process.env.WHISPER_URL || getEndpoint("whisperUrl", "http://127.0.0.1:8787/inference")
  ).trim();
  const ttsUrl = String(opts.ttsUrl || process.env.LOCAL_TTS_URL || getEndpoint("ttsUrl", "http://127.0.0.1:8880"))
    .trim()
    .replace(/\/+$/, "");

  async function health({ timeoutMs = 2500 } = {}) {
    const check = async (name, url, extract) => {
      const t0 = Date.now();
      try {
        const res = await requestJson(url, { method: "GET", timeoutMs });
        const latencyMs = Date.now() - t0;
        if (!res.ok) {
          return { ok: false, status: res.status, latencyMs, error: `HTTP ${res.status}` };
        }
        return { ok: true, status: res.status, latencyMs, ...(extract ? extract(res.data) : {}) };
      } catch (err) {
        return {
          ok: false,
          status: 0,
          latencyMs: Date.now() - t0,
          error: err && err.message ? err.message : `${name} unreachable`,
        };
      }
    };

    const whisperHealthUrl = whisperUrl.replace(/\/inference(?:\?.*)?$/, "/health");
    const [ollama, whisper, tts] = await Promise.all([
      check("ollama", `${ollamaUrl}/api/tags`, (d) => ({
        models: Array.isArray(d && d.models) ? d.models.map((m) => m.name) : [],
      })),
      check("whisper", whisperHealthUrl, (d) => ({
        statusText: (d && d.status) || "ok",
      })),
      check("tts", `${ttsUrl}/v1/audio/voices`, (d) => ({
        voices: Array.isArray(d && d.voices) ? d.voices.length : 0,
      })),
    ]);

    return {
      ok: Boolean(ollama.ok || whisper.ok || tts.ok),
      ollamaUrl,
      whisperUrl,
      ttsUrl,
      ollama,
      whisper,
      tts,
    };
  }

  async function embed(text, { model = "nomic-embed-text", timeoutMs = 5000 } = {}) {
    const input = String(text || "").trim();
    if (!input) return { ok: false, vector: null, dims: 0, latencyMs: 0, model, error: "Empty text" };
    const t0 = Date.now();
    try {
      const res = await requestJson(`${ollamaUrl}/api/embeddings`, {
        method: "POST",
        body: { model, prompt: input },
        timeoutMs,
      });
      const latencyMs = Date.now() - t0;
      const vector = res.data && Array.isArray(res.data.embedding) ? res.data.embedding : null;
      if (!res.ok || !vector || vector.length === 0) {
        return {
          ok: false,
          vector: null,
          dims: 0,
          latencyMs,
          model,
          error: (res.data && res.data.error) || `HTTP ${res.status}`,
        };
      }
      return { ok: true, vector, dims: vector.length, latencyMs, model };
    } catch (err) {
      return {
        ok: false,
        vector: null,
        dims: 0,
        latencyMs: Date.now() - t0,
        model,
        error: err && err.message ? err.message : "Embedding failed",
      };
    }
  }

  async function extractJson({ system = "", prompt = "", model = "qwen2.5:3b", timeoutMs = 8000, options = null } = {}) {
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) return { ok: false, data: null, latencyMs: 0, tokPerSec: null, model, error: "Empty prompt" };
    const messages = [];
    if (system) messages.push({ role: "system", content: String(system) });
    messages.push({ role: "user", content: cleanPrompt });

    const body = {
      model,
      stream: false,
      format: "json",
      messages,
    };
    if (options && typeof options === "object") {
      body.options = options;
    }

    const t0 = Date.now();
    try {
      const res = await requestJson(`${ollamaUrl}/api/chat`, {
        method: "POST",
        body,
        timeoutMs,
      });
      const latencyMs = Date.now() - t0;
      const content = res.data && res.data.message ? res.data.message.content : "";
      const parsed = parseJsonLoose(content);
      const evalCount = Number(res.data && res.data.eval_count) || 0;
      const evalDurationNs = Number(res.data && res.data.eval_duration) || 0;
      const tokPerSec =
        evalCount > 0 && evalDurationNs > 0 ? Number((evalCount / (evalDurationNs / 1e9)).toFixed(1)) : null;

      if (!res.ok || !parsed) {
        return {
          ok: false,
          data: null,
          latencyMs,
          tokPerSec,
          model,
          error: (res.data && res.data.error) || `Invalid JSON response (HTTP ${res.status})`,
        };
      }
      return { ok: true, data: parsed, latencyMs, tokPerSec, model };
    } catch (err) {
      return {
        ok: false,
        data: null,
        latencyMs: Date.now() - t0,
        tokPerSec: null,
        model,
        error: err && err.message ? err.message : "Local JSON extraction failed",
      };
    }
  }

  async function listVoices({ timeoutMs = 4000 } = {}) {
    const t0 = Date.now();
    try {
      const res = await requestJson(`${ttsUrl}/v1/audio/voices`, { method: "GET", timeoutMs });
      const latencyMs = Date.now() - t0;
      const voices = res.data && Array.isArray(res.data.voices) ? res.data.voices : [];
      if (!res.ok) {
        return { ok: false, voices: [], latencyMs, error: `HTTP ${res.status}` };
      }
      return { ok: true, voices, latencyMs };
    } catch (err) {
      return {
        ok: false,
        voices: [],
        latencyMs: Date.now() - t0,
        error: err && err.message ? err.message : "Failed to list TTS voices",
      };
    }
  }

  function synthesizeSpeechStream({
    input,
    voice = "af_heart",
    speed = 1.0,
    responseFormat = "pcm",
    model = "kokoro",
    signal = null,
    timeoutMs = 20000,
    ttsBaseUrl = null,
  } = {}) {
    const cleanInput = String(input || "").trim();
    const targetBase = String(ttsBaseUrl || ttsUrl).trim().replace(/\/+$/, "");
    if (!cleanInput) {
      return Promise.resolve({
        ok: false,
        status: 400,
        stream: null,
        contentType: "",
        abort: () => {},
        error: "Empty TTS input",
      });
    }
    if (signal && signal.aborted) {
      return Promise.resolve({
        ok: false,
        status: 0,
        stream: null,
        contentType: "",
        abort: () => {},
        error: "Aborted",
      });
    }

    return new Promise((resolve) => {
      let parsed;
      try {
        parsed = new URL(`${targetBase}/v1/audio/speech`);
      } catch (err) {
        return resolve({
          ok: false,
          status: 0,
          stream: null,
          contentType: "",
          abort: () => {},
          error: err && err.message ? err.message : "Invalid TTS URL",
        });
      }

      const mod = parsed.protocol === "https:" ? https : http;
      const payload = JSON.stringify({
        model: String(model || "kokoro"),
        input: cleanInput,
        voice: String(voice || "af_heart"),
        response_format: String(responseFormat || "pcm"),
        speed: Number.isFinite(Number(speed)) ? Math.max(0.5, Math.min(2.0, Number(speed))) : 1.0,
        stream: true,
      });

      let settled = false;
      let activeRes = null;
      const cleanupAbort = () => {
        if (signal && onAbort) {
          try { signal.removeEventListener("abort", onAbort); } catch {}
        }
      };

      const req = mod.request(
        parsed,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(payload)),
          },
          timeout: timeoutMs,
        },
        (res) => {
          activeRes = res;
          const status = res.statusCode || 0;
          const contentType = String(res.headers["content-type"] || "application/octet-stream");
          const abort = () => {
            cleanupAbort();
            try { req.destroy(); } catch {}
            try { res.destroy(); } catch {}
          };

          if (status < 200 || status >= 300) {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => {
              cleanupAbort();
              if (settled) return;
              settled = true;
              const errBody = Buffer.concat(chunks).toString("utf8").slice(0, 240);
              resolve({
                ok: false,
                status,
                stream: null,
                contentType,
                abort: () => {},
                error: errBody || `TTS HTTP ${status}`,
              });
            });
            res.on("error", (err) => {
              cleanupAbort();
              if (settled) return;
              settled = true;
              resolve({
                ok: false,
                status,
                stream: null,
                contentType,
                abort: () => {},
                error: err && err.message ? err.message : `TTS HTTP ${status}`,
              });
            });
            return;
          }

          res.on("close", cleanupAbort);
          res.on("end", cleanupAbort);
          if (!settled) {
            settled = true;
            resolve({
              ok: true,
              status,
              stream: res,
              contentType,
              abort,
            });
          }
        }
      );

      const onAbort = () => {
        cleanupAbort();
        try { req.destroy(new Error("Aborted")); } catch {}
        try { if (activeRes) activeRes.destroy(); } catch {}
        if (!settled) {
          settled = true;
          resolve({
            ok: false,
            status: 0,
            stream: null,
            contentType: "",
            abort: () => {},
            error: "Aborted",
          });
        }
      };

      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      req.on("timeout", () => {
        req.destroy(new Error(`TTS stream timeout after ${timeoutMs}ms`));
      });
      req.on("error", (err) => {
        cleanupAbort();
        if (settled) return;
        settled = true;
        resolve({
          ok: false,
          status: 0,
          stream: null,
          contentType: "",
          abort: () => {},
          error: err && err.message ? err.message : "TTS stream failed",
        });
      });

      req.write(payload);
      req.end();
    });
  }

  function transcribeAudio(wavBuf, { whisperEndpoint = null, timeoutMs = 15000, signal = null } = {}) {
    const targetUrl = String(whisperEndpoint || whisperUrl || "").trim();
    if (!Buffer.isBuffer(wavBuf) || wavBuf.length === 0) {
      return Promise.resolve({ ok: false, text: "", durationMs: 0, error: "Empty audio buffer" });
    }
    if (signal && signal.aborted) {
      return Promise.resolve({ ok: false, text: "", durationMs: 0, error: "Aborted" });
    }

    return new Promise((resolve) => {
      let parsed;
      try {
        parsed = new URL(targetUrl);
      } catch (err) {
        return resolve({
          ok: false,
          text: "",
          durationMs: 0,
          error: err && err.message ? err.message : "Invalid Whisper URL",
        });
      }

      const mod = parsed.protocol === "https:" ? https : http;
      const boundary = `----PocketCloudLocalAi${crypto.randomBytes(8).toString("hex")}`;
      const head = Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="file"; filename="audio.wav"\r\n` +
          `Content-Type: audio/wav\r\n\r\n`,
        "utf8"
      );
      const tail = Buffer.from(
        `\r\n--${boundary}\r\n` +
          `Content-Disposition: form-data; name="response_format"\r\n\r\njson\r\n` +
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="temperature"\r\n\r\n0.0\r\n` +
          `--${boundary}--\r\n`,
        "utf8"
      );
      const body = Buffer.concat([head, wavBuf, tail]);
      const t0 = Date.now();
      let settled = false;

      const cleanupAbort = () => {
        if (signal && onAbort) {
          try { signal.removeEventListener("abort", onAbort); } catch {}
        }
      };

      const req = mod.request(
        parsed,
        {
          method: "POST",
          headers: {
            "Content-Type": `multipart/form-data; boundary=${boundary}`,
            "Content-Length": String(body.length),
          },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            cleanupAbort();
            if (settled) return;
            settled = true;
            const durationMs = Date.now() - t0;
            const raw = Buffer.concat(chunks).toString("utf8");
            if (res.statusCode < 200 || res.statusCode >= 300) {
              return resolve({
                ok: false,
                text: "",
                durationMs,
                status: res.statusCode,
                error: raw.slice(0, 200) || `Whisper HTTP ${res.statusCode}`,
              });
            }
            let parsedBody = {};
            try {
              parsedBody = JSON.parse(raw);
            } catch {
              parsedBody = { text: raw };
            }
            resolve({
              ok: true,
              text: String(parsedBody.text || parsedBody.transcript || "").trim(),
              durationMs,
              raw: parsedBody,
            });
          });
        }
      );

      const onAbort = () => {
        cleanupAbort();
        try { req.destroy(new Error("Aborted")); } catch {}
        if (!settled) {
          settled = true;
          resolve({ ok: false, text: "", durationMs: Date.now() - t0, error: "Aborted" });
        }
      };
      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      req.on("timeout", () => req.destroy(new Error(`Whisper timeout after ${timeoutMs}ms`)));
      req.on("error", (err) => {
        cleanupAbort();
        if (settled) return;
        settled = true;
        resolve({
          ok: false,
          text: "",
          durationMs: Date.now() - t0,
          error: err && err.message ? err.message : "Whisper transcription failed",
        });
      });
      req.write(body);
      req.end();
    });
  }

  return {
    ollamaUrl,
    whisperUrl,
    ttsUrl,
    health,
    embed,
    extractJson,
    listVoices,
    synthesizeSpeechStream,
    transcribeAudio,
  };
}

module.exports = {
  createLocalAiClient,
};

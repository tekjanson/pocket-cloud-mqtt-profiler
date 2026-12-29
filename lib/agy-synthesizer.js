"use strict";

const http = require("http");
const { loadShared } = require("./shared-loader");
const { createAgyClient, resolveClusterToken } = loadShared("app-kit");
const { replicateJsonToPeers } = require("./config");
const { renderAiContextMarkdown } = require("./profiler");

const SAFE_ID_RE = /^[a-zA-Z0-9._-]+$/;

function createAgySynthesizer({
  clusterAgentUrl = "http://127.0.0.1:8080",
  db,
  getConfig,
  onSynthesisComplete = null,
  log = console.log,
  workspace = null,
} = {}) {
  const agentBase = String(clusterAgentUrl || "http://127.0.0.1:8080").replace(/\/+$/, "");
  const agy = createAgyClient({ clusterAgentUrl: agentBase, workspace });
  const activeRuns = new Map();

  function getClusterToken() {
    return resolveClusterToken();
  }

  function monitorRunToCompletion({ runId, windowDays, model }) {
    const target = new URL(`${agentBase}/api/agy/stream/${encodeURIComponent(runId)}`);
    const tok = getClusterToken();
    const headers = {};
    if (tok) headers["X-Cluster-Token"] = tok;

    let buf = "";
    let settled = false;

    const req = http.request(target, { method: "GET", headers }, (upRes) => {
      upRes.setEncoding("utf8");
      upRes.on("data", (chunk) => {
        buf += chunk;
        let sep;
        while ((sep = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          for (const line of block.split(/\r?\n/)) {
            if (!line.startsWith("data:")) continue;
            let ev;
            try {
              ev = JSON.parse(line.slice(5).trim());
            } catch {
              continue;
            }
            if (ev.type === "done" && !settled) {
              settled = true;
              const text = (ev.message && ev.message.text) || "";
              if (text.trim() && db) {
                const saved = db.saveAiProfile({
                  id: `syn-${runId}`,
                  createdTs: Date.now(),
                  windowDays,
                  kind: "ai_synthesis",
                  model: model || (ev.message && ev.message.model) || null,
                  agyRunId: runId,
                  summaryMd: text.trim(),
                });
                activeRuns.set(runId, { runId, status: "completed", synthesis: saved });
                const cfg = typeof getConfig === "function" ? getConfig() : {};
                replicateJsonToPeers("/api/ai/synthesis/sync", saved, cfg).catch(() => {});
                if (typeof onSynthesisComplete === "function") onSynthesisComplete(saved);
              } else {
                activeRuns.set(runId, { runId, status: "completed" });
              }
            } else if ((ev.type === "error" || ev.type === "cancelled") && !settled) {
              settled = true;
              activeRuns.set(runId, { runId, status: ev.type, error: ev.error || "AGY run failed" });
            }
          }
        }
      });
      upRes.on("end", () => {
        if (!settled) {
          activeRuns.set(runId, { runId, status: "ended" });
        }
      });
    });

    req.setTimeout(900000);
    req.on("error", (err) => {
      log(`[agy-synth] stream monitor error for ${runId}: ${err.message}`);
      activeRuns.set(runId, { runId, status: "error", error: err.message });
    });
    req.end();
  }

  async function startSynthesis({ profile, windowDays = 7, model = null } = {}) {
    const contextMd = renderAiContextMarkdown(profile, { budget: "deep" });
    const prompt = [
      `Analyze the following Pocket Cloud smart-home MQTT usage profile (${windowDays}-day window) and produce a clear, actionable behavioral dossier for AI assistants and household operators.`,
      "",
      "Structure your Markdown response with these sections:",
      "1. **Household Daily Rhythm & Occupancy Patterns** (wake/sleep/peak times, weekday vs weekend differences)",
      "2. **How Humans Actually Use Rooms & Controls** (physical buttons vs voice/app vs circadian/Node-RED automations, room hotspots)",
      "3. **Appliance & Energy Behavior** (coffee, TV, office workstation, garage door, EV charging patterns if present)",
      "4. **Observed Friction & Top Automation Recommendations** (repeated manual co-toggles, lighting opportunities, low-battery or noisy-topic alerts)",
      "5. **Data Confidence & Gaps** (what is solidly established vs still bootstrapping)",
      "",
      "Keep the analysis grounded strictly in the telemetry numbers below. Do not invent devices or times not supported by the data.",
      "",
      "---",
      contextMd,
    ].join("\n");

    const targetModel = model || "gemini-helium-medium";
    const data = await agy.startChat({
      prompt,
      model: targetModel,
      mode: "safe",
      source: "mqtt-profiler",
    });

    activeRuns.set(data.runId, { runId: data.runId, status: "running", startedAt: new Date().toISOString() });
    monitorRunToCompletion({ runId: data.runId, windowDays, model: targetModel });

    return {
      ok: true,
      runId: data.runId,
      sessionId: data.sessionId || null,
      hostNodeId: data.hostNodeId || null,
      windowDays,
    };
  }

  function proxyRunStream(runId, req, res) {
    const cleanRunId = String(runId || "").trim();
    if (!cleanRunId || !SAFE_ID_RE.test(cleanRunId)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Invalid runId" }));
      return;
    }

    const target = new URL(`${agentBase}/api/agy/stream/${encodeURIComponent(cleanRunId)}`);
    const tok = getClusterToken();
    const headers = {};
    if (tok) headers["X-Cluster-Token"] = tok;

    if (res.socket && typeof res.socket.setTimeout === "function") res.socket.setTimeout(0);
    if (req.socket && typeof req.socket.setTimeout === "function") req.socket.setTimeout(0);

    const upReq = http.request(target, { method: "GET", headers }, (upRes) => {
      if (upRes.socket && typeof upRes.socket.setTimeout === "function") upRes.socket.setTimeout(0);
      res.writeHead(upRes.statusCode || 200, {
        "Content-Type": upRes.headers["content-type"] || "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      upRes.pipe(res);
    });
    upReq.setTimeout(0);
    upReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    req.on("close", () => {
      try {
        upReq.destroy();
      } catch {}
    });
    upReq.end();
  }

  return {
    startSynthesis,
    proxyRunStream,
    getRunState: (runId) => activeRuns.get(runId) || null,
  };
}

module.exports = { createAgySynthesizer };

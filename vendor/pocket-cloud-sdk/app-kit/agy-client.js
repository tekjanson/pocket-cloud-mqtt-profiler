"use strict";

const http = require("http");
const https = require("https");
const { resolveClusterToken } = require("./runtime");

/**
 * Create a clean HTTP client for Pocket Cloud's Shared AGY Core (/api/agy/*).
 */
function createAgyClient({
  clusterAgentUrl = process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080",
  token = null,
  workspace = process.env.POCKET_CLOUD_AGY_WORKSPACE || "pocket-cloud",
} = {}) {
  const baseUrl = String(clusterAgentUrl || "http://127.0.0.1:8080").replace(/\/+$/, "");

  function getAuthToken() {
    if (token !== null && token !== undefined) return String(token).trim();
    return resolveClusterToken();
  }

  async function startChat({ prompt, model = null, mode = "auto", source = "app", workspaceOverride = null, timeoutMs = 15000 } = {}) {
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) {
      throw Object.assign(new Error("Missing AGY prompt"), { statusCode: 400 });
    }
    const headers = { "Content-Type": "application/json" };
    const tok = getAuthToken();
    if (tok) headers["X-Cluster-Token"] = tok;

    const res = await fetch(`${baseUrl}/api/agy/chat`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: cleanPrompt,
        workspace: workspaceOverride || workspace,
        model: model || undefined,
        mode,
        source,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.runId) {
      throw Object.assign(new Error(data.error || `AGY chat HTTP ${res.status}`), { statusCode: 502 });
    }
    return data;
  }

  function proxyRunStream(runId, req, res) {
    const cleanRunId = String(runId || "").replace(/[^a-zA-Z0-9._-]/g, "");
    if (!cleanRunId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "Invalid runId" }));
    }
    const target = new URL(`${baseUrl}/api/agy/stream/${encodeURIComponent(cleanRunId)}`);
    const headers = { Accept: "text/event-stream" };
    const tok = getAuthToken();
    if (tok) headers["X-Cluster-Token"] = tok;
    const client = target.protocol === "https:" ? https : http;

    const up = client.request(
      {
        hostname: target.hostname,
        port: target.port || (target.protocol === "https:" ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: "GET",
        headers,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode || 200, {
          "Content-Type": upRes.headers["content-type"] || "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        upRes.pipe(res);
      }
    );
    up.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `AGY stream proxy failed: ${err.message}` }));
      }
    });
    req.on("close", () => {
      try {
        up.destroy();
      } catch {}
    });
    up.end();
  }

  return {
    startChat,
    proxyRunStream,
  };
}

module.exports = {
  createAgyClient,
};

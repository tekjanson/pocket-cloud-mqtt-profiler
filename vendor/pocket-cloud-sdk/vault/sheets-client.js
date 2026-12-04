"use strict";

const crypto = require("crypto");
const fs = require("fs");
const https = require("https");
const os = require("os");
const path = require("path");

const SHEETS_BASE = "https://sheets.googleapis.com/v4/spreadsheets";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets";

function base64url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  return buf.toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function defaultServiceAccountPath() {
  return (
    process.env.GOOGLE_APPLICATION_CREDENTIALS ||
    path.join(os.homedir(), ".config", "gcloud", "waymark-service-account-key.json")
  );
}

function httpsRequestJson(urlStr, { method = "GET", headers = {}, body = null, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const reqHeaders = { Accept: "application/json", ...headers };
    let payload = null;
    if (body !== null && body !== undefined) {
      payload = typeof body === "string" ? body : JSON.stringify(body);
      if (!reqHeaders["Content-Type"]) reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = String(Buffer.byteLength(payload));
    }
    const req = https.request(u, { method, headers: reqHeaders, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let data = text;
        try {
          data = text ? JSON.parse(text) : {};
        } catch {}
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          data,
        });
      });
    });
    req.on("timeout", () => req.destroy(new Error(`Google Sheets request timed out (${method} ${u.pathname})`)));
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/**
 * Zero-dependency Google Sheets API v4 client authenticated via Service Account JWT.
 */
function createSheetsClient(opts = {}) {
  const serviceAccountPath = opts.serviceAccountPath || defaultServiceAccountPath();
  const requestJson = opts.httpRequestJson || httpsRequestJson;

  let cachedToken = null;
  let tokenExpiresAt = 0;

  function loadServiceAccount() {
    if (!fs.existsSync(serviceAccountPath)) {
      throw Object.assign(new Error(`Service account file not found at ${serviceAccountPath}`), { statusCode: 500 });
    }
    const parsed = JSON.parse(fs.readFileSync(serviceAccountPath, "utf8"));
    if (!parsed.client_email || !parsed.private_key) {
      throw new Error("Invalid Google service account JSON (missing client_email or private_key)");
    }
    return parsed;
  }

  function hasServiceAccount() {
    return fs.existsSync(serviceAccountPath);
  }

  async function getAccessToken() {
    if (cachedToken && Date.now() < tokenExpiresAt - 60000) {
      return cachedToken;
    }
    const sa = loadServiceAccount();
    const now = Math.floor(Date.now() / 1000);
    const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = base64url(
      JSON.stringify({
        iss: sa.client_email,
        scope: SHEETS_SCOPE,
        aud: TOKEN_URL,
        iat: now,
        exp: now + 3600,
      })
    );
    const unsigned = `${header}.${claims}`;
    const sig = base64url(crypto.sign("RSA-SHA256", Buffer.from(unsigned, "utf8"), sa.private_key));
    const assertion = `${unsigned}.${sig}`;

    const formBody = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }).toString();

    const res = await requestJson(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody,
    });
    if (!res.ok || !res.data || !res.data.access_token) {
      throw new Error(`Google OAuth token exchange failed (${res.status}): ${JSON.stringify(res.data)}`);
    }
    cachedToken = res.data.access_token;
    tokenExpiresAt = Date.now() + (Number(res.data.expires_in) || 3600) * 1000;
    return cachedToken;
  }

  async function getValues(spreadsheetId, range = "A1:Z200") {
    const token = await getAccessToken();
    const url = `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`;
    const res = await requestJson(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error(`Google Sheets read failed (${res.status}): ${JSON.stringify(res.data)}`);
    }
    return Array.isArray(res.data.values) ? res.data.values : [];
  }

  async function updateRange(spreadsheetId, range, values) {
    const token = await getAccessToken();
    const url = `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?valueInputOption=RAW`;
    const res = await requestJson(url, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}` },
      body: { range, majorDimension: "ROWS", values },
    });
    if (!res.ok) {
      throw new Error(`Google Sheets update failed (${res.status}): ${JSON.stringify(res.data)}`);
    }
    return res.data;
  }

  return {
    serviceAccountPath,
    hasServiceAccount,
    getValues,
    updateRange,
  };
}

module.exports = {
  defaultServiceAccountPath,
  createSheetsClient,
};

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  isEncrypted,
  encryptCell,
  decryptCell,
  generateVaultPassphrase,
  keyFingerprint,
} = require("./crypto");
const { createSheetsClient } = require("./sheets-client");

const SERVICE_SYNONYMS = {
  netflix: ["netflix"],
  youtube: ["youtube", "google"],
  disney: ["disney", "disney+", "disneyplus"],
  max: ["max", "hbo", "hbomax", "hbo max"],
  prime: ["prime", "prime video", "primevideo", "amazon"],
};

function defaultClusterDir() {
  return path.join(os.homedir(), ".cluster");
}

function findColumns(headers = []) {
  const lower = headers.map((h) => String(h || "").trim().toLowerCase());
  const findIdx = (patterns, fallback) => {
    const idx = lower.findIndex((h) => patterns.some((re) => re.test(h)));
    return idx >= 0 ? idx : fallback;
  };
  return {
    site: findIdx([/^(site|service|website|domain|app|account|platform)/], 0),
    username: findIdx([/^(user.?name|login|email|user|id)/], 1),
    password: findIdx([/^(password|passwd|secret|credential|pass)/], 2),
    url: findIdx([/^(url|link|web|address|href)/], 3),
    category: findIdx([/^(category|type|group|folder|tag)/], 4),
    notes: findIdx([/^(notes?|comment|detail|info|description)/], 5),
  };
}

function inferServiceId({ site, url, notes }) {
  const noteStr = String(notes || "");
  const explicit = noteStr.match(/service\s*=\s*([a-z0-9_-]+)/i);
  if (explicit) return explicit[1].toLowerCase();

  const hay = `${site || ""} ${url || ""}`.toLowerCase();
  for (const [svcId, terms] of Object.entries(SERVICE_SYNONYMS)) {
    if (terms.some((t) => hay.includes(t))) return svcId;
  }
  return null;
}

function colLetter(idx) {
  let n = idx + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/**
 * Create an air-gapped Pocket Cloud secret vault client backed by Waymark + local vault.key.
 */
function createVaultClient(opts = {}) {
  const clusterDir = opts.clusterDir || defaultClusterDir();
  const configPath = opts.configPath || path.join(clusterDir, "vault.json");
  const keyPath = opts.keyPath || path.join(clusterDir, "vault.key");
  const sheets = opts.sheetsClient || createSheetsClient({ serviceAccountPath: opts.serviceAccountPath });

  function getConfig() {
    try {
      if (!fs.existsSync(configPath)) return null;
      const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
      return parsed && parsed.sheetId ? parsed : null;
    } catch {
      return null;
    }
  }

  function saveConfig(cfg) {
    if (!cfg || !cfg.sheetId) {
      throw new Error("sheetId is required in vault config");
    }
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const next = {
      sheetId: String(cfg.sheetId).trim(),
      sheetUrl: String(cfg.sheetUrl || "").trim() || null,
      range: String(cfg.range || "A1:F200").trim(),
      createdAt: cfg.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(configPath, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    try { fs.chmodSync(configPath, 0o600); } catch {}
    return next;
  }

  function readLocalKey() {
    try {
      if (!fs.existsSync(keyPath)) return null;
      const raw = fs.readFileSync(keyPath, "utf8").trim();
      return raw || null;
    } catch {
      return null;
    }
  }

  function writeLocalKey(passphrase) {
    const clean = String(passphrase || "").trim();
    if (!clean) throw new Error("Passphrase cannot be empty");
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    fs.writeFileSync(keyPath, clean + "\n", { mode: 0o600 });
    try { fs.chmodSync(keyPath, 0o600); } catch {}
    return {
      keyPath,
      fingerprint: keyFingerprint(clean),
    };
  }

  function ensureLocalKey() {
    const existing = readLocalKey();
    if (existing) {
      return {
        created: false,
        keyPath,
        fingerprint: keyFingerprint(existing),
      };
    }
    const generated = generateVaultPassphrase();
    const res = writeLocalKey(generated);
    return {
      created: true,
      keyPath: res.keyPath,
      fingerprint: res.fingerprint,
    };
  }

  async function fetchParsedRows() {
    const cfg = getConfig();
    if (!cfg) {
      throw Object.assign(new Error("Vault is not initialized (run clusterctl secrets init)"), { statusCode: 404 });
    }
    const values = await sheets.getValues(cfg.sheetId, cfg.range || "A1:F200");
    const headers = Array.isArray(values[0]) ? values[0] : [];
    const cols = findColumns(headers);
    const entries = [];
    for (let r = 1; r < values.length; r += 1) {
      const row = Array.isArray(values[r]) ? values[r] : [];
      const site = String(row[cols.site] || "").trim();
      const username = String(row[cols.username] || "").trim();
      const password = String(row[cols.password] || "").trim();
      const url = String(row[cols.url] || "").trim();
      const category = String(row[cols.category] || "").trim();
      const notes = String(row[cols.notes] || "").trim();
      if (!site && !username && !password && !url) continue;
      entries.push({
        rowNumber: r + 1,
        site,
        serviceId: inferServiceId({ site, url, notes }),
        usernameRaw: username,
        passwordRaw: password,
        url,
        category,
        notes,
      });
    }
    return { cfg, cols, values, entries };
  }

  /**
   * Return LLM-safe vault metadata with zero plaintext credentials or keys.
   */
  async function getMetadataStatus() {
    const cfg = getConfig();
    const key = readLocalKey();
    const base = {
      configured: Boolean(cfg && cfg.sheetId),
      sheetId: cfg ? cfg.sheetId : null,
      sheetUrl: cfg ? cfg.sheetUrl : null,
      configPath,
      keyPath,
      keyPresent: Boolean(key),
      keyFingerprint: key ? keyFingerprint(key) : null,
      serviceAccountPresent: sheets.hasServiceAccount(),
      entries: [],
      error: null,
    };

    if (!cfg || !cfg.sheetId || !sheets.hasServiceAccount()) {
      return base;
    }

    try {
      const { entries } = await fetchParsedRows();
      base.entries = entries.map((e) => {
        const userEnc = isEncrypted(e.usernameRaw);
        const passEnc = isEncrypted(e.passwordRaw);
        let canDecrypt = true;
        if (passEnc) {
          canDecrypt = Boolean(key && decryptCell(key, cfg.sheetId, e.passwordRaw) !== null);
        }
        if (userEnc && canDecrypt) {
          canDecrypt = Boolean(key && decryptCell(key, cfg.sheetId, e.usernameRaw) !== null);
        }
        return {
          rowNumber: e.rowNumber,
          site: e.site,
          serviceId: e.serviceId,
          category: e.category,
          url: e.url,
          hasUsername: Boolean(e.usernameRaw),
          hasPassword: Boolean(e.passwordRaw),
          usernameEncrypted: userEnc,
          passwordEncrypted: passEnc,
          canDecrypt,
        };
      });
    } catch (err) {
      base.error = err.message;
    }
    return base;
  }

  function decryptField(key, sheetId, raw) {
    if (!raw) return "";
    if (!isEncrypted(raw)) return raw;
    if (!key) {
      throw Object.assign(new Error("Local vault.key is missing — cannot decrypt encrypted credential"), { statusCode: 500 });
    }
    const plain = decryptCell(key, sheetId, raw);
    if (plain === null) {
      throw Object.assign(new Error("Vault decryption failed (vault.key does not match sheet encryption password)"), {
        statusCode: 403,
      });
    }
    return plain;
  }

  /**
   * Runtime-only credential resolution (never call from LLM-facing responses).
   */
  async function resolveSecret(query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) throw Object.assign(new Error("Missing site or serviceId"), { statusCode: 400 });

    const { cfg, entries } = await fetchParsedRows();
    const key = readLocalKey();
    const match =
      entries.find((e) => e.serviceId && e.serviceId === q) ||
      entries.find((e) => e.site.toLowerCase() === q) ||
      entries.find((e) => e.site.toLowerCase().includes(q) || e.url.toLowerCase().includes(q));

    if (!match) {
      throw Object.assign(new Error(`No vault entry matching '${query}' found in Waymark vault`), { statusCode: 404 });
    }

    const username = decryptField(key, cfg.sheetId, match.usernameRaw);
    const password = decryptField(key, cfg.sheetId, match.passwordRaw);
    return {
      site: match.site,
      serviceId: match.serviceId,
      username,
      password,
      url: match.url,
      category: match.category,
      notes: match.notes,
    };
  }

  /**
   * Encrypt any unencrypted non-empty Password cells in the linked Waymark sheet in-place.
   */
  async function encryptPlaintextPasswords() {
    const key = readLocalKey();
    if (!key) {
      throw Object.assign(new Error("Local vault.key not found — run clusterctl secrets init or set-key first"), {
        statusCode: 400,
      });
    }
    const { cfg, cols, values } = await fetchParsedRows();
    if (values.length <= 1) {
      return { encryptedCount: 0, totalRows: 0 };
    }
    const passCol = cols.password;
    const passLetter = colLetter(passCol);
    let encryptedCount = 0;

    for (let r = 1; r < values.length; r += 1) {
      const row = Array.isArray(values[r]) ? values[r] : [];
      const raw = String(row[passCol] || "").trim();
      if (!raw || isEncrypted(raw)) continue;
      const enc = encryptCell(key, cfg.sheetId, raw);
      const cellRange = `${passLetter}${r + 1}`;
      await sheets.updateRange(cfg.sheetId, cellRange, [[enc]]);
      encryptedCount += 1;
    }

    return {
      encryptedCount,
      totalRows: values.length - 1,
    };
  }

  return {
    configPath,
    keyPath,
    getConfig,
    saveConfig,
    readLocalKey,
    writeLocalKey,
    ensureLocalKey,
    getMetadataStatus,
    resolveSecret,
    encryptPlaintextPasswords,
  };
}

module.exports = {
  findColumns,
  inferServiceId,
  createVaultClient,
};

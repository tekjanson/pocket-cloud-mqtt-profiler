"use strict";

const crypto = require("crypto");

const ENC_PREFIX = "\u{1F512}ENC:";
const PBKDF2_ITERATIONS = 100000;
const KEY_LEN = 32;
const IV_LEN = 12;
const TAG_LEN = 16;

function isEncrypted(value) {
  return typeof value === "string" && value.startsWith(ENC_PREFIX);
}

/**
 * Derive a 256-bit AES-GCM key matching Waymark's client-side PBKDF2 key derivation.
 */
function deriveSheetKey(passphrase, sheetId) {
  if (!passphrase || typeof passphrase !== "string") {
    throw new Error("Vault passphrase is required");
  }
  if (!sheetId || typeof sheetId !== "string") {
    throw new Error("Sheet ID is required for key derivation");
  }
  const salt = Buffer.from(`waymark-sheet-${sheetId}`, "utf8");
  return crypto.pbkdf2Sync(Buffer.from(passphrase, "utf8"), salt, PBKDF2_ITERATIONS, KEY_LEN, "sha256");
}

/**
 * Encrypt a plaintext string into Waymark's ENC_PREFIX base64 AES-256-GCM cell format.
 */
function encryptCell(passphrase, sheetId, plaintext) {
  if (plaintext === null || plaintext === undefined || plaintext === "") {
    return "";
  }
  const key = deriveSheetKey(passphrase, sheetId);
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const combined = Buffer.concat([iv, enc, tag]);
  return ENC_PREFIX + combined.toString("base64");
}

/**
 * Decrypt a Waymark ENC_PREFIX cell value; returns null if passphrase is wrong or data invalid.
 */
function decryptCell(passphrase, sheetId, encoded) {
  if (!isEncrypted(encoded)) return encoded;
  try {
    const raw = Buffer.from(encoded.slice(ENC_PREFIX.length), "base64");
    if (raw.length < IV_LEN + TAG_LEN) return null;
    const iv = raw.subarray(0, IV_LEN);
    const tag = raw.subarray(raw.length - TAG_LEN);
    const ciphertext = raw.subarray(IV_LEN, raw.length - TAG_LEN);
    const key = deriveSheetKey(passphrase, sheetId);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plain.toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Generate a high-entropy URL-safe vault passphrase suitable for Waymark and ~/.cluster/vault.key.
 */
function generateVaultPassphrase() {
  return crypto.randomBytes(24).toString("base64url");
}

/**
 * Compute a short non-reversible fingerprint of a passphrase for safe display.
 */
function keyFingerprint(passphrase) {
  if (!passphrase || typeof passphrase !== "string") return null;
  return crypto.createHash("sha256").update(passphrase, "utf8").digest("hex").slice(0, 12);
}

/**
 * Scrub any known secret values from a log or output string.
 */
function redactSecrets(text, secretValues = []) {
  let out = String(text == null ? "" : text);
  for (const val of secretValues) {
    const s = String(val || "");
    if (s.length >= 2) {
      out = out.split(s).join("[REDACTED]");
    }
  }
  return out;
}

module.exports = {
  ENC_PREFIX,
  PBKDF2_ITERATIONS,
  isEncrypted,
  deriveSheetKey,
  encryptCell,
  decryptCell,
  generateVaultPassphrase,
  keyFingerprint,
  redactSecrets,
};

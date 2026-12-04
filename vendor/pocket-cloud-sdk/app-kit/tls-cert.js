"use strict";

const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

/**
 * Resolve Cluster Root CA leaf cert or generate/reuse a local self-signed TLS cert.
 */
function ensureSelfSignedCert({
  certDir,
  lanIp = "127.0.0.1",
  hostname = "pocket-cloud.local",
  extraDns = [],
  clusterTlsDir = null,
} = {}) {
  const sharedTlsDir = path.resolve(clusterTlsDir || path.join(os.homedir(), ".cluster", "tls"));
  const sharedCertPath = path.join(sharedTlsDir, "server.crt");
  const sharedKeyPath = path.join(sharedTlsDir, "server.key");
  try {
    if (fs.existsSync(sharedCertPath) && fs.existsSync(sharedKeyPath)) {
      return {
        key: fs.readFileSync(sharedKeyPath),
        cert: fs.readFileSync(sharedCertPath),
        keyPath: sharedKeyPath,
        certPath: sharedCertPath,
        source: "cluster-ca",
      };
    }
  } catch {}

  if (!certDir) return null;
  const keyPath = path.join(certDir, "key.pem");
  const certPath = path.join(certDir, "cert.pem");
  const sanPath = path.join(certDir, "san.txt");

  const dnsNames = Array.from(
    new Set(
      [hostname, "pocket-cloud.local", "localhost", ...(Array.isArray(extraDns) ? extraDns : [])]
        .map((d) => String(d || "").trim())
        .filter(Boolean)
    )
  );
  const ipList = Array.from(
    new Set([lanIp, "127.0.0.1"].map((ip) => String(ip || "").trim()).filter(Boolean))
  );
  const expectedSan = [
    ...ipList.map((ip) => `IP:${ip}`),
    ...dnsNames.map((dns) => `DNS:${dns}`),
  ].join(",");

  try {
    fs.mkdirSync(certDir, { recursive: true, mode: 0o700 });
    const hasExisting =
      fs.existsSync(keyPath) &&
      fs.existsSync(certPath) &&
      fs.existsSync(sanPath) &&
      fs.readFileSync(sanPath, "utf8").trim() === expectedSan;

    if (!hasExisting) {
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-keyout",
          keyPath,
          "-out",
          certPath,
          "-days",
          "365",
          "-subj",
          `/CN=${dnsNames[0] || "pocket-cloud.local"}`,
          "-addext",
          `subjectAltName=${expectedSan}`,
        ],
        { stdio: "pipe", timeout: 15000 }
      );
      fs.writeFileSync(sanPath, expectedSan + "\n", "utf8");
      try { fs.chmodSync(keyPath, 0o600); } catch {}
    }

    return {
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
      keyPath,
      certPath,
      source: "self-signed",
    };
  } catch {
    return null;
  }
}

module.exports = {
  ensureSelfSignedCert,
};

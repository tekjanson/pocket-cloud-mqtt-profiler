"use strict";

const NODE_CLASSES = Object.freeze({
  WORKER: "worker",
  ENDPOINT: "endpoint",
});

const ENDPOINT_ROLES = Object.freeze([
  "endpoint",
  "user-endpoint",
  "client",
  "mobile-endpoint",
  "vip-input",
]);

const ENDPOINT_CLASS_VALUES = new Set(["endpoint", "user-endpoint", "client"]);
const ENDPOINT_ROLE_SET = new Set(ENDPOINT_ROLES);

function readRoles(node) {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node.roles) && node.roles.length) return node.roles;
  if (node.inventory && Array.isArray(node.inventory.roles) && node.inventory.roles.length) {
    return node.inventory.roles;
  }
  if (node.status && Array.isArray(node.status.roles) && node.status.roles.length) {
    return node.status.roles;
  }
  return [];
}

function getNodeClass(node) {
  if (!node || typeof node !== "object") return NODE_CLASSES.WORKER;
  const rawClass =
    node.nodeClass ||
    (node.inventory && node.inventory.nodeClass) ||
    (node.status && node.status.nodeClass) ||
    null;
  if (rawClass) {
    const norm = String(rawClass).trim().toLowerCase();
    if (ENDPOINT_CLASS_VALUES.has(norm)) return NODE_CLASSES.ENDPOINT;
    if (norm === NODE_CLASSES.WORKER) return NODE_CLASSES.WORKER;
  }
  const roles = readRoles(node);
  for (const r of roles) {
    if (ENDPOINT_ROLE_SET.has(String(r || "").trim().toLowerCase())) {
      return NODE_CLASSES.ENDPOINT;
    }
  }
  return NODE_CLASSES.WORKER;
}

function isUserEndpoint(node) {
  return getNodeClass(node) === NODE_CLASSES.ENDPOINT;
}

function isComputeWorker(node) {
  return !isUserEndpoint(node);
}

function getPowerMode(node) {
  const raw =
    (node && node.powerMode) ||
    (node && node.inventory && node.inventory.powerMode) ||
    (node && node.status && node.status.powerMode) ||
    null;
  if (raw) return String(raw).trim();
  return isUserEndpoint(node) ? "battery-mobile" : "always-on";
}

function getNodePresence(node) {
  const online = Boolean(node && node.online);
  if (isUserEndpoint(node)) {
    return online
      ? { state: "active", label: "Active", isExpectedOffline: false }
      : { state: "asleep", label: "Asleep", isExpectedOffline: true };
  }
  return online
    ? { state: "online", label: "Online", isExpectedOffline: false }
    : { state: "offline", label: "Offline", isExpectedOffline: false };
}

function applyNodeClassDefaults(node, targetClass) {
  const normTarget = ENDPOINT_CLASS_VALUES.has(String(targetClass || "").trim().toLowerCase())
    ? NODE_CLASSES.ENDPOINT
    : NODE_CLASSES.WORKER;
  const existingRoles = Array.isArray(node && node.roles) ? node.roles.map((r) => String(r).trim()).filter(Boolean) : [];

  if (normTarget === NODE_CLASSES.ENDPOINT) {
    const filtered = existingRoles.filter(
      (r) => r.toLowerCase() !== "worker" && r.toLowerCase() !== "web" && !ENDPOINT_ROLE_SET.has(r.toLowerCase())
    );
    return {
      nodeClass: NODE_CLASSES.ENDPOINT,
      powerMode: "battery-mobile",
      haEligible: false,
      roles: ["endpoint", ...filtered],
    };
  }

  const filtered = existingRoles.filter((r) => !ENDPOINT_ROLE_SET.has(r.toLowerCase()));
  if (!filtered.some((r) => r.toLowerCase() === "worker")) {
    filtered.push("worker");
  }
  return {
    nodeClass: NODE_CLASSES.WORKER,
    powerMode: "always-on",
    haEligible:
      node && (!node.platform || node.platform === "android") && Number(node.agentPort || 8080) === 8080,
    roles: filtered,
  };
}

module.exports = {
  NODE_CLASSES,
  ENDPOINT_ROLES,
  getNodeClass,
  isUserEndpoint,
  isComputeWorker,
  getPowerMode,
  getNodePresence,
  applyNodeClassDefaults,
};

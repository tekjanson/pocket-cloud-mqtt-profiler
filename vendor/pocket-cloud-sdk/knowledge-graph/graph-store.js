"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { GRAPH_VERSION, isCriticalDeviceTarget, slugify } = require("./schema");
const { BUILTIN_ACTIONS } = require("./builtin-actions");

function cloneJson(v) {
  return JSON.parse(JSON.stringify(v));
}

function createEmptyOverrides() {
  return {
    nodePatches: {},
    addedNodes: {},
    addedEdges: [],
    removedEdges: [],
    dismissedProposals: [],
  };
}

function createEmptyInferences() {
  return {
    generatedAt: null,
    inferredEdgeCount: 0,
    appliedInferences: [],
    contradictions: [],
    proposals: [],
    questions: [],
  };
}

function createEmptyVersionControl() {
  return {
    generatedAt: null,
    gitHead: null,
    gitBranch: null,
    core: {},
    sharedLibs: {},
    apps: {},
    driftCount: 0,
    totalReleases: 0,
  };
}

function createEmptyGraphState() {
  const now = new Date().toISOString();
  return {
    version: GRAPH_VERSION,
    updatedAt: now,
    syncedAt: null,
    fingerprint: null,
    sources: {},
    nodes: {},
    edges: [],
    actions: {},
    inferences: createEmptyInferences(),
    versionControl: createEmptyVersionControl(),
    history: [],
    overrides: createEmptyOverrides(),
  };
}

function getByDotPath(root, dotPath) {
  const parts = String(dotPath || "").split(".").filter(Boolean);
  let cur = root;
  for (const part of parts) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

function renderTemplateValue(val, context) {
  if (typeof val === "string") {
    const exactMatch = val.match(/^\{\{([a-zA-Z0-9_.-]+)\}\}$/);
    if (exactMatch) {
      const bound = context[exactMatch[1]];
      return bound === undefined ? "" : bound;
    }
    return val.replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (_, key) => {
      const bound = context[key];
      return bound === undefined || bound === null ? "" : String(bound);
    });
  }
  if (Array.isArray(val)) {
    return val.map((item) => renderTemplateValue(item, context));
  }
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      const rendered = renderTemplateValue(v, context);
      if (rendered !== "" && rendered !== undefined && rendered !== null) {
        out[k] = rendered;
      }
    }
    return out;
  }
  return val;
}

class KnowledgeGraphStore {
  constructor(opts = {}) {
    const defaultPath =
      process.env.POCKET_CLOUD_GRAPH_PATH ||
      path.resolve(__dirname, "..", "..", ".cluster", "knowledge-graph.json");
    this.filePath = opts.filePath || defaultPath;
    this.state = createEmptyGraphState();
    this._loaded = false;
  }

  ensureLoaded() {
    if (!this._loaded) {
      this.load();
    }
    return this.state;
  }

  load() {
    this._loaded = true;
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          this.state = {
            ...createEmptyGraphState(),
            ...parsed,
            nodes: parsed.nodes && typeof parsed.nodes === "object" ? parsed.nodes : {},
            edges: Array.isArray(parsed.edges) ? parsed.edges : [],
            actions: parsed.actions && typeof parsed.actions === "object" ? parsed.actions : {},
            inferences: {
              ...createEmptyInferences(),
              ...(parsed.inferences && typeof parsed.inferences === "object" ? parsed.inferences : {}),
            },
            versionControl: {
              ...createEmptyVersionControl(),
              ...(parsed.versionControl && typeof parsed.versionControl === "object" ? parsed.versionControl : {}),
            },
            history: Array.isArray(parsed.history) ? parsed.history : [],
            overrides: {
              ...createEmptyOverrides(),
              ...(parsed.overrides && typeof parsed.overrides === "object" ? parsed.overrides : {}),
              nodePatches:
                parsed.overrides && parsed.overrides.nodePatches && typeof parsed.overrides.nodePatches === "object"
                  ? parsed.overrides.nodePatches
                  : {},
              addedNodes:
                parsed.overrides && parsed.overrides.addedNodes && typeof parsed.overrides.addedNodes === "object"
                  ? parsed.overrides.addedNodes
                  : {},
              addedEdges:
                parsed.overrides && Array.isArray(parsed.overrides.addedEdges) ? parsed.overrides.addedEdges : [],
              removedEdges:
                parsed.overrides && Array.isArray(parsed.overrides.removedEdges) ? parsed.overrides.removedEdges : [],
              dismissedProposals:
                parsed.overrides && Array.isArray(parsed.overrides.dismissedProposals) ? parsed.overrides.dismissedProposals : [],
            },
          };
          return this.state;
        }
      }
    } catch {}
    this.state = createEmptyGraphState();
    this.seedBuiltinActions();
    return this.state;
  }

  save() {
    this.ensureLoaded();
    this.state.updatedAt = new Date().toISOString();
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, this.filePath);
    return this.state;
  }

  seedBuiltinActions() {
    this.ensureLoaded();
    for (const def of BUILTIN_ACTIONS) {
      const existing = this.state.actions[def.id];
      const existingStats = (existing && existing.stats) || {
        successCount: 0,
        failureCount: 0,
        lastVerifiedAt: null,
        lastError: null,
        avgLatencyMs: null,
        graphFingerprint: null,
      };
      this.state.actions[def.id] = {
        ...cloneJson(def),
        source: existing && existing.source === "learned" ? "learned" : "builtin",
        stats: existingStats,
      };
    }
  }

  resetTopology() {
    this.ensureLoaded();
    this.state.nodes = {};
    this.state.edges = [];
    this.seedBuiltinActions();
  }

  upsertNode({ id, type, label, aliases = [], tags = [], attrs = {} }) {
    this.ensureLoaded();
    if (!id || !type) throw new Error("upsertNode requires id and type");
    const prev = this.state.nodes[id];
    const mergedAliases = Array.from(
      new Set([...(prev ? prev.aliases || [] : []), ...(aliases || [])].filter(Boolean).map(String))
    );
    const mergedTags = Array.from(
      new Set([...(prev ? prev.tags || [] : []), ...(tags || [])].filter(Boolean).map(String))
    );
    const node = {
      id: String(id),
      type: String(type),
      label: String(label || (prev && prev.label) || id),
      aliases: mergedAliases,
      tags: mergedTags,
      attrs: { ...(prev ? prev.attrs : {}), ...(attrs || {}) },
      updatedAt: new Date().toISOString(),
    };
    this.state.nodes[node.id] = node;
    return node;
  }

  upsertEdge({ from, to, type, attrs = {} }) {
    this.ensureLoaded();
    if (!from || !to || !type) throw new Error("upsertEdge requires from, to, and type");
    const id = `${from}|${type}|${to}`;
    const idx = this.state.edges.findIndex((e) => e.id === id);
    const edge = {
      id,
      from: String(from),
      to: String(to),
      type: String(type),
      attrs: { ...(idx >= 0 ? this.state.edges[idx].attrs : {}), ...(attrs || {}) },
    };
    if (idx >= 0) this.state.edges[idx] = edge;
    else this.state.edges.push(edge);
    return edge;
  }

  getNode(id) {
    this.ensureLoaded();
    return this.state.nodes[id] || null;
  }

  findNodes({ type = null, query = null, room = null, host = null, tag = null, limit = 50 } = {}) {
    this.ensureLoaded();
    const q = query ? String(query).trim().toLowerCase() : "";
    const roomSlug = room ? slugify(room) : null;
    const hostId = host ? String(host).replace(/^host:/, "") : null;
    const out = [];

    let allowedByRoom = null;
    if (roomSlug) {
      allowedByRoom = new Set();
      for (const e of this.state.edges) {
        if (e.type === "LOCATED_IN" && (e.to === `room:${roomSlug}` || e.to === room)) {
          allowedByRoom.add(e.from);
        }
      }
    }

    let allowedByHost = null;
    if (hostId) {
      allowedByHost = new Set([`host:${hostId}`]);
      for (const e of this.state.edges) {
        if ((e.type === "HOSTS" || e.type === "STANDBY_FOR") && (e.from === `host:${hostId}` || e.from === hostId)) {
          allowedByHost.add(e.to);
        }
      }
    }

    for (const node of Object.values(this.state.nodes)) {
      if (type && node.type !== type) continue;
      if (tag && !(node.tags || []).includes(tag)) continue;
      if (allowedByRoom && !allowedByRoom.has(node.id) && node.attrs.roomId !== roomSlug && node.attrs.roomId !== room) {
        continue;
      }
      if (allowedByHost && !allowedByHost.has(node.id) && node.attrs.nodeId !== hostId && node.attrs.activeHost !== hostId) {
        continue;
      }
      if (q) {
        const hay = [
          node.id,
          node.label,
          node.type,
          ...(node.aliases || []),
          ...(node.tags || []),
          node.attrs && node.attrs.roomName,
          node.attrs && node.attrs.entityId,
          node.attrs && node.attrs.lanIp,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) continue;
      }
      out.push(node);
      if (out.length >= limit) break;
    }
    return out;
  }

  neighbors(nodeId, { direction = "both", edgeTypes = null, depth = 1 } = {}) {
    this.ensureLoaded();
    const resolvedId = this.resolveNodeId(nodeId);
    if (!resolvedId) return { node: null, neighbors: [], edges: [] };
    const typeFilter = Array.isArray(edgeTypes) && edgeTypes.length ? new Set(edgeTypes) : null;
    const maxDepth = Math.min(Math.max(Number(depth) || 1, 1), 4);

    const visited = new Set([resolvedId]);
    const matchedEdges = [];
    let frontier = [resolvedId];

    for (let d = 0; d < maxDepth && frontier.length > 0; d++) {
      const next = [];
      for (const cur of frontier) {
        for (const e of this.state.edges) {
          if (typeFilter && !typeFilter.has(e.type)) continue;
          const matchesOut = (direction === "out" || direction === "both") && e.from === cur;
          const matchesIn = (direction === "in" || direction === "both") && e.to === cur;
          if (!matchesOut && !matchesIn) continue;
          matchedEdges.push(e);
          const other = matchesOut ? e.to : e.from;
          if (!visited.has(other)) {
            visited.add(other);
            next.push(other);
          }
        }
      }
      frontier = next;
    }

    visited.delete(resolvedId);
    const neighborNodes = Array.from(visited)
      .map((id) => this.state.nodes[id])
      .filter(Boolean);

    return {
      node: this.state.nodes[resolvedId] || null,
      neighbors: neighborNodes,
      edges: matchedEdges,
    };
  }

  impactAnalysis(nodeId, { maxDepth = 4 } = {}) {
    this.ensureLoaded();
    const startId = this.resolveNodeId(nodeId);
    if (!startId) {
      return { ok: false, error: `Unknown node '${nodeId}'`, impactedNodes: [], paths: [], criticalWarnings: [] };
    }

    const impactedMap = new Map();
    const paths = [];
    const criticalWarnings = [];
    const startNode = this.state.nodes[startId];
    if (startNode && startNode.attrs && startNode.attrs.criticalWarning) {
      criticalWarnings.push(startNode.attrs.criticalWarning);
    }

    const queue = [{ id: startId, depth: 0, path: [startId] }];
    const visited = new Set([startId]);

    while (queue.length > 0) {
      const cur = queue.shift();
      if (cur.depth >= maxDepth) continue;

      for (const e of this.state.edges) {
        let target = null;
        let reason = null;
        // Forward impact: start node POWERS or HOSTS target
        if (e.from === cur.id && (e.type === "POWERS" || e.type === "HOSTS")) {
          target = e.to;
          reason = `${cur.id} --${e.type}--> ${target}`;
        }
        // Reverse dependency impact: dependent DEPENDS_ON or USES_LIB cur.id
        else if (e.to === cur.id && (e.type === "DEPENDS_ON" || e.type === "USES_LIB")) {
          target = e.from;
          reason = `${target} --${e.type}--> ${cur.id}`;
        }
        // Provider casts to targets or publishes to topics
        else if (e.from === cur.id && e.type === "CASTS_TO") {
          target = e.to;
          reason = `${cur.id} --CASTS_TO--> ${target}`;
        }

        if (!target || visited.has(target)) continue;
        visited.add(target);
        const targetNode = this.state.nodes[target];
        const nextPath = [...cur.path, reason];
        if (targetNode) {
          impactedMap.set(target, {
            id: targetNode.id,
            type: targetNode.type,
            label: targetNode.label,
            depth: cur.depth + 1,
            via: reason,
          });
          if (targetNode.attrs && targetNode.attrs.criticalWarning) {
            criticalWarnings.push(targetNode.attrs.criticalWarning);
          }
        }
        paths.push(nextPath);
        queue.push({ id: target, depth: cur.depth + 1, path: nextPath });
      }
    }

    return {
      ok: true,
      root: startNode,
      impactedCount: impactedMap.size,
      impactedNodes: Array.from(impactedMap.values()),
      paths,
      criticalWarnings: Array.from(new Set(criticalWarnings)),
    };
  }

  resolveNodeId(rawId) {
    this.ensureLoaded();
    const s = String(rawId || "").trim();
    if (!s) return null;
    if (this.state.nodes[s]) return s;
    const low = s.toLowerCase();
    for (const prefix of [
      "host:",
      "singleton:",
      "app:",
      "shared_lib:",
      "docker_container:",
      "device:",
      "device_group:",
      "bim_asset:",
      "room:",
      "floor:",
      "media_target:",
      "media_provider:",
      "mqtt_topic:",
      "integration:",
      "automation:",
      "tool:",
    ]) {
      if (this.state.nodes[prefix + s]) return prefix + s;
      if (this.state.nodes[prefix + slugify(s)]) return prefix + slugify(s);
    }
    for (const n of Object.values(this.state.nodes)) {
      if (n.label.toLowerCase() === low) return n.id;
      if ((n.aliases || []).some((a) => a.toLowerCase() === low)) return n.id;
    }
    return null;
  }

  computeFingerprint() {
    this.ensureLoaded();
    const payload = {
      hosts: Object.values(this.state.nodes)
        .filter((n) => n.type === "host")
        .map((n) => ({
          id: n.id,
          lanIp: n.attrs.lanIp || null,
          tailscaleIp: n.attrs.tailscaleIp || null,
          port: n.attrs.agentPort || 8080,
          online: n.attrs.online !== undefined ? Boolean(n.attrs.online) : null,
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
      singletons: Object.values(this.state.nodes)
        .filter((n) => n.type === "singleton")
        .map((n) => ({
          id: n.id,
          activeHost: n.attrs.activeHost || null,
          lanIp: n.attrs.lanIp || null,
          port: n.attrs.port || null,
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
      apps: Object.values(this.state.nodes)
        .filter((n) => n.type === "app")
        .map((n) => ({
          id: n.id,
          url: n.attrs.url || null,
          primaryHost: n.attrs.primaryHost || null,
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    };
    return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
  }

  resolveBindings(graphBindings = {}) {
    this.ensureLoaded();
    const resolved = {};
    for (const [key, spec] of Object.entries(graphBindings || {})) {
      if (typeof spec !== "string") {
        resolved[key] = spec;
        continue;
      }
      if (spec.startsWith("node:")) {
        const rest = spec.slice("node:".length);
        const attrsIdx = rest.indexOf(".attrs.");
        if (attrsIdx > 0) {
          const nodeId = rest.slice(0, attrsIdx);
          const attrPath = rest.slice(attrsIdx + ".attrs.".length);
          const node = this.state.nodes[nodeId];
          resolved[key] = node ? getByDotPath(node.attrs, attrPath) : undefined;
        } else {
          resolved[key] = this.state.nodes[rest];
        }
      } else {
        resolved[key] = spec;
      }
    }
    return resolved;
  }

  extractEntitiesFromIntent(intent, actionId) {
    const low = String(intent || "").toLowerCase();
    const extracted = {};

    // Media target hints (dynamic aliases from graph, with generic fallbacks)
    const mediaTargets = Object.values(this.state.nodes)
      .filter((n) => n.type === "media_target")
      .sort((a, b) => b.label.length - a.label.length);
    for (const mt of mediaTargets) {
      const candidates = [mt.label, mt.attrs && mt.attrs.targetId, ...(mt.aliases || [])].filter(
        (x) => x && String(x).trim().length > 2
      );
      if (candidates.some((name) => low.includes(String(name).toLowerCase()))) {
        extracted.target = (mt.attrs && mt.attrs.targetId) || mt.id.replace(/^media_target:/, "");
        break;
      }
    }
    if (!extracted.target) {
      if (low.includes("upstairs") || low.includes("bedroom")) {
        const up = mediaTargets.find((mt) => /upstairs|bedroom/i.test(mt.label || ""));
        extracted.target = (up && ((up.attrs && up.attrs.targetId) || up.id.replace(/^media_target:/, ""))) || "kodi:media-box-2";
      } else if (low.includes("downstairs") || low.includes("media room") || low.includes("living room") || low.includes("kodi")) {
        const dn = mediaTargets.find((mt) => /downstairs|sitting|living|kodi/i.test(mt.label || ""));
        extracted.target = (dn && ((dn.attrs && dn.attrs.targetId) || dn.id.replace(/^media_target:/, ""))) || "kodi:media-box-1";
      } else if (low.includes("macbook") || low.includes("mac vlc") || /\bmac\b/.test(low)) {
        const mc = mediaTargets.find((mt) => /mac|vlc/i.test(mt.label || "") || /^vlc:/i.test(mt.id || ""));
        extracted.target = (mc && ((mc.attrs && mc.attrs.targetId) || mc.id.replace(/^media_target:/, ""))) || "vlc:mac-host-1";
      } else if (low.includes("browser") || low.includes("web player")) {
        extracted.target = "browser:web";
      }
    }

    // Room matching (whole-word/phrase boundary so "upstairs" does not match room "stairs")
    const rooms = Object.values(this.state.nodes).filter((n) => n.type === "room");
    for (const r of rooms) {
      const names = [r.attrs.roomId, r.label, ...(r.aliases || [])].filter(Boolean);
      const matchedRoom = names.some((name) => {
        const s = String(name).trim().toLowerCase();
        if (s.length <= 2) return false;
        const escaped = s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(low);
      });
      if (matchedRoom) {
        extracted.room = r.attrs.roomId || r.id.replace(/^room:/, "");
        break;
      }
    }

    // Device matching (longest match wins)
    const devices = Object.values(this.state.nodes)
      .filter((n) => n.type === "device")
      .sort((a, b) => b.label.length - a.label.length);
    for (const d of devices) {
      const candidates = [d.label, ...(d.aliases || [])].filter((x) => x && x.length > 2);
      if (candidates.some((name) => low.includes(name.toLowerCase()))) {
        extracted.device = d.label;
        break;
      }
    }

    // Media commands & device states
    if (actionId === "media.control") {
      if (low.includes("pause")) extracted.command = "pause";
      else if (low.includes("resume") || low.includes("unpause")) extracted.command = "resume";
      else if (low.includes("stop")) extracted.command = "stop";
      else if (low.includes("mute")) extracted.command = "mute";
    }
    if (actionId === "home.control_device") {
      if (/\bturn\s+off\b|\bswitch\s+off\b|\boff\b/.test(low)) extracted.state = "OFF";
      else if (/\btoggle\b/.test(low)) extracted.state = "TOGGLE";
      else if (/\bturn\s+on\b|\bswitch\s+on\b|\bon\b/.test(low)) extracted.state = "ON";
    }
    if (actionId === "singleton.status") {
      if (low.includes("zigbee") || low.includes("z2m")) extracted.singleton = "zigbee2mqtt";
      else if (low.includes("node-red") || low.includes("nodered")) extracted.singleton = "node-red";
      else extracted.singleton = "mosquitto";
    }

    return extracted;
  }

  resolveAction(intent, explicitParams = {}) {
    this.ensureLoaded();
    const rawIntent = String(intent || "").trim();
    if (!rawIntent) throw new Error("resolveAction requires a non-empty intent or actionId");

    let chosen = this.state.actions[rawIntent] || null;
    let score = chosen ? 1000 : 0;

    if (!chosen) {
      const low = rawIntent.toLowerCase();
      const tokens = new Set(low.split(/[^a-z0-9_-]+/).filter(Boolean));
      for (const action of Object.values(this.state.actions)) {
        let s = 0;
        for (const alias of action.aliases || []) {
          const al = String(alias).toLowerCase();
          if (low === al) s = Math.max(s, 500);
          else if (low.includes(al)) s = Math.max(s, 100 + al.length);
        }
        for (const kw of action.keywords || []) {
          const kwl = String(kw).toLowerCase();
          if (tokens.has(kwl)) s += 20;
          else if (low.includes(kwl)) s += 10;
        }
        if (action.source === "learned") s += 5;
        if (s > score) {
          score = s;
          chosen = action;
        }
      }
    }

    if (!chosen || score <= 0) {
      return {
        matched: false,
        intent: rawIntent,
        action: null,
        params: {},
        bindings: {},
        steps: [],
        safetyLevel: "read",
        freshness: "unknown",
        warning: null,
      };
    }

    const extracted = this.extractEntitiesFromIntent(rawIntent, chosen.id);
    const defaults = {};
    for (const [k, def] of Object.entries(chosen.paramsSchema || {})) {
      if (def && def.default !== undefined && def.default !== null && def.default !== "") {
        defaults[k] = def.default;
      }
    }
    const params = { ...defaults, ...extracted, ...(explicitParams || {}) };
    if (chosen.id === "singleton.status") {
      const sName = String(params.singleton || "mosquitto").toLowerCase();
      const scriptMap = {
        mosquitto: "scripts/mqtt-ctl.sh",
        mqtt: "scripts/mqtt-ctl.sh",
        zigbee2mqtt: "scripts/zigbee2mqtt-ctl.sh",
        z2m: "scripts/zigbee2mqtt-ctl.sh",
        "node-red": "scripts/node-red-ctl.sh",
        nodered: "scripts/node-red-ctl.sh",
      };
      params.singletonScript = scriptMap[sName] || "scripts/mqtt-ctl.sh";
    }

    const bindings = this.resolveBindings(chosen.graphBindings || {});
    const ctx = { ...bindings, ...params };
    const steps = (chosen.steps || []).map((st) => renderTemplateValue(st, ctx));

    let safetyLevel = chosen.safetyLevel || "mutate";
    let warning = null;
    if (params.device) {
      const crit = isCriticalDeviceTarget(params.device);
      const isOff = ["OFF", "TOGGLE"].includes(String(params.state || "").toUpperCase());
      if (crit.critical && isOff) {
        safetyLevel = "critical_confirm";
        warning = crit.reason;
      }
    }

    const curFp = this.state.fingerprint || this.computeFingerprint();
    const actionFp = chosen.stats && chosen.stats.graphFingerprint;
    let freshness = "unverified";
    if (actionFp) {
      freshness = actionFp === curFp ? "fresh" : "stale_drift";
    } else if (chosen.source === "builtin") {
      freshness = "builtin_live_bound";
    }

    return {
      matched: true,
      score,
      intent: rawIntent,
      actionId: chosen.id,
      title: chosen.title,
      description: chosen.description,
      source: chosen.source,
      safetyLevel,
      requiresConfirmation: safetyLevel === "critical_confirm" && params.confirmCritical !== true,
      warning,
      freshness,
      graphFingerprint: curFp,
      params,
      bindings,
      steps,
    };
  }

  recordAction(recipe) {
    this.ensureLoaded();
    if (!recipe || !recipe.id || !Array.isArray(recipe.steps) || !recipe.steps.length) {
      throw new Error("recordAction requires { id, title?, aliases?, steps: [...] }");
    }
    const fp = this.state.fingerprint || this.computeFingerprint();
    const existing = this.state.actions[recipe.id];
    const entry = {
      id: String(recipe.id),
      title: String(recipe.title || recipe.id),
      description: String(recipe.description || ""),
      category: String(recipe.category || "custom"),
      aliases: Array.isArray(recipe.aliases) ? recipe.aliases.map(String) : [String(recipe.id)],
      keywords: Array.isArray(recipe.keywords) ? recipe.keywords.map(String) : [],
      safetyLevel: recipe.safetyLevel || "mutate",
      paramsSchema: recipe.paramsSchema || {},
      graphBindings: recipe.graphBindings || {},
      steps: cloneJson(recipe.steps),
      source: "learned",
      stats: {
        successCount: (existing && existing.stats && existing.stats.successCount) || 0,
        failureCount: (existing && existing.stats && existing.stats.failureCount) || 0,
        lastVerifiedAt: recipe.verified === false ? null : new Date().toISOString(),
        lastError: null,
        avgLatencyMs: (existing && existing.stats && existing.stats.avgLatencyMs) || null,
        graphFingerprint: fp,
      },
    };
    this.state.actions[entry.id] = entry;
    this.save();
    return entry;
  }

  recordActionOutcome(actionId, { ok = true, latencyMs = null, error = null } = {}) {
    this.ensureLoaded();
    const action = this.state.actions[actionId];
    if (!action) return null;
    const stats = action.stats || {};
    if (ok) {
      stats.successCount = (stats.successCount || 0) + 1;
      stats.lastVerifiedAt = new Date().toISOString();
      stats.lastError = null;
      stats.graphFingerprint = this.state.fingerprint || this.computeFingerprint();
    } else {
      stats.failureCount = (stats.failureCount || 0) + 1;
      stats.lastError = error ? String(error) : "Execution failed";
    }
    if (typeof latencyMs === "number" && latencyMs >= 0) {
      stats.avgLatencyMs =
        stats.avgLatencyMs == null ? Math.round(latencyMs) : Math.round(stats.avgLatencyMs * 0.7 + latencyMs * 0.3);
    }
    action.stats = stats;
    this.save();
    return action;
  }

  listActions({ category = null, query = null, includeStale = true } = {}) {
    this.ensureLoaded();
    const curFp = this.state.fingerprint || this.computeFingerprint();
    const q = query ? String(query).toLowerCase() : "";
    return Object.values(this.state.actions)
      .filter((a) => {
        if (category && a.category !== category) return false;
        const stale = Boolean(a.stats && a.stats.graphFingerprint && a.stats.graphFingerprint !== curFp);
        if (!includeStale && stale) return false;
        if (q) {
          const hay = [a.id, a.title, a.description, ...(a.aliases || []), ...(a.keywords || [])]
            .join(" ")
            .toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .map((a) => ({
        id: a.id,
        title: a.title,
        category: a.category,
        source: a.source,
        safetyLevel: a.safetyLevel,
        aliases: a.aliases,
        stats: a.stats,
        freshness: a.stats && a.stats.graphFingerprint
          ? a.stats.graphFingerprint === curFp
            ? "fresh"
            : "stale_drift"
          : a.source === "builtin"
            ? "builtin_live_bound"
            : "unverified",
      }));
  }

  _computeConnectivityMetrics() {
    this.ensureLoaded();
    const nodeIds = Object.keys(this.state.nodes);
    const adj = new Map();
    const degree = new Map();
    for (const id of nodeIds) {
      adj.set(id, []);
      degree.set(id, 0);
    }
    for (const e of this.state.edges || []) {
      if (adj.has(e.from) && adj.has(e.to)) {
        adj.get(e.from).push(e.to);
        adj.get(e.to).push(e.from);
      }
      if (degree.has(e.from)) degree.set(e.from, degree.get(e.from) + 1);
      if (degree.has(e.to)) degree.set(e.to, degree.get(e.to) + 1);
    }
    const seen = new Set();
    let connectedComponents = 0;
    for (const id of nodeIds) {
      if (seen.has(id)) continue;
      connectedComponents += 1;
      const q = [id];
      seen.add(id);
      while (q.length > 0) {
        const cur = q.shift();
        for (const nxt of adj.get(cur) || []) {
          if (!seen.has(nxt)) {
            seen.add(nxt);
            q.push(nxt);
          }
        }
      }
    }
    let isolatedNodeCount = 0;
    let isolatedNonToolCount = 0;
    for (const id of nodeIds) {
      if ((degree.get(id) || 0) === 0) {
        isolatedNodeCount += 1;
        if (this.state.nodes[id] && this.state.nodes[id].type !== "tool") {
          isolatedNonToolCount += 1;
        }
      }
    }
    return { connectedComponents, isolatedNodeCount, isolatedNonToolCount };
  }

  summary() {
    this.ensureLoaded();
    const nodesByType = {};
    let verifiedNodeCount = 0;
    for (const n of Object.values(this.state.nodes)) {
      nodesByType[n.type] = (nodesByType[n.type] || 0) + 1;
      if (n.verified) verifiedNodeCount += 1;
    }
    const edgesByType = {};
    let inferredEdgeCount = 0;
    for (const e of this.state.edges) {
      edgesByType[e.type] = (edgesByType[e.type] || 0) + 1;
      if (e.attrs && e.attrs.inferred) inferredEdgeCount += 1;
    }
    const hosts = Object.values(this.state.nodes).filter((n) => n.type === "host");
    const onlineHosts = hosts.filter((h) => h.attrs.online === true).map((h) => h.attrs.nodeId || h.label);
    const singletons = Object.values(this.state.nodes)
      .filter((n) => n.type === "singleton")
      .map((s) => ({
        id: s.label,
        activeHost: s.attrs.activeHost,
        lanIp: s.attrs.lanIp,
        port: s.attrs.port,
      }));
    const apps = Object.values(this.state.nodes)
      .filter((n) => n.type === "app")
      .map((a) => ({
        id: a.label,
        url: a.attrs.url || null,
        port: a.attrs.port || null,
        primaryHost: a.attrs.primaryHost || null,
      }));
    const actions = Object.values(this.state.actions);
    const learnedCount = actions.filter((a) => a.source === "learned").length;
    const ov = this.state.overrides || createEmptyOverrides();
    const overrideCount =
      Object.keys(ov.nodePatches || {}).length +
      Object.keys(ov.addedNodes || {}).length +
      (ov.addedEdges || []).length +
      (ov.removedEdges || []).length;
    const conn = this._computeConnectivityMetrics();
    const inf = this.state.inferences || createEmptyInferences();
    const vc = this.state.versionControl || createEmptyVersionControl();
    const hist = Array.isArray(this.state.history) ? this.state.history : [];

    return {
      version: this.state.version,
      syncedAt: this.state.syncedAt,
      updatedAt: this.state.updatedAt,
      fingerprint: this.state.fingerprint,
      nodeCount: Object.keys(this.state.nodes).length,
      edgeCount: this.state.edges.length,
      inferredEdgeCount,
      connectedComponents: conn.connectedComponents,
      isolatedNodeCount: conn.isolatedNodeCount,
      isolatedNonToolCount: conn.isolatedNonToolCount,
      verifiedNodeCount,
      overrideCount,
      contradictionCount: (inf.contradictions || []).length,
      proposalCount: (inf.proposals || []).length,
      questionCount: (inf.questions || []).length,
      versionDriftCount: vc.driftCount || 0,
      historyCount: hist.length,
      gitHead: vc.gitHead || null,
      gitBranch: vc.gitBranch || null,
      nodesByType,
      edgesByType,
      hostsCount: hosts.length,
      onlineHosts,
      singletons,
      apps,
      actionCount: actions.length,
      learnedActionCount: learnedCount,
      sources: this.state.sources,
    };
  }

  _ensureOverridesShape() {
    this.ensureLoaded();
    if (!this.state.overrides || typeof this.state.overrides !== "object") {
      this.state.overrides = createEmptyOverrides();
    }
    if (!this.state.overrides.nodePatches) this.state.overrides.nodePatches = {};
    if (!this.state.overrides.addedNodes) this.state.overrides.addedNodes = {};
    if (!Array.isArray(this.state.overrides.addedEdges)) this.state.overrides.addedEdges = [];
    if (!Array.isArray(this.state.overrides.removedEdges)) this.state.overrides.removedEdges = [];
    if (!Array.isArray(this.state.overrides.dismissedProposals)) this.state.overrides.dismissedProposals = [];
    return this.state.overrides;
  }

  applyOverrides() {
    const ov = this._ensureOverridesShape();

    for (const [id, rawNode] of Object.entries(ov.addedNodes || {})) {
      if (!rawNode || !rawNode.type) continue;
      const existing = this.state.nodes[id] || {};
      this.state.nodes[id] = {
        ...existing,
        ...cloneJson(rawNode),
        id,
        attrs: { ...(existing.attrs || {}), ...(rawNode.attrs || {}), custom: true },
      };
    }

    for (const [id, patch] of Object.entries(ov.nodePatches || {})) {
      const node = this.state.nodes[id];
      if (!node || !patch || typeof patch !== "object") continue;
      if (typeof patch.label === "string" && patch.label.trim()) {
        node.label = patch.label.trim();
      }
      if (Array.isArray(patch.aliases)) {
        node.aliases = Array.from(new Set(patch.aliases.map(String).filter(Boolean)));
      }
      if (Array.isArray(patch.tags)) {
        node.tags = Array.from(new Set(patch.tags.map(String).filter(Boolean)));
      }
      if (patch.notes !== undefined) {
        node.notes = patch.notes == null ? "" : String(patch.notes);
      }
      if (patch.verified !== undefined) {
        node.verified = Boolean(patch.verified);
        node.verifiedAt = patch.verified ? patch.verifiedAt || new Date().toISOString() : null;
      }
      if (patch.hidden !== undefined) {
        node.hidden = Boolean(patch.hidden);
      }
      if (patch.criticalWarning !== undefined) {
        node.attrs = { ...(node.attrs || {}), criticalWarning: patch.criticalWarning || null };
        if (patch.criticalWarning) {
          node.tags = Array.from(new Set([...(node.tags || []), "critical_plug"]));
        }
      }
      if (patch.roomId !== undefined) {
        const nextRoomId = patch.roomId ? String(patch.roomId).replace(/^room:/, "") : null;
        const roomNode = nextRoomId ? this.state.nodes[`room:${nextRoomId}`] : null;
        node.attrs = {
          ...(node.attrs || {}),
          roomId: nextRoomId,
          roomName: roomNode ? roomNode.label : node.attrs && node.attrs.roomName,
        };
        this.state.edges = this.state.edges.filter((e) => !(e.from === id && e.type === "LOCATED_IN"));
        if (nextRoomId && this.state.nodes[`room:${nextRoomId}`]) {
          this.upsertEdge({ from: id, to: `room:${nextRoomId}`, type: "LOCATED_IN", attrs: { curated: true } });
        }
      }
      node.curated = true;
      node.curatedAt = patch.updatedAt || node.curatedAt || new Date().toISOString();
    }

    const removedSet = new Set(ov.removedEdges || []);
    if (removedSet.size) {
      this.state.edges = this.state.edges.filter((e) => !removedSet.has(e.id));
    }

    for (const ce of ov.addedEdges || []) {
      if (!ce || !ce.from || !ce.to || !ce.type) continue;
      const edgeId = `${ce.from}|${ce.type}|${ce.to}`;
      if (removedSet.has(edgeId)) continue;
      this.upsertEdge({
        from: ce.from,
        to: ce.to,
        type: ce.type,
        attrs: { ...(ce.attrs || {}), custom: true },
      });
    }
    return this.state;
  }

  patchNodeOverride(rawNodeId, patch = {}) {
    this.ensureLoaded();
    const nodeId = this.resolveNodeId(rawNodeId) || rawNodeId;
    const node = this.state.nodes[nodeId];
    if (!node) throw new Error(`Unknown node '${rawNodeId}'`);
    const ov = this._ensureOverridesShape();
    const prev = ov.nodePatches[nodeId] || {};
    const nextPatch = {
      ...prev,
      updatedAt: new Date().toISOString(),
    };
    if (patch.label !== undefined) nextPatch.label = String(patch.label).trim();
    if (patch.aliases !== undefined) nextPatch.aliases = Array.isArray(patch.aliases) ? patch.aliases : String(patch.aliases).split(",").map((x) => x.trim()).filter(Boolean);
    if (patch.tags !== undefined) nextPatch.tags = Array.isArray(patch.tags) ? patch.tags : String(patch.tags).split(",").map((x) => x.trim()).filter(Boolean);
    if (patch.notes !== undefined) nextPatch.notes = String(patch.notes || "");
    if (patch.roomId !== undefined) nextPatch.roomId = patch.roomId ? String(patch.roomId).replace(/^room:/, "") : null;
    if (patch.criticalWarning !== undefined) nextPatch.criticalWarning = patch.criticalWarning ? String(patch.criticalWarning) : null;
    if (patch.hidden !== undefined) nextPatch.hidden = Boolean(patch.hidden);
    if (patch.verified !== undefined) {
      nextPatch.verified = Boolean(patch.verified);
      nextPatch.verifiedAt = nextPatch.verified ? new Date().toISOString() : null;
    }

    ov.nodePatches[nodeId] = nextPatch;
    this.applyOverrides();
    this.state.fingerprint = this.computeFingerprint();
    this.save();
    return this.state.nodes[nodeId];
  }

  addCustomNode(nodeDef = {}) {
    this.ensureLoaded();
    if (!nodeDef.id || !nodeDef.type) throw new Error("addCustomNode requires id and type");
    const ov = this._ensureOverridesShape();
    const id = String(nodeDef.id).trim();
    const record = {
      id,
      type: String(nodeDef.type).trim(),
      label: String(nodeDef.label || id).trim(),
      aliases: Array.isArray(nodeDef.aliases) ? nodeDef.aliases.map(String).filter(Boolean) : [],
      tags: Array.isArray(nodeDef.tags) ? nodeDef.tags.map(String).filter(Boolean) : [],
      notes: nodeDef.notes ? String(nodeDef.notes) : "",
      verified: nodeDef.verified !== undefined ? Boolean(nodeDef.verified) : true,
      verifiedAt: new Date().toISOString(),
      attrs: { ...(nodeDef.attrs || {}), custom: true },
    };
    ov.addedNodes[id] = record;
    this.applyOverrides();
    if (nodeDef.roomId) {
      return this.patchNodeOverride(id, { roomId: nodeDef.roomId, verified: record.verified });
    }
    this.state.fingerprint = this.computeFingerprint();
    this.save();
    return this.state.nodes[id];
  }

  addCustomEdge({ from, to, type, attrs = {} } = {}) {
    this.ensureLoaded();
    const fromId = this.resolveNodeId(from) || from;
    const toId = this.resolveNodeId(to) || to;
    if (!fromId || !toId || !type) throw new Error("addCustomEdge requires from, to, and type");
    if (!this.state.nodes[fromId]) throw new Error(`Unknown source node '${from}'`);
    if (!this.state.nodes[toId]) throw new Error(`Unknown target node '${to}'`);
    const ov = this._ensureOverridesShape();
    const edgeId = `${fromId}|${type}|${toId}`;
    ov.removedEdges = ov.removedEdges.filter((id) => id !== edgeId);
    const existingIdx = ov.addedEdges.findIndex((e) => e.id === edgeId);
    const rec = {
      id: edgeId,
      from: fromId,
      to: toId,
      type: String(type),
      attrs: { ...(attrs || {}), custom: true },
      createdAt: new Date().toISOString(),
    };
    if (existingIdx >= 0) ov.addedEdges[existingIdx] = rec;
    else ov.addedEdges.push(rec);
    this.applyOverrides();
    this.save();
    return this.state.edges.find((e) => e.id === edgeId) || rec;
  }

  removeEdgeOverride(edgeId) {
    this.ensureLoaded();
    if (!edgeId) throw new Error("removeEdgeOverride requires edgeId");
    const ov = this._ensureOverridesShape();
    const prevLen = ov.addedEdges.length;
    ov.addedEdges = ov.addedEdges.filter((e) => e.id !== edgeId);
    if (ov.addedEdges.length === prevLen && !ov.removedEdges.includes(edgeId)) {
      ov.removedEdges.push(edgeId);
    }
    this.state.edges = this.state.edges.filter((e) => e.id !== edgeId);
    this.save();
    return { ok: true, edgeId };
  }

  mergeOverrides(incoming = {}) {
    const ov = this._ensureOverridesShape();
    if (incoming.nodePatches && typeof incoming.nodePatches === "object") {
      for (const [id, patch] of Object.entries(incoming.nodePatches)) {
        const cur = ov.nodePatches[id];
        if (!cur || !cur.updatedAt || (patch.updatedAt && patch.updatedAt >= cur.updatedAt)) {
          ov.nodePatches[id] = { ...cur, ...cloneJson(patch) };
        }
      }
    }
    if (incoming.addedNodes && typeof incoming.addedNodes === "object") {
      for (const [id, node] of Object.entries(incoming.addedNodes)) {
        ov.addedNodes[id] = cloneJson(node);
      }
    }
    if (Array.isArray(incoming.addedEdges)) {
      for (const e of incoming.addedEdges) {
        if (!e || !e.id) continue;
        if (!ov.addedEdges.some((x) => x.id === e.id)) ov.addedEdges.push(cloneJson(e));
      }
    }
    if (Array.isArray(incoming.removedEdges)) {
      for (const id of incoming.removedEdges) {
        if (id && !ov.removedEdges.includes(id)) ov.removedEdges.push(id);
      }
    }
    if (Array.isArray(incoming.dismissedProposals)) {
      for (const pid of incoming.dismissedProposals) {
        if (pid && !ov.dismissedProposals.includes(pid)) ov.dismissedProposals.push(pid);
      }
    }
    this.applyOverrides();
    this.state.fingerprint = this.computeFingerprint();
    this.save();
    return ov;
  }

  acceptProposal(proposalId, optionIndex = 0) {
    this.ensureLoaded();
    const inf = this.state.inferences || createEmptyInferences();
    const prop = (inf.proposals || []).find((p) => p.id === proposalId);
    if (!prop) throw new Error(`Unknown or already resolved proposal '${proposalId}'`);
    const idx = Number(optionIndex) || 0;
    const option = (prop.options || [])[idx];
    if (!option) throw new Error(`Invalid optionIndex ${idx} for proposal '${proposalId}'`);

    const appliedPatches = [];
    const appliedEdges = [];
    for (const item of option.patches || []) {
      if (!item || !item.nodeId || !item.patch) continue;
      if (this.state.nodes[item.nodeId] || this.resolveNodeId(item.nodeId)) {
        const updated = this.patchNodeOverride(item.nodeId, item.patch);
        appliedPatches.push(updated.id);
      }
    }
    for (const edgeSpec of option.edges || []) {
      if (!edgeSpec || !edgeSpec.from || !edgeSpec.to || !edgeSpec.type) continue;
      if (this.state.nodes[edgeSpec.from] && this.state.nodes[edgeSpec.to]) {
        const edge = this.addCustomEdge(edgeSpec);
        appliedEdges.push(edge.id);
      }
    }

    const ov = this._ensureOverridesShape();
    if (!ov.dismissedProposals.includes(proposalId)) {
      ov.dismissedProposals.push(proposalId);
    }
    if (prop.kind === "contradiction_resolution" && prop.nodeId) {
      inf.contradictions = (inf.contradictions || []).filter((c) => c.nodeId !== prop.nodeId);
    }
    inf.proposals = (inf.proposals || []).filter((p) => p.id !== proposalId);
    inf.questions = (inf.questions || []).filter((q) => q.proposalId !== proposalId);
    this.state.inferences = inf;
    this.state.fingerprint = this.computeFingerprint();
    this.save();
    return {
      ok: true,
      proposalId,
      option: option.label,
      appliedPatches,
      appliedEdges,
    };
  }

  dismissProposal(proposalId) {
    this.ensureLoaded();
    if (!proposalId) throw new Error("dismissProposal requires proposalId");
    const ov = this._ensureOverridesShape();
    if (!ov.dismissedProposals.includes(proposalId)) {
      ov.dismissedProposals.push(proposalId);
    }
    const inf = this.state.inferences || createEmptyInferences();
    inf.proposals = (inf.proposals || []).filter((p) => p.id !== proposalId);
    inf.questions = (inf.questions || []).filter((q) => q.proposalId !== proposalId);
    this.state.inferences = inf;
    this.save();
    return { ok: true, proposalId, dismissed: true };
  }

  buildAuditReport() {
    this.ensureLoaded();
    const nodes = Object.values(this.state.nodes);
    const edges = this.state.edges || [];
    const degree = new Map();
    const hostHasRoom = new Set();
    let inferredEdgeCount = 0;
    for (const e of edges) {
      degree.set(e.from, (degree.get(e.from) || 0) + 1);
      degree.set(e.to, (degree.get(e.to) || 0) + 1);
      if (e.type === "LOCATED_IN" && e.from.startsWith("host:") && e.to.startsWith("room:")) {
        hostHasRoom.add(e.from);
      }
      if (e.attrs && e.attrs.inferred) inferredEdgeCount += 1;
    }

    const coreTypes = new Set(["host", "singleton", "app", "media_provider", "media_target"]);
    const verifiedNodes = nodes.filter((n) => Boolean(n.verified));
    const unverifiedCore = nodes
      .filter((n) => !n.verified && (coreTypes.has(n.type) || (n.tags || []).includes("critical_plug")))
      .map((n) => ({ id: n.id, type: n.type, label: n.label }));

    const hostsMissingRoom = nodes
      .filter((n) => n.type === "host" && !hostHasRoom.has(n.id))
      .map((n) => ({ id: n.id, label: n.label, platform: n.attrs && n.attrs.platform }));

    const offlineHosts = nodes
      .filter((n) => n.type === "host" && n.attrs && n.attrs.online === false)
      .map((n) => ({ id: n.id, label: n.label, lanIp: n.attrs && n.attrs.lanIp }));

    const orphanNodes = nodes
      .filter((n) => n.type !== "tool" && (degree.get(n.id) || 0) === 0)
      .map((n) => ({ id: n.id, type: n.type, label: n.label }));

    const criticalPlugs = nodes
      .filter((n) => (n.tags || []).includes("critical_plug") || Boolean(n.attrs && n.attrs.criticalWarning))
      .map((n) => ({
        id: n.id,
        label: n.label,
        verified: Boolean(n.verified),
        criticalWarning: n.attrs && n.attrs.criticalWarning,
      }));

    const actions = this.listActions();
    const staleActions = actions.filter((a) => a.freshness === "stale_drift").map((a) => ({ id: a.id, title: a.title }));
    const ov = this.state.overrides || createEmptyOverrides();
    const conn = this._computeConnectivityMetrics();
    const inf = this.state.inferences || createEmptyInferences();
    const vc = this.state.versionControl || createEmptyVersionControl();
    const hist = Array.isArray(this.state.history) ? this.state.history : [];

    return {
      totalNodes: nodes.length,
      totalEdges: edges.length,
      inferredEdgeCount,
      connectedComponents: conn.connectedComponents,
      isolatedNodeCount: conn.isolatedNodeCount,
      isolatedNonToolCount: conn.isolatedNonToolCount,
      verifiedCount: verifiedNodes.length,
      verificationPct: nodes.length ? Math.round((verifiedNodes.length / nodes.length) * 100) : 0,
      versionDriftCount: vc.driftCount || 0,
      historyCount: hist.length,
      versionControlSummary: {
        gitHead: vc.gitHead || null,
        gitBranch: vc.gitBranch || null,
        driftCount: vc.driftCount || 0,
        appCount: Object.keys(vc.apps || {}).length,
        sharedLibCount: Object.keys(vc.sharedLibs || {}).length,
        totalReleases: vc.totalReleases || 0,
      },
      overrideCounts: {
        nodePatches: Object.keys(ov.nodePatches || {}).length,
        addedNodes: Object.keys(ov.addedNodes || {}).length,
        addedEdges: (ov.addedEdges || []).length,
        removedEdges: (ov.removedEdges || []).length,
        dismissedProposals: (ov.dismissedProposals || []).length,
      },
      unverifiedCore,
      hostsMissingRoom,
      offlineHosts,
      orphanNodes,
      criticalPlugs,
      staleActions,
      contradictions: inf.contradictions || [],
      proposals: inf.proposals || [],
      questions: inf.questions || [],
    };
  }

  recordHistorySnapshot() {
    this.ensureLoaded();
    if (!Array.isArray(this.state.history)) this.state.history = [];
    const nodes = Object.values(this.state.nodes || {});
    const edges = this.state.edges || [];
    const conn = this._computeConnectivityMetrics();
    const inf = this.state.inferences || createEmptyInferences();
    const vc = this.state.versionControl || createEmptyVersionControl();
    const appVersions = {};
    for (const n of nodes) {
      if (n.type === "app") {
        appVersions[n.label] = (n.attrs && (n.attrs.version || n.attrs.catalogVersion)) || null;
      }
    }
    const snap = {
      ts: new Date().toISOString(),
      fingerprint: this.state.fingerprint || this.computeFingerprint(),
      nodeCount: nodes.length,
      edgeCount: edges.length,
      inferredEdgeCount: edges.filter((e) => e.attrs && e.attrs.inferred).length,
      verifiedNodeCount: nodes.filter((n) => Boolean(n.verified)).length,
      connectedComponents: conn.connectedComponents,
      driftCount: vc.driftCount || 0,
      proposalCount: (inf.proposals || []).length,
      appVersions,
    };
    const prev = this.state.history[this.state.history.length - 1];
    if (prev) {
      const ageMs = Date.now() - Date.parse(prev.ts || 0);
      const identical =
        prev.fingerprint === snap.fingerprint &&
        prev.nodeCount === snap.nodeCount &&
        prev.edgeCount === snap.edgeCount &&
        prev.verifiedNodeCount === snap.verifiedNodeCount &&
        prev.driftCount === snap.driftCount;
      if (identical && Number.isFinite(ageMs) && ageMs < 60 * 1000) {
        return prev;
      }
    }
    this.state.history.push(snap);
    if (this.state.history.length > 120) {
      this.state.history = this.state.history.slice(-120);
    }
    return snap;
  }

  getVersionReport() {
    this.ensureLoaded();
    return this.state.versionControl || createEmptyVersionControl();
  }

  getGrowthHistory(limit = 50) {
    this.ensureLoaded();
    const all = Array.isArray(this.state.history) ? this.state.history : [];
    const lim = Math.min(Math.max(Number(limit) || 50, 1), 120);
    const snapshots = all.slice(-lim);
    const latest = snapshots[snapshots.length - 1] || null;
    const prev = snapshots.length >= 2 ? snapshots[snapshots.length - 2] : null;
    const deltaFromPrevious =
      latest && prev
        ? {
            nodeDelta: latest.nodeCount - prev.nodeCount,
            edgeDelta: latest.edgeCount - prev.edgeCount,
            inferredEdgeDelta: latest.inferredEdgeCount - prev.inferredEdgeCount,
            verifiedDelta: latest.verifiedNodeCount - prev.verifiedNodeCount,
            driftDelta: latest.driftCount - prev.driftCount,
          }
        : null;
    return {
      count: all.length,
      latest,
      deltaFromPrevious,
      snapshots,
    };
  }
}

module.exports = {
  KnowledgeGraphStore,
};

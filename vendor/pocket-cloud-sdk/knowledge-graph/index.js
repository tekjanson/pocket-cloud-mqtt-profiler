"use strict";

const { GRAPH_VERSION, NODE_TYPES, EDGE_TYPES, SAFETY_LEVELS, CRITICAL_PLUG_IDS, slugify, isCriticalDeviceTarget } = require("./schema");
const { BUILTIN_ACTIONS } = require("./builtin-actions");
const { KnowledgeGraphStore } = require("./graph-store");
const { syncKnowledgeGraph } = require("./sync");
const { runInferenceEngine } = require("./inference");

module.exports = {
  GRAPH_VERSION,
  NODE_TYPES,
  EDGE_TYPES,
  SAFETY_LEVELS,
  CRITICAL_PLUG_IDS,
  BUILTIN_ACTIONS,
  KnowledgeGraphStore,
  syncKnowledgeGraph,
  runInferenceEngine,
  slugify,
  isCriticalDeviceTarget,
};

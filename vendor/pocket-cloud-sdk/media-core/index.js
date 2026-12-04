"use strict";

const mediaModel = require("./media-model");
const { DEFAULT_RULES, createProgressStore } = require("./progress-store");
const { createMediaCoordinator } = require("./media-coordinator");
const nodeRpc = require("./targets/node-rpc");
const { classifyNodeTarget, loadRoomOverrides, createTargetRegistry } = require("./targets/registry");
const { createDriverSet, castDriver } = require("./targets/index");
const castDiscovery = require("./targets/cast-discovery");
const castv2 = require("./targets/castv2-client");

module.exports = {
  ...mediaModel,
  DEFAULT_RULES,
  createProgressStore,
  createMediaCoordinator,
  nodeRpc,
  classifyNodeTarget,
  loadRoomOverrides,
  createTargetRegistry,
  createDriverSet,
  castDriver,
  castDiscovery,
  castv2,
};

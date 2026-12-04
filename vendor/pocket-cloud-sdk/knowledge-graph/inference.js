"use strict";

const { slugify } = require("./schema");

function getKgSiteConfig() {
  try {
    return require("../app-kit/site-config").loadSiteConfig();
  } catch {
    return { nodes: {}, kgHints: { cameras: [], automations: {} } };
  }
}

function findContainerNode(store, namePattern) {
  const rx = namePattern instanceof RegExp ? namePattern : new RegExp(`:${namePattern}$`, "i");
  return Object.values(store.state.nodes).find(
    (n) => n && n.type === "docker_container" && (rx.test(n.id) || (n.attrs && n.attrs.name && rx.test(`:${n.attrs.name}`)))
  ) || null;
}

function findHostNode(store, preferredId, fallbackFn = null) {
  if (preferredId && store.getNode(`host:${preferredId}`)) return store.getNode(`host:${preferredId}`);
  const hosts = Object.values(store.state.nodes).filter((n) => n && n.type === "host");
  return (fallbackFn ? hosts.find(fallbackFn) : null) || null;
}

function isEdgeRemoved(removedSet, from, type, to) {
  return removedSet.has(`${from}|${type}|${to}`);
}

function hasCuratedRoom(overrides, nodeId) {
  return Boolean(
    overrides &&
      overrides.nodePatches &&
      overrides.nodePatches[nodeId] &&
      overrides.nodePatches[nodeId].roomId
  );
}

function isProposalDismissed(overrides, proposalId) {
  return Boolean(
    overrides &&
      Array.isArray(overrides.dismissedProposals) &&
      overrides.dismissedProposals.includes(proposalId)
  );
}

function addInferredEdge(store, removedSet, { from, to, type, confidence = 0.9, tier = "strong_inference", rule = "inference", evidence = [], ...extraAttrs }) {
  if (!from || !to || !type) return null;
  if (!store.getNode(from) || !store.getNode(to)) return null;
  const id = `${from}|${type}|${to}`;
  if (isEdgeRemoved(removedSet, from, type, to)) return null;
  const existing = (store.state.edges || []).find((e) => e.id === id);
  if (existing && (!existing.attrs || !existing.attrs.inferred)) {
    return existing;
  }
  return store.upsertEdge({
    from,
    to,
    type,
    attrs: {
      inferred: true,
      confidence,
      tier,
      rule,
      evidence: Array.isArray(evidence) ? evidence : [String(evidence)],
      ...extraAttrs,
    },
  });
}

function setInferredRoomLocation(store, removedSet, nodeId, roomId, meta) {
  const node = store.getNode(nodeId);
  const roomNode = store.getNode(`room:${roomId}`);
  if (!node || !roomNode) return null;

  store.state.edges = (store.state.edges || []).filter(
    (e) => !(e.from === nodeId && e.type === "LOCATED_IN")
  );
  node.attrs = {
    ...(node.attrs || {}),
    roomId,
    roomName: roomNode.label,
    roomInferredBy: meta.rule,
    roomConfidence: meta.confidence,
  };
  return addInferredEdge(store, removedSet, {
    from: nodeId,
    to: `room:${roomId}`,
    type: "LOCATED_IN",
    ...meta,
  });
}

function getNodeRoomIds(store, nodeId) {
  const rooms = new Set();
  for (const e of store.state.edges || []) {
    if (e.from === nodeId && e.type === "LOCATED_IN" && e.to.startsWith("room:")) {
      const r = e.to.slice("room:".length);
      if (r) rooms.add(r);
    }
  }
  const n = store.getNode(nodeId);
  if (n && n.attrs && n.attrs.roomId) {
    rooms.add(n.attrs.roomId);
  }
  return Array.from(rooms);
}

function boxDistance(a, b) {
  const ax1 = Number(a.x) || 0;
  const ay1 = Number(a.y) || 0;
  const ax2 = ax1 + (Number(a.width) || 0);
  const ay2 = ay1 + (Number(a.height) || 0);
  const bx1 = Number(b.x) || 0;
  const by1 = Number(b.y) || 0;
  const bx2 = bx1 + (Number(b.width) || 0);
  const by2 = by1 + (Number(b.height) || 0);
  const dx = Math.max(0, bx1 - ax2, ax1 - bx2);
  const dy = Math.max(0, by1 - ay2, ay1 - by2);
  return Math.hypot(dx, dy);
}

function runInferenceEngine(store, context = {}) {
  store.ensureLoaded();
  const overrides = store.state.overrides || {};
  const removedSet = new Set(overrides.removedEdges || []);

  const appliedInferences = [];
  const contradictions = [];
  const proposals = [];

  function recordInference(item) {
    appliedInferences.push(item);
  }

  function addContradiction(item) {
    if (!contradictions.some((c) => c.id === item.id)) {
      contradictions.push(item);
    }
  }

  function addProposal(prop) {
    if (isProposalDismissed(overrides, prop.id)) return;
    if (!proposals.some((p) => p.id === prop.id)) {
      proposals.push(prop);
    }
  }

  // =========================================================================
  // Rule 1: Z2M Group Room Consensus & Member Propagation
  // =========================================================================
  const groups = Object.values(store.state.nodes).filter((n) => n.type === "device_group");
  const singleRoomGroupById = new Map();

  for (const grp of groups) {
    const memberIds = (store.state.edges || [])
      .filter((e) => e.type === "MEMBER_OF" && e.to === grp.id)
      .map((e) => e.from);
    const memberRooms = new Set();
    for (const mid of memberIds) {
      const mNode = store.getNode(mid);
      const rId = mNode && mNode.attrs && mNode.attrs.roomId;
      if (rId && rId !== "utility") memberRooms.add(rId);
    }
    const uniqueRooms = Array.from(memberRooms);
    if (memberIds.length > 0 && uniqueRooms.length === 1) {
      const consensusRoom = uniqueRooms[0];
      singleRoomGroupById.set(grp.id, consensusRoom);
      const prevRoom = grp.attrs && grp.attrs.roomId;
      if (prevRoom && prevRoom !== consensusRoom) {
        addContradiction({
          id: `conflict:group_room:${grp.id}`,
          severity: "info",
          title: `Group '${grp.label}' assigned to '${prevRoom}' instead of '${consensusRoom}'`,
          nodeId: grp.id,
          sources: ["home-hub-z2m-groups", "z2m-member-rooms"],
          detail: `All ${memberIds.length} member devices of '${grp.label}' are in '${consensusRoom}', but naive name-matching placed the group in '${prevRoom}'.`,
          resolutionHint: `Auto-relinked '${grp.label}' to '${consensusRoom}' via group member consensus.`,
        });
      }
      if (!hasCuratedRoom(overrides, grp.id)) {
        setInferredRoomLocation(store, removedSet, grp.id, consensusRoom, {
          confidence: 0.98,
          tier: "logical_proof",
          rule: "group_member_consensus",
          evidence: [`100% of ${memberIds.length} group member(s) sit in ${consensusRoom}`],
        });
        recordInference({
          rule: "group_member_consensus",
          tier: "logical_proof",
          confidence: 0.98,
          targetId: grp.id,
          summary: `Placed group '${grp.label}' in ${consensusRoom} (${memberIds.length}/${memberIds.length} members match)`,
          evidence: memberIds,
        });
      }
    } else if (uniqueRooms.length > 1) {
      grp.attrs = { ...(grp.attrs || {}), spannedRooms: uniqueRooms };
      const prevRoom = grp.attrs && grp.attrs.roomId;
      if (prevRoom && !uniqueRooms.includes(prevRoom)) {
        addContradiction({
          id: `conflict:group_span:${grp.id}`,
          severity: "info",
          title: `Multi-room group '${grp.label}' bucketed in '${prevRoom}'`,
          nodeId: grp.id,
          sources: ["home-hub-z2m-groups", "z2m-member-rooms"],
          detail: `Members of '${grp.label}' span rooms [${uniqueRooms.join(", ")}], whereas name heuristic matched '${prevRoom}'.`,
          resolutionHint: `Linked '${grp.label}' to spanned rooms [${uniqueRooms.join(", ")}].`,
        });
        store.state.edges = (store.state.edges || []).filter(
          (e) => !(e.from === grp.id && e.type === "LOCATED_IN" && e.to === `room:${prevRoom}`)
        );
      }
      for (const rId of uniqueRooms) {
        addInferredEdge(store, removedSet, {
          from: grp.id,
          to: `room:${rId}`,
          type: "LOCATED_IN",
          confidence: 0.92,
          tier: "logical_proof",
          rule: "group_member_consensus",
          evidence: [`Group contains member devices in ${rId}`],
        });
      }
    }
  }

  // Propagate single-room group membership back to unplaced utility devices
  for (const dev of Object.values(store.state.nodes)) {
    if (dev.type !== "device" || hasCuratedRoom(overrides, dev.id)) continue;
    if ((dev.attrs && dev.attrs.roomId) !== "utility") continue;
    const myGroupRooms = new Set();
    for (const e of store.state.edges || []) {
      if (e.from === dev.id && e.type === "MEMBER_OF" && singleRoomGroupById.has(e.to)) {
        myGroupRooms.add(singleRoomGroupById.get(e.to));
      }
    }
    if (myGroupRooms.size === 1) {
      const targetRoom = Array.from(myGroupRooms)[0];
      setInferredRoomLocation(store, removedSet, dev.id, targetRoom, {
        confidence: 0.92,
        tier: "strong_inference",
        rule: "group_member_consensus",
        evidence: [`Device belongs exclusively to single-room group in ${targetRoom}`],
      });
      recordInference({
        rule: "group_member_consensus",
        tier: "strong_inference",
        confidence: 0.92,
        targetId: dev.id,
        summary: `Placed '${dev.label}' in ${targetRoom} via group membership`,
        evidence: [targetRoom],
      });
    }
  }

  // =========================================================================
  // Rule 2: Node-RED Remote-to-Room Deduction
  // =========================================================================
  const nonGlobalControlledBy = (store.state.edges || []).filter(
    (e) =>
      e.type === "CONTROLLED_BY" &&
      e.attrs &&
      e.attrs.source === "node-red" &&
      !e.attrs.isGlobalLockAll
  );

  const targetsByRemote = new Map();
  for (const e of nonGlobalControlledBy) {
    const targetNode = store.getNode(e.from);
    if (targetNode && (targetNode.tags || []).includes("lock")) continue;
    if (!targetsByRemote.has(e.to)) targetsByRemote.set(e.to, []);
    targetsByRemote.get(e.to).push({ targetId: e.from, tab: e.attrs.tab || "Node-RED" });
  }

  const unplacedDownstairsRemotes = [];
  for (const dev of Object.values(store.state.nodes)) {
    if (dev.type !== "device" || hasCuratedRoom(overrides, dev.id)) continue;
    if ((dev.attrs && dev.attrs.roomId) !== "utility") continue;
    const controls = targetsByRemote.get(dev.id) || [];
    if (!controls.length) continue;

    const targetRooms = new Set();
    const evidenceTargets = [];
    for (const c of controls) {
      const tNode = store.getNode(c.targetId);
      if (!tNode) continue;
      evidenceTargets.push(`${tNode.label} (${c.tab})`);
      if (tNode.type === "device_group" && Array.isArray(tNode.attrs && tNode.attrs.spannedRooms) && tNode.attrs.spannedRooms.length > 1) {
        for (const sr of tNode.attrs.spannedRooms) targetRooms.add(sr);
      } else {
        for (const r of getNodeRoomIds(store, c.targetId)) {
          if (r !== "utility") targetRooms.add(r);
        }
      }
    }

    if (targetRooms.size === 1) {
      const onlyRoom = Array.from(targetRooms)[0];
      setInferredRoomLocation(store, removedSet, dev.id, onlyRoom, {
        confidence: 0.95,
        tier: "logical_proof",
        rule: "nodered_remote_room_deduction",
        evidence: [`Node-RED wires ${dev.label} exclusively to ${onlyRoom}: ${evidenceTargets.join(", ")}`],
      });
      recordInference({
        rule: "nodered_remote_room_deduction",
        tier: "logical_proof",
        confidence: 0.95,
        targetId: dev.id,
        summary: `Deduced '${dev.label}' sits in ${onlyRoom} from Node-RED wiring (${evidenceTargets.join(", ")})`,
        evidence: evidenceTargets,
      });
    } else if (targetRooms.size > 1) {
      dev.tags = Array.from(new Set([...(dev.tags || []), "downstairs_remote"]));
      unplacedDownstairsRemotes.push({
        id: dev.id,
        label: dev.label,
        rooms: Array.from(targetRooms),
      });
    }
  }

  // =========================================================================
  // Rule 3: Host Physical Room Propagation & Contradiction Detection
  // =========================================================================
  for (const host of Object.values(store.state.nodes)) {
    if (host.type !== "host") continue;
    if (hasCuratedRoom(overrides, host.id)) continue;

    const claims = new Map(); // roomId -> Set(sources)
    function addClaim(roomId, src) {
      if (!roomId || roomId === "utility" || !store.getNode(`room:${roomId}`)) return;
      if (!claims.has(roomId)) claims.set(roomId, new Set());
      claims.get(roomId).add(src);
    }

    // (a) Hosted media_target locations
    for (const e of store.state.edges || []) {
      if (e.from === host.id && e.type === "HOSTS" && e.to.startsWith("media_target:")) {
        const mt = store.getNode(e.to);
        if (mt && mt.attrs && mt.attrs.roomId) {
          addClaim(mt.attrs.roomId, `media_target:${mt.attrs.targetId || mt.label}`);
        }
      }
    }
    // (b) Gamepad / Game Caster roomId
    if (host.attrs && host.attrs.gamepadRoomId) {
      addClaim(host.attrs.gamepadRoomId, "gamepad-router");
    }
    // (c) Non-cluster-power plugs powering this host
    for (const e of store.state.edges || []) {
      if (e.to === host.id && e.type === "POWERS" && e.from !== "device:cluster_power") {
        const plug = store.getNode(e.from);
        if (plug && plug.attrs && plug.attrs.roomId && plug.attrs.roomId !== "utility") {
          addClaim(plug.attrs.roomId, `power:${plug.label}`);
        }
      }
    }
    // (d) Direct host hint from static/live metadata
    if (host.attrs && host.attrs.roomHint) {
      addClaim(host.attrs.roomHint, host.attrs.roomHintSource || "host-metadata");
    }

    if (claims.size === 1) {
      const [roomId, srcs] = Array.from(claims.entries())[0];
      const srcList = Array.from(srcs);
      setInferredRoomLocation(store, removedSet, host.id, roomId, {
        confidence: 0.92,
        tier: "strong_inference",
        rule: "hosted_target_room_propagation",
        evidence: srcList,
      });
      recordInference({
        rule: "hosted_target_room_propagation",
        tier: "strong_inference",
        confidence: 0.92,
        targetId: host.id,
        summary: `Placed host '${host.label}' in ${roomId} via ${srcList.join(", ")}`,
        evidence: srcList,
      });
    } else if (claims.size > 1) {
      const claimList = Array.from(claims.entries()).map(([r, s]) => ({
        roomId: r,
        roomName: (store.getNode(`room:${r}`) || {}).label || r,
        sources: Array.from(s),
      }));
      addContradiction({
        id: `conflict:room:${host.id}`,
        severity: "warn",
        title: `Conflicting physical rooms for '${host.label}'`,
        nodeId: host.id,
        sources: claimList.flatMap((c) => c.sources),
        detail: claimList.map((c) => `${c.roomName} (${c.sources.join(", ")})`).join(" vs "),
        resolutionHint: "Confirm which room this host physically sits in to clear the conflict.",
      });
      addProposal({
        id: `proposal:resolve:${host.id}`,
        kind: "contradiction_resolution",
        priority: "high",
        title: `Resolve room conflict for ${host.label}`,
        question: `Which physical room is '${host.label}' actually located in? (${claimList.map((c) => `${c.roomName} per ${c.sources.join("+")}`).join(" vs ")})`,
        nodeId: host.id,
        confidence: 0.5,
        evidence: claimList.map((c) => `${c.sources.join(", ")} -> ${c.roomId}`),
        recommendedOption: 0,
        options: claimList.map((c) => ({
          label: `${c.roomName} (${c.roomId})`,
          description: `Assign ${host.label} (and reconcile hosted targets) to ${c.roomName}`,
          patches: [{ nodeId: host.id, patch: { roomId: c.roomId, verified: true } }],
        })),
      });
    }
  }

  // =========================================================================
  // Rule 4: Cluster Power & Android Cluster Co-Location
  // =========================================================================
  const clusterPower = store.getNode("device:cluster_power");
  const androidHosts = (store.state.edges || [])
    .filter((e) => e.from === "device:cluster_power" && e.type === "POWERS")
    .map((e) => store.getNode(e.to))
    .filter(Boolean);

  if (clusterPower && androidHosts.length > 0) {
    const curatedRooms = new Set();
    const cpCurated = overrides.nodePatches && overrides.nodePatches["device:cluster_power"] && overrides.nodePatches["device:cluster_power"].roomId;
    if (cpCurated && cpCurated !== "utility") curatedRooms.add(cpCurated);
    for (const h of androidHosts) {
      const hr = overrides.nodePatches && overrides.nodePatches[h.id] && overrides.nodePatches[h.id].roomId;
      if (hr && hr !== "utility") curatedRooms.add(hr);
    }
    if (curatedRooms.size === 1) {
      const rackRoom = Array.from(curatedRooms)[0];
      if (!hasCuratedRoom(overrides, "device:cluster_power")) {
        setInferredRoomLocation(store, removedSet, "device:cluster_power", rackRoom, {
          confidence: 0.9,
          tier: "strong_inference",
          rule: "cluster_power_co_location",
          evidence: [`Propagated from co-located Android cluster rack in ${rackRoom}`],
        });
      }
      for (const h of androidHosts) {
        if (!hasCuratedRoom(overrides, h.id)) {
          setInferredRoomLocation(store, removedSet, h.id, rackRoom, {
            confidence: 0.9,
            tier: "strong_inference",
            rule: "cluster_power_co_location",
            evidence: [`Powered by Cluster Power in ${rackRoom}`],
          });
        }
      }
      recordInference({
        rule: "cluster_power_co_location",
        tier: "strong_inference",
        confidence: 0.9,
        targetId: "device:cluster_power",
        summary: `Co-located Cluster Power and ${androidHosts.length} Android phones in ${rackRoom}`,
        evidence: androidHosts.map((h) => h.id),
      });
    } else if (curatedRooms.size === 0) {
      const rackTargets = ["device:cluster_power", ...androidHosts.map((h) => h.id)];
      addProposal({
        id: "proposal:cluster_rack_room",
        kind: "missing_location",
        priority: "high",
        title: "Assign physical room for Pocket Cloud Android rack + Cluster Power",
        question: `Which room holds the Cluster Power strip and the ${androidHosts.length} Android cluster phones (${androidHosts.map((h) => h.label).join(", ")})?`,
        nodeId: "device:cluster_power",
        confidence: 0.85,
        evidence: [`Cluster Power supplies all ${androidHosts.length} Android hosts`],
        recommendedOption: 0,
        options: [
          { id: "office", label: "Office" },
          { id: "media_room", label: "Media Room" },
          { id: "sitting_room", label: "Sitting Room" },
          { id: "basement", label: "Basement" },
          { id: "bedroom", label: "Master Bedroom" },
        ]
          .filter((o) => store.getNode(`room:${o.id}`))
          .map((o) => ({
            label: o.label,
            description: `Place Cluster Power and all ${androidHosts.length} Android phones in ${o.label}`,
            patches: rackTargets.map((id) => ({ nodeId: id, patch: { roomId: o.id, verified: true } })),
          })),
      });
    }
  }

  // =========================================================================
  // Rule 5: Infrastructure, Docker, Singleton & App Dependency Wiring
  // =========================================================================
  const siteCfg = getKgSiteConfig();
  const siteNodes = (siteCfg && siteCfg.nodes) || {};
  const kgHints = (siteCfg && siteCfg.kgHints) || {};
  const serverHost = findHostNode(
    store,
    siteNodes.server,
    (h) => h.attrs && (h.attrs.agentPort === 8088 || (h.attrs.roles || []).includes("docker"))
  );
  const serverHostId = serverHost ? serverHost.id : null;
  const ser2netNode = findContainerNode(store, "zigbee2mqtt-ser2net");
  if (store.getNode("singleton:zigbee2mqtt") && (ser2netNode || serverHostId)) {
    const depTarget = ser2netNode ? ser2netNode.id : serverHostId;
    addInferredEdge(store, removedSet, {
      from: "singleton:zigbee2mqtt",
      to: depTarget,
      type: "DEPENDS_ON",
      confidence: 0.99,
      tier: "logical_proof",
      rule: "infrastructure_dependencies",
      evidence: ["Zigbee2MQTT connects to ZStack3x0 coordinator via ser2net :6638"],
    });
  }

  const haContainer = findContainerNode(store, "homeassistant");
  const frigateContainer = findContainerNode(store, "frigate");
  const steamContainer = findContainerNode(store, "steam-headless");
  const gamepadContainer = findContainerNode(store, /pocket-gamepad/i);

  for (const node of Object.values(store.state.nodes)) {
    if (node.type === "device" && node.attrs && node.attrs.source === "z2m") {
      addInferredEdge(store, removedSet, {
        from: node.id,
        to: "singleton:zigbee2mqtt",
        type: "DEPENDS_ON",
        confidence: 0.99,
        tier: "logical_proof",
        rule: "infrastructure_dependencies",
        evidence: ["Z2M device managed by zigbee2mqtt coordinator"],
      });
    } else if (node.type === "device_group") {
      addInferredEdge(store, removedSet, {
        from: node.id,
        to: "singleton:zigbee2mqtt",
        type: "DEPENDS_ON",
        confidence: 0.99,
        tier: "logical_proof",
        rule: "infrastructure_dependencies",
        evidence: ["Zigbee group managed by zigbee2mqtt"],
      });
    } else if (node.type === "automation" && node.attrs && node.attrs.source === "Node-RED") {
      addInferredEdge(store, removedSet, {
        from: node.id,
        to: "singleton:node-red",
        type: "DEPENDS_ON",
        confidence: 0.99,
        tier: "logical_proof",
        rule: "infrastructure_dependencies",
        evidence: ["Flow executes on Node-RED singleton"],
      });
    } else if (node.type === "automation" && node.attrs && node.attrs.source === "Home Assistant") {
      const haTarget = haContainer ? haContainer.id : serverHostId;
      if (haTarget) {
        addInferredEdge(store, removedSet, {
          from: node.id,
          to: haTarget,
          type: "DEPENDS_ON",
          confidence: 0.96,
          tier: "logical_proof",
          rule: "infrastructure_dependencies",
          evidence: ["Automation executes in Home Assistant"],
        });
      }
    }
  }

  if (haContainer) {
    addInferredEdge(store, removedSet, {
      from: haContainer.id,
      to: "singleton:mosquitto",
      type: "DEPENDS_ON",
      confidence: 0.97,
      tier: "logical_proof",
      rule: "infrastructure_dependencies",
      evidence: ["Home Assistant integrates Zigbee2MQTT & Frigate via Mosquitto"],
    });
  }
  if (frigateContainer) {
    addInferredEdge(store, removedSet, {
      from: frigateContainer.id,
      to: "singleton:mosquitto",
      type: "DEPENDS_ON",
      confidence: 0.98,
      tier: "logical_proof",
      rule: "infrastructure_dependencies",
      evidence: ["Frigate mqtt.host points to active Mosquitto"],
    });
    addInferredEdge(store, removedSet, {
      from: frigateContainer.id,
      to: "mqtt_topic:frigate/#",
      type: "PUBLISHES_TO",
      confidence: 0.99,
      tier: "logical_proof",
      rule: "infrastructure_dependencies",
      evidence: ["Frigate publishes detection & camera state to frigate/#"],
    });
  }

  // Standby Docker singletons
  for (const dc of Object.values(store.state.nodes).filter((n) => n.type === "docker_container")) {
    const cname = dc.attrs && dc.attrs.name;
    if (cname === "mqtt") {
      addInferredEdge(store, removedSet, {
        from: dc.id,
        to: "singleton:mosquitto",
        type: "STANDBY_FOR",
        confidence: 0.99,
        tier: "logical_proof",
        rule: "infrastructure_dependencies",
        evidence: ["Legacy Docker mqtt standby"],
      });
    } else if (cname === "docker-zigbee2mqtt") {
      addInferredEdge(store, removedSet, {
        from: dc.id,
        to: "singleton:zigbee2mqtt",
        type: "STANDBY_FOR",
        confidence: 0.99,
        tier: "logical_proof",
        rule: "infrastructure_dependencies",
        evidence: ["Standby Docker Zigbee2MQTT container"],
      });
    } else if (cname === "docker-node-red") {
      addInferredEdge(store, removedSet, {
        from: dc.id,
        to: "singleton:node-red",
        type: "STANDBY_FOR",
        confidence: 0.99,
        tier: "logical_proof",
        rule: "infrastructure_dependencies",
        evidence: ["Standby Docker Node-RED container"],
      });
    }
  }

  const gameHost = findHostNode(
    store,
    siteNodes.gameHost,
    (h) => h.attrs && (h.attrs.sunshineHost || (h.attrs.capabilities || []).includes("sunshine"))
  );

  // App cross-dependencies & subscriptions
  const appDeps = [
    ["app:home-hub", "singleton:zigbee2mqtt", "DEPENDS_ON", "Home Hub controls Zigbee2MQTT devices"],
    ["app:home-hub", "singleton:node-red", "DEPENDS_ON", "Home Hub monitors Node-RED status"],
    ...(frigateContainer ? [["app:home-hub", frigateContainer.id, "DEPENDS_ON", "Home Hub fetches Frigate NVR cameras & events"]] : []),
    ...(haContainer ? [["app:home-hub", haContainer.id, "DEPENDS_ON", "Home Hub integrates Home Assistant entities"]] : []),
    ["app:home-hub", "app:waymark", "DEPENDS_ON", "Home Hub Floorplan syncs with Waymark sheet"],
    ["app:mqtt-profiler", "mqtt_topic:zigbee2mqtt/#", "SUBSCRIBES_TO", "MQTT Profiler records Zigbee2MQTT traffic"],
    ["app:mqtt-profiler", "mqtt_topic:frigate/#", "SUBSCRIBES_TO", "MQTT Profiler records Frigate NVR events"],
    ["app:mqtt-profiler", "mqtt_topic:pocketcloud/v1/events/#", "SUBSCRIBES_TO", "MQTT Profiler records cluster app events"],
    ["app:mqtt-profiler", "mqtt_topic:pocketcloud/v1/media/#", "SUBSCRIBES_TO", "MQTT Profiler records media bus events"],
    ["app:knowledge-graph", "app:home-hub", "DEPENDS_ON", "Knowledge Graph ingests Home Hub overview & floorplan"],
    ["app:knowledge-graph", "app:mqtt-profiler", "DEPENDS_ON", "Knowledge Graph ingests MQTT Profiler routines"],
    ["app:knowledge-graph", "app:disc-caster", "DEPENDS_ON", "Knowledge Graph ingests Disc Caster state & targets"],
    ["app:knowledge-graph", "app:game-caster", "DEPENDS_ON", "Knowledge Graph ingests Game Caster discovery"],
    ["app:knowledge-graph", "app:sound-caster", "DEPENDS_ON", "Knowledge Graph ingests Sound Caster speakers"],
    ["app:knowledge-graph", "app:cad-studio", "DEPENDS_ON", "Knowledge Graph ingests CAD Studio printer state"],
    ...(steamContainer ? [["app:game-caster", steamContainer.id, "DEPENDS_ON", "Game Caster streams Steam Headless"]] : []),
    ...(gamepadContainer ? [["app:game-caster", gamepadContainer.id, "DEPENDS_ON", "Game Caster routes Stadia controllers"]] : []),
    ...(gameHost ? [["app:game-caster", gameHost.id, "DEPENDS_ON", `Game Caster discovers RetroPie & Sunshine on ${gameHost.label}`]] : []),
    ["app:cad-studio", "device:3d_printer", "OPERATES_ON", "CAD Studio monitors & slices for networked 3D printers"],
    ...(serverHostId ? [["app:sound-caster", serverHostId, "DEPENDS_ON", `Sound Caster defaults to host ${serverHost.label}`]] : []),
  ];
  for (const [from, to, type, ev] of appDeps) {
    addInferredEdge(store, removedSet, {
      from,
      to,
      type,
      confidence: 0.96,
      tier: "logical_proof",
      rule: "infrastructure_dependencies",
      evidence: [ev],
    });
  }

  // =========================================================================
  // Rule 6: Integrations & Catalog Automations Interlinking
  // =========================================================================
  const allRooms = Object.values(store.state.nodes).filter((n) => n.type === "room");
  const allDevices = Object.values(store.state.nodes).filter((n) => n.type === "device");

  const integrationRules = {
    "integration:zigbee2mqtt": { deps: ["singleton:zigbee2mqtt"], rooms: [] },
    "integration:google_nest": { deps: [], rooms: ["dining_room", "office"] },
    "integration:3d_printer": { deps: ["device:3d_printer", "app:cad-studio"], rooms: ["office"] },
    "integration:frigate_nvr": { deps: [...(frigateContainer ? [frigateContainer.id] : []), "mqtt_topic:frigate/#"], rooms: [] },
    "integration:govee_lan_ble": { deps: [], rooms: ["office", "grill", "patio"] },
    "integration:switchbot_ble": { deps: [], rooms: ["upstairs_bathroom"] },
    "integration:tp_link_kasa": { deps: [], rooms: ["media_room", "upstairs_bathroom"] },
    "integration:lg_webos_thinq": { deps: [], rooms: ["media_room", "stairs"] },
    "integration:esphome": { deps: [], rooms: ["sitting_room"] },
    "integration:tuya_localtuya": { deps: [], rooms: ["foyer", "kitchen"] },
    "integration:google_cast_snapcast": { deps: ["media_provider:sound-caster"], rooms: ["kitchen", "office"] },
    "integration:google_cast": { deps: ["media_provider:sound-caster"], rooms: ["sitting_room", "bedroom"] },
    "integration:google_mesh_wifi": { deps: ["app:home-hub"], rooms: ["office"] },
  };

  for (const integ of Object.values(store.state.nodes).filter((n) => n.type === "integration")) {
    const hostVal = integ.attrs && integ.attrs.host;
    if (hostVal && store.getNode(`host:${hostVal}`)) {
      addInferredEdge(store, removedSet, {
        from: `host:${hostVal}`,
        to: integ.id,
        type: "HOSTS",
        confidence: 0.97,
        tier: "logical_proof",
        rule: "integration_and_automation_linking",
        evidence: [`Integration host=${hostVal}`],
      });
    } else if (haContainer) {
      addInferredEdge(store, removedSet, {
        from: integ.id,
        to: haContainer.id,
        type: "DEPENDS_ON",
        confidence: 0.94,
        tier: "logical_proof",
        rule: "integration_and_automation_linking",
        evidence: ["Managed as Home Assistant integration"],
      });
    } else if (!integrationRules[integ.id] && store.getNode("app:home-hub")) {
      addInferredEdge(store, removedSet, {
        from: integ.id,
        to: "app:home-hub",
        type: "DEPENDS_ON",
        confidence: 0.85,
        tier: "logical_proof",
        rule: "integration_and_automation_linking",
        evidence: ["Home Hub aggregates integration telemetry"],
      });
    }

    const spec = integrationRules[integ.id];
    if (spec) {
      for (const d of spec.deps) {
        addInferredEdge(store, removedSet, {
          from: integ.id,
          to: d,
          type: d.startsWith("mqtt_topic:") ? "SUBSCRIBES_TO" : "DEPENDS_ON",
          confidence: 0.95,
          tier: "logical_proof",
          rule: "integration_and_automation_linking",
          evidence: [`Domain mapping for ${integ.label}`],
        });
      }
      for (const rId of spec.rooms) {
        addInferredEdge(store, removedSet, {
          from: integ.id,
          to: `room:${rId}`,
          type: "OPERATES_ON",
          confidence: 0.9,
          tier: "strong_inference",
          rule: "integration_and_automation_linking",
          evidence: [`Integration summary references ${rId}`],
        });
      }
    }

    // Also match any room names in summary
    const summaryLow = `${integ.label} ${(integ.attrs && integ.attrs.summary) || ""}`.toLowerCase();
    for (const r of allRooms) {
      const names = [r.label, r.attrs && r.attrs.roomId].filter(Boolean);
      if (names.some((nm) => nm.length > 3 && summaryLow.includes(String(nm).toLowerCase()))) {
        addInferredEdge(store, removedSet, {
          from: integ.id,
          to: r.id,
          type: "OPERATES_ON",
          confidence: 0.88,
          tier: "strong_inference",
          rule: "integration_and_automation_linking",
          evidence: [`Summary mentions '${r.label}'`],
        });
      }
    }
  }

  // Vertical floor adjacency so every house level belongs to one building component
  const floorPairs = [
    ["floor:basement", "floor:downstairs"],
    ["floor:downstairs", "floor:upstairs"],
    ["floor:downstairs", "floor:outdoors"],
  ];
  for (const [fA, fB] of floorPairs) {
    if (store.getNode(fA) && store.getNode(fB)) {
      addInferredEdge(store, removedSet, {
        from: fA,
        to: fB,
        type: "ADJACENT_TO",
        confidence: 0.95,
        tier: "logical_proof",
        rule: "floor_spatial_adjacency",
        evidence: ["Physical building level adjacency"],
      });
    }
  }

  // Link catalog automations
  const lockIds = ["device:front_door_lock", "device:back_door_lock", "device:garage_door_lock"];
  const catalogAutoLinks = {
    "automation:garage_door_motor_state_machine": {
      triggers: ["device:garage_door_plug"],
      operatesOn: ["device:garage_door_lock", "room:garage"],
    },
    "automation:all_remotes_hold_lock_all": {
      triggers: ["device:foyer_remote", "device:remote_1", "device:remote_2", "device:remote_3", "device:remote_4", "device:remote_5"],
      operatesOn: lockIds,
    },
    "automation:door_lock_toggles": {
      triggers: ["device:foyer_remote"],
      operatesOn: lockIds,
    },
    "automation:downstairs_bedroom_buttons": {
      triggers: ["device:remote_1", "device:remote_2", "device:remote_3", "device:remote_4", "device:remote_5", "device:office_button"],
      operatesOn: ["room:office", "room:sitting_room", "room:dining_room", "room:kitchen", "room:bedroom"],
    },
    "automation:advanced_downstairs_circadian_lighting": {
      triggers: [],
      operatesOn: ["room:sitting_room", "room:dining_room", "room:kitchen", "room:foyer"],
    },
    "automation:profile_multi_remotes_lutron_dimmers": {
      triggers: ["device:remote_wheel", "device:4_button_zigbee_remote"],
      operatesOn: ["room:sitting_room", "room:dining_room", "room:kitchen"],
    },
    ...((kgHints && kgHints.automations) || {}),
  };

  for (const auto of Object.values(store.state.nodes).filter((n) => n.type === "automation")) {
    const spec = catalogAutoLinks[auto.id];
    if (spec) {
      for (const tr of spec.triggers) {
        addInferredEdge(store, removedSet, {
          from: tr,
          to: auto.id,
          type: "TRIGGERS",
          confidence: 0.95,
          tier: "logical_proof",
          rule: "integration_and_automation_linking",
          evidence: [`Automation trigger mapping for ${auto.label}`],
        });
      }
      for (const op of spec.operatesOn) {
        addInferredEdge(store, removedSet, {
          from: auto.id,
          to: op,
          type: "OPERATES_ON",
          confidence: 0.95,
          tier: "logical_proof",
          rule: "integration_and_automation_linking",
          evidence: [`Automation target mapping for ${auto.label}`],
        });
      }
    }
    // Generic fallback text matching for any live/custom automation
    const textLow = `${auto.label} ${(auto.attrs && auto.attrs.trigger) || ""} ${(auto.attrs && auto.attrs.detail) || ""}`.toLowerCase();
    for (const r of allRooms) {
      if (r.label && r.label.length > 3 && textLow.includes(r.label.toLowerCase())) {
        addInferredEdge(store, removedSet, {
          from: auto.id,
          to: r.id,
          type: "OPERATES_ON",
          confidence: 0.85,
          tier: "strong_inference",
          rule: "integration_and_automation_linking",
          evidence: [`Automation references room '${r.label}'`],
        });
      }
    }
    for (const d of allDevices) {
      if (d.label && d.label.length > 4 && textLow.includes(d.label.toLowerCase())) {
        addInferredEdge(store, removedSet, {
          from: auto.id,
          to: d.id,
          type: "OPERATES_ON",
          confidence: 0.88,
          tier: "strong_inference",
          rule: "integration_and_automation_linking",
          evidence: [`Automation references device '${d.label}'`],
        });
      }
    }
  }

  // =========================================================================
  // Rule 7: MCP Tool Subsystem Linking
  // =========================================================================
  const workstationHost = findHostNode(
    store,
    siteNodes.workstation,
    (h) => h.attrs && ((h.attrs.roles || []).includes("agy") || (h.attrs.capabilities || []).includes("agy"))
  );
  const tvHost = findHostNode(
    store,
    siteNodes.tvDownstairs,
    (h) => h.attrs && (h.attrs.capabilities || []).includes("kodi")
  );
  const toolAndroidHosts = Object.values(store.state.nodes)
    .filter((n) => n && n.type === "host" && n.attrs && n.attrs.platform === "android")
    .slice(0, 2)
    .map((n) => n.id);
  const tabletHost = findHostNode(
    store,
    siteNodes.tablet,
    (h) => h.attrs && (h.attrs.capabilities || []).includes("crostini")
  );

  const toolTargets = {
    "tool:cluster_home": ["app:home-hub", "singleton:zigbee2mqtt"],
    "tool:cluster_media": ["media_provider:disc-caster", "app:disc-caster"],
    "tool:cluster_sound": ["media_provider:sound-caster", "app:sound-caster"],
    "tool:cluster_mqtt_profile": ["app:mqtt-profiler", "singleton:mosquitto"],
    "tool:cluster_energy": ["device:cluster_power", "app:home-hub"],
    "tool:cluster_graph": ["app:knowledge-graph"],
    "tool:cluster_gamepad": ["app:game-caster", ...(gameHost ? [gameHost.id] : [])],
    "tool:cluster_cad": ["app:cad-studio", "device:3d_printer"],
    "tool:cluster_apps": ["app:waymark", "app:home-hub", "app:knowledge-graph"],
    "tool:cluster_ideas": ["app:waymark"],
    "tool:cluster_agy": [workstationHost ? workstationHost.id : null, tabletHost ? tabletHost.id : null].filter(Boolean),
    "tool:cluster_guardian": [tvHost ? tvHost.id : null, "singleton:mosquitto"].filter(Boolean),
    "tool:cluster_status": [tvHost ? tvHost.id : null, "singleton:mosquitto"].filter(Boolean),
    "tool:cluster_sync": tvHost ? [tvHost.id] : [],
    "tool:cluster_doctor": [tvHost ? tvHost.id : null, "singleton:mosquitto"].filter(Boolean),
    "tool:cluster_verify": tvHost ? [tvHost.id] : [],
    "tool:cluster_cleanup": tvHost ? [tvHost.id] : [],
    "tool:cluster_update": toolAndroidHosts,
    "tool:cluster_broadcast": ["singleton:mosquitto"],
    "tool:cluster_dispatch": [serverHostId, workstationHost ? workstationHost.id : null].filter(Boolean),
    "tool:node_exec": toolAndroidHosts.slice(0, 1),
    "tool:node_service": ["singleton:mosquitto", "singleton:zigbee2mqtt", "singleton:node-red"],
    "tool:node_logs": toolAndroidHosts.slice(0, 1),
    "tool:node_files": toolAndroidHosts.slice(0, 1),
    "tool:node_deploy": toolAndroidHosts.slice(0, 1),
    "tool:node_hardware": toolAndroidHosts.slice(0, 1),
    "tool:node_android": toolAndroidHosts.slice(0, 1),
    "tool:bt_mesh": toolAndroidHosts,
    "tool:device_preflight": toolAndroidHosts.slice(0, 1),
    "tool:device_scrub": toolAndroidHosts.slice(0, 1),
  };

  for (const toolNode of Object.values(store.state.nodes).filter((n) => n.type === "tool")) {
    const targets = toolTargets[toolNode.id] || ["app:knowledge-graph", "singleton:mosquitto"];
    let linked = 0;
    for (const tgt of targets) {
      if (
        addInferredEdge(store, removedSet, {
          from: toolNode.id,
          to: tgt,
          type: "OPERATES_ON",
          confidence: 0.99,
          tier: "logical_proof",
          rule: "mcp_tool_linking",
          evidence: [`MCP tool ${toolNode.label} manages ${tgt}`],
        })
      ) {
        linked += 1;
      }
    }
    if (linked === 0) {
      addInferredEdge(store, removedSet, {
        from: toolNode.id,
        to: "singleton:mosquitto",
        type: "OPERATES_ON",
        confidence: 0.9,
        tier: "strong_inference",
        rule: "mcp_tool_linking",
        evidence: ["Cluster MCP control plane tool"],
      });
    }
  }

  // =========================================================================
  // Rule 8: Floorplan & BIM Spatial Adjacency, Containment & Proximity
  // =========================================================================
  const fp = context.liveFloorplan;
  const bimObj = context.liveBim && (context.liveBim.bim || context.liveBim);
  const fpObj = fp && (fp.floorplan || fp);
  const fpItems = fpObj && Array.isArray(fpObj.items) ? fpObj.items : [];
  const northAngle = Number((bimObj && bimObj.northAngle) ?? (fpObj && fpObj.northAngle) ?? 0) || 0;

  const cardinalStep = (dx, dy) => {
    if (Math.abs(dx) < 1e-3 && Math.abs(dy) < 1e-3) return null;
    const az = (((Math.atan2(dx, -dy) * 180) / Math.PI) + 360) % 360;
    const bearing = (((az - northAngle) % 360) + 360) % 360;
    const names = ["North", "Northeast", "East", "Southeast", "South", "Southwest", "West", "Northwest"];
    return names[Math.round(bearing / 45) % 8];
  };

  if (fpItems.length > 0) {
    const roomBoxes = fpItems.filter((it) => it && it.kind === "room");
    const doorBoxes = fpItems.filter((it) => it && it.kind === "fixture" && String(it.type || "").toLowerCase() === "door");

    function resolveMappedRooms(it) {
      const mapped = (it.roomTelemetry && Array.isArray(it.roomTelemetry.mappedRoomIds) && it.roomTelemetry.mappedRoomIds) || [];
      if (mapped.length) return mapped.filter((r) => store.getNode(`room:${r}`));
      if (it.kgNodeId && store.getNode(it.kgNodeId)) return [it.kgNodeId.replace(/^room:/, "")];
      if (it.roomId && store.getNode(`room:${it.roomId}`)) return [it.roomId];
      const lbl = slugify(it.label || "");
      const match = allRooms.find((r) => slugify(r.label) === lbl || (r.aliases || []).some((a) => slugify(a) === lbl));
      return match ? [match.attrs.roomId || match.id.replace(/^room:/, "")] : [];
    }

    for (let i = 0; i < roomBoxes.length; i++) {
      const a = roomBoxes[i];
      const roomsA = resolveMappedRooms(a);
      if (!roomsA.length) continue;
      for (let j = i + 1; j < roomBoxes.length; j++) {
        const b = roomBoxes[j];
        if ((a.floor || 1) !== (b.floor || 1)) continue;
        const roomsB = resolveMappedRooms(b);
        if (!roomsB.length) continue;
        const dist = boxDistance(a, b);
        const joinedByDoor = doorBoxes.some((d) => (d.floor || 1) === (a.floor || 1) && boxDistance(d, a) <= 35 && boxDistance(d, b) <= 35);
        if (dist <= 35 || joinedByDoor) {
          const acx = (Number(a.x) || 0) + (Number(a.width) || 0) / 2;
          const acy = (Number(a.y) || 0) + (Number(a.height) || 0) / 2;
          const bcx = (Number(b.x) || 0) + (Number(b.width) || 0) / 2;
          const bcy = (Number(b.y) || 0) + (Number(b.height) || 0) / 2;
          const dirAB = cardinalStep(bcx - acx, bcy - acy);
          const dirBA = cardinalStep(acx - bcx, acy - bcy);
          for (const ra of roomsA) {
            for (const rb of roomsB) {
              if (ra === rb) continue;
              const reason = joinedByDoor
                ? `Connected by door on floorplan (${a.label} <-> ${b.label})`
                : `Adjacent bounding boxes on floorplan (${Math.round(dist)}px apart)`;
              addInferredEdge(store, removedSet, {
                from: `room:${ra}`,
                to: `room:${rb}`,
                type: "ADJACENT_TO",
                confidence: 0.92,
                tier: "logical_proof",
                rule: "floorplan_room_adjacency",
                direction: dirAB,
                evidence: [dirAB ? `${reason} (${dirAB})` : reason],
              });
              addInferredEdge(store, removedSet, {
                from: `room:${rb}`,
                to: `room:${ra}`,
                type: "ADJACENT_TO",
                confidence: 0.92,
                tier: "logical_proof",
                rule: "floorplan_room_adjacency",
                direction: dirBA,
                evidence: [dirBA ? `${reason} (${dirBA})` : reason],
              });
            }
          }
        }
      }
    }
  }

  // BIM Spatial Containment Proof & Mismatch Detection
  for (const node of Object.values(store.state.nodes)) {
    if (!node || !node.attrs || !node.attrs.bimLinked || !node.attrs.bimRoomId) continue;
    if (!["device", "host", "media_target", "device_group"].includes(node.type)) continue;
    if (hasCuratedRoom(overrides, node.id)) continue;
    const bimRoom = node.attrs.bimRoomId;
    if (!store.getNode(`room:${bimRoom}`)) continue;
    const currentRoom = node.attrs.roomId;
    if (!currentRoom || currentRoom === "utility") {
      setInferredRoomLocation(store, removedSet, node.id, bimRoom, {
        confidence: 0.96,
        tier: "logical_proof",
        rule: "bim_spatial_containment",
        evidence: [`Placed inside '${bimRoom}' bounds on Waymark Floorplan / BIM`],
      });
      recordInference({
        rule: "bim_spatial_containment",
        tier: "logical_proof",
        confidence: 0.96,
        targetId: node.id,
        summary: `Placed '${node.label}' in ${bimRoom} via BIM floorplan containment`,
        evidence: [`room:${bimRoom}`],
      });
    } else if (currentRoom !== bimRoom) {
      addContradiction({
        id: `conflict:bim_room:${node.id}`,
        severity: "warn",
        title: `BIM floorplan places '${node.label}' in '${bimRoom}', vs '${currentRoom}'`,
        nodeId: node.id,
        sources: ["waymark-bim", "home-hub"],
        detail: `Floorplan placement sits in '${bimRoom}', whereas current inventory/Home Hub room is '${currentRoom}'.`,
        resolutionHint: `Accept BIM placement ('${bimRoom}') or keep '${currentRoom}'.`,
      });
      addProposal({
        id: `proposal:resolve_bim_room:${node.id}`,
        title: `Resolve BIM vs Home Hub room for ${node.label}`,
        nodeId: node.id,
        conflictId: `conflict:bim_room:${node.id}`,
        options: [
          {
            label: `Use BIM placement (${bimRoom})`,
            patch: { roomId: bimRoom, verified: true, notes: `Confirmed in ${bimRoom} from floorplan BIM coordinates` },
          },
          {
            label: `Keep '${currentRoom}'`,
            patch: { roomId: currentRoom, verified: true, notes: `Kept in ${currentRoom}` },
          },
        ],
      });
    }
  }

  // BIM Spatial Outlet Proximity (within 3 ft of a positioned plug on same floor)
  const positionedNodes = Object.values(store.state.nodes).filter(
    (n) => n && n.attrs && n.attrs.bimCoords && Number.isFinite(Number(n.attrs.bimCoords.xFt))
  );
  const plugNodes = positionedNodes.filter(
    (n) => n.type === "device" && /outlet|plug|switch/i.test(`${n.label} ${n.attrs.category || ""}`)
  );
  for (const target of positionedNodes) {
    if (!["host", "media_target", "bim_asset"].includes(target.type)) continue;
    const tc = target.attrs.bimCoords;
    let nearestPlug = null;
    let nearestDist = Infinity;
    for (const pl of plugNodes) {
      if (pl.id === target.id) continue;
      const pc = pl.attrs.bimCoords;
      if (Number(pc.level) !== Number(tc.level)) continue;
      const d = Math.hypot(Number(tc.xFt) - Number(pc.xFt), Number(tc.yFt) - Number(pc.yFt));
      if (d <= 3.0 && d < nearestDist) {
        nearestDist = d;
        nearestPlug = pl;
      }
    }
    if (nearestPlug) {
      target.attrs.bimNearOutletId = nearestPlug.id;
      target.attrs.bimNearOutletDistFt = Number(nearestDist.toFixed(2));
      recordInference({
        rule: "bim_power_proximity",
        tier: "strong_inference",
        confidence: 0.85,
        targetId: target.id,
        summary: `'${target.label}' sits ${nearestDist.toFixed(1)} ft from '${nearestPlug.label}'`,
        evidence: [nearestPlug.id],
      });
    }
  }

  // Ground-Truth BIM Unlabeled Room Curation Proposals
  const bimRoomsNeedingLabel = Object.values(store.state.nodes).filter(
    (n) => n && n.type === "room" && n.attrs && n.attrs.needsLabel === true && n.attrs.bimVerified === true
  );
  const unmappedCanonicalRooms = Object.values(store.state.nodes).filter(
    (n) => n && n.type === "room" && n.attrs && !n.attrs.bimVerified
  );
  for (const bRoom of bimRoomsNeedingLabel) {
    if (hasCuratedRoom(overrides, bRoom.id)) continue;
    const sameFloorCandidates = unmappedCanonicalRooms
      .filter((c) => !bRoom.attrs.floorId || !c.attrs?.floorId || c.attrs.floorId === bRoom.attrs.floorId)
      .slice(0, 4);
    const areaTxt = bRoom.attrs.areaSqFt ? `${bRoom.attrs.areaSqFt} sq ft` : "unknown size";
    const dimTxt = (bRoom.attrs.widthFt && bRoom.attrs.heightFt)
      ? `${Math.round(bRoom.attrs.widthFt)}×${Math.round(bRoom.attrs.heightFt)} ft`
      : "";
    addProposal({
      id: `proposal:label_bim_room:${bRoom.id}`,
      kind: "missing_label",
      priority: "medium",
      title: `Identify ground-truth floorplan room: ${bRoom.label}`,
      question: `Which house room corresponds to ground-truth BIM space '${bRoom.label}' (${dimTxt ? `${dimTxt}, ` : ""}${areaTxt} at x=${bRoom.attrs.xFt ?? "?"}ft, y=${bRoom.attrs.yFt ?? "?"}ft)?`,
      nodeId: bRoom.id,
      options: [
        ...sameFloorCandidates.map((cand) => ({
          label: `Map to ${cand.label}`,
          patch: { label: cand.label, roomId: cand.attrs?.roomId || cand.id.replace(/^room:/, ""), verified: true },
        })),
        {
          label: "Keep as separate zone",
          patch: { verified: true, notes: `Confirmed distinct BIM room '${bRoom.label}'` },
        },
      ],
    });
  }

  const hhAppNode = store.getNode("app:home-hub");
  if (hhAppNode && hhAppNode.attrs && (hhAppNode.attrs.bimAlignmentStatus === "misaligned" || (hhAppNode.attrs.bimAlignmentIssues || []).length > 0)) {
    const issueList = hhAppNode.attrs.bimAlignmentIssues || [];
    addContradiction({
      id: "conflict:bim_alignment",
      severity: hhAppNode.attrs.bimAlignmentStatus === "misaligned" ? "high" : "warn",
      title: `BIM spatial alignment ${hhAppNode.attrs.bimAlignmentStatus || "degraded"} (score ${hhAppNode.attrs.bimAlignmentScore ?? "?"}%)`,
      nodeId: "app:home-hub",
      sources: ["home-hub-bim", "house-model"],
      detail: issueList.join(" | ") || "Cross-functional BIM coordinate alignment checks reported issues.",
      resolutionHint: "Re-import or align floor maps / RF baselines against the active Waymark ground-truth coordinate frame.",
    });
  }

  // =========================================================================
  // Rule 9: Camera, Printer, Power & Operational Gap Proposals
  // =========================================================================
  for (const camHint of (kgHints && Array.isArray(kgHints.cameras) ? kgHints.cameras : [])) {
    if (!camHint || !camHint.name || !camHint.roomId) continue;
    const camNode = store.getNode(`device:${slugify(camHint.name)}`);
    if (camNode && !hasCuratedRoom(overrides, camNode.id) && store.getNode(`room:${camHint.roomId}`)) {
      setInferredRoomLocation(store, removedSet, camNode.id, camHint.roomId, {
        confidence: 0.96,
        tier: "logical_proof",
        rule: "gap_proposals",
        evidence: [`Camera '${camHint.name}' mapped to ${camHint.label || camHint.roomId}`],
      });
      recordInference({
        rule: "gap_proposals",
        tier: "logical_proof",
        confidence: 0.96,
        targetId: camNode.id,
        summary: `Placed Frigate camera '${camHint.name}' in ${camHint.label || camHint.roomId}`,
        evidence: [camHint.name],
      });
    }
  }

  const printerNode = store.getNode("device:3d_printer");
  if (printerNode && !hasCuratedRoom(overrides, printerNode.id)) {
    setInferredRoomLocation(store, removedSet, printerNode.id, "office", {
      confidence: 0.88,
      tier: "strong_inference",
      rule: "gap_proposals",
      evidence: ["house-model maps 3D printer to office"],
    });
    recordInference({
      rule: "gap_proposals",
      tier: "strong_inference",
      confidence: 0.88,
      targetId: printerNode.id,
      summary: "Placed 3D printer in Office",
      evidence: ["house-model:resolveRoomIdForName"],
    });
  }

  // Operational gaps / contradictions from live telemetry
  const liveHome = context.liveHome;
  if (liveHome && liveHome.summary && liveHome.summary.haConnected === false && liveHome.summary.haReachable === true) {
    addContradiction({
      id: "gap:ha_token_unlinked",
      severity: "warn",
      title: "Home Assistant reachable but not authenticated (0 HA entities ingested)",
      nodeId: haContainer ? haContainer.id : (serverHostId || "integration:home_assistant"),
      sources: ["home-hub"],
      detail: "Home Assistant is reachable, but Home Hub lacks an HA Long-Lived Access Token. Climate, EV, appliance, and HA automation entities are unavailable.",
      resolutionHint: "Paste a Home Assistant Long-Lived Access Token in Home Hub Settings.",
    });
  }

  const soundApp = store.getNode("app:sound-caster");
  if (soundApp && soundApp.attrs && soundApp.attrs.deployed === false) {
    addContradiction({
      id: "gap:sound_caster_not_deployed",
      severity: "warn",
      title: `Sound Caster is in catalog but not deployed on ${serverHost ? serverHost.label : "target host"}`,
      nodeId: "app:sound-caster",
      sources: ["fleet-overview", "catalog"],
      detail: "sound-caster is not running on port 3600, so live Google Cast speakers and speaker groups cannot be discovered into the graph.",
      resolutionHint: "Run ./scripts/clusterctl apps deploy sound-caster to deploy and expose Cast speaker nodes.",
    });
  }

  for (const h of Object.values(store.state.nodes).filter((n) => n.type === "host" && n.attrs && n.attrs.online === false)) {
    addContradiction({
      id: `gap:host_offline:${h.id}`,
      severity: "info",
      title: `Host '${h.label}' is currently offline`,
      nodeId: h.id,
      sources: ["fleet-overview"],
      detail: `${h.label} (${h.attrs.lanIp || "no IP"}) did not respond during live fleet check.`,
      resolutionHint: "Wake device or check cluster-agent service.",
    });
  }

  // Proposal: workstation room
  if (workstationHost && !hasCuratedRoom(overrides, workstationHost.id) && getNodeRoomIds(store, workstationHost.id).length === 0) {
    addProposal({
      id: `proposal:room:${workstationHost.id}`,
      kind: "missing_location",
      priority: "medium",
      title: `Confirm room for workstation ${workstationHost.label}`,
      question: `Which room is Linux workstation '${workstationHost.label}' located in?`,
      nodeId: workstationHost.id,
      confidence: 0.8,
      evidence: ["Workstation role + office power plug context"],
      recommendedOption: 0,
      options: [
        {
          label: "Office (+ powered by workstation-power)",
          description: `Place ${workstationHost.label} in Office and link workstation-power POWERS edge`,
          patches: [{ nodeId: workstationHost.id, patch: { roomId: "office", verified: true } }],
          edges: store.getNode("device:workstation_power")
            ? [{ from: "device:workstation_power", to: workstationHost.id, type: "POWERS" }]
            : [],
        },
        {
          label: "Office only",
          description: `Place ${workstationHost.label} in Office without linking power plug`,
          patches: [{ nodeId: workstationHost.id, patch: { roomId: "office", verified: true } }],
        },
        {
          label: "Media Room",
          description: `Place ${workstationHost.label} in Media Room`,
          patches: [{ nodeId: workstationHost.id, patch: { roomId: "media_room", verified: true } }],
        },
      ],
    });
  }

  // Proposal: workstation-power POWERS targets
  const officePlug = store.getNode("device:workstation_power");
  if (officePlug) {
    const hasPowersOut = (store.state.edges || []).some(
      (e) => e.from === officePlug.id && e.type === "POWERS"
    );
    if (!hasPowersOut) {
      const macHost = findHostNode(store, siteNodes.macHost, (h) => h.attrs && h.attrs.platform === "macos");
      const candidateHosts = [workstationHost ? workstationHost.id : null, serverHostId, macHost ? macHost.id : null].filter((id) =>
        id && store.getNode(id)
      );
      if (candidateHosts.length) {
        addProposal({
          id: "proposal:powers:workstation_power",
          kind: "missing_power_dependency",
          priority: "high",
          title: "Which hosts are plugged into workstation-power?",
          question: "workstation-power is marked CRITICAL for office equipment, but has no POWERS edges to hosts yet. Which hosts does it power?",
          nodeId: officePlug.id,
          confidence: 0.78,
          evidence: ["workstation-power is in room:office with critical_plug guard"],
          recommendedOption: 0,
          options: [
            ...(workstationHost ? [{
              label: workstationHost.label,
              description: `Link workstation-power --POWERS--> ${workstationHost.label}`,
              edges: [{ from: officePlug.id, to: workstationHost.id, type: "POWERS" }],
            }] : []),
            {
              label: "All detected desktop/server hosts",
              description: "Link all detected desktop/server hosts to workstation-power",
              edges: candidateHosts.map((id) => ({ from: officePlug.id, to: id, type: "POWERS" })),
            },
          ],
        });
      }
    }
  }

  // Proposal: tablet wall-mount room
  if (tabletHost && !hasCuratedRoom(overrides, tabletHost.id) && getNodeRoomIds(store, tabletHost.id).length === 0) {
    const printSubtask = printerNode && printerNode.attrs && printerNode.attrs.subtaskName;
    const clue = printSubtask && String(printSubtask).toLowerCase().includes("mount")
      ? `Clue: 3D printer is currently printing '${printSubtask}'!`
      : `Wall-mounted tablet '${tabletHost.label}' is currently offline and has no room assigned.`;
    addProposal({
      id: `proposal:room:${tabletHost.id}`,
      kind: "missing_location",
      priority: "medium",
      title: `Where is ${tabletHost.label} wall-mounted / located?`,
      question: `Which room is '${tabletHost.label}' installed in? ${clue}`,
      nodeId: tabletHost.id,
      confidence: 0.65,
      evidence: [clue],
      recommendedOption: 0,
      options: [
        { id: "kitchen", label: "Kitchen" },
        { id: "foyer", label: "Foyer & Entry" },
        { id: "sitting_room", label: "Sitting Room" },
        { id: "office", label: "Office" },
        { id: "bedroom", label: "Master Bedroom" },
      ]
        .filter((o) => store.getNode(`room:${o.id}`))
        .map((o) => ({
          label: o.label,
          description: `Place ${tabletHost.label} in ${o.label}`,
          patches: [{ nodeId: tabletHost.id, patch: { roomId: o.id, verified: true } }],
        })),
    });
  }

  // Any unassigned Frigate cameras -> propose room assignment
  for (const camNode of Object.values(store.state.nodes).filter((n) => n && n.type === "device" && n.attrs && n.attrs.category === "camera")) {
    if (!hasCuratedRoom(overrides, camNode.id) && getNodeRoomIds(store, camNode.id).every((r) => r === "utility")) {
      addProposal({
        id: `proposal:room:${camNode.id}`,
        kind: "missing_location",
        priority: "medium",
        title: `Which room/area does Frigate camera '${camNode.label}' monitor?`,
        question: `Frigate camera '${camNode.label}' is currently unassigned ('utility'). Which room or entry does it watch?`,
        nodeId: camNode.id,
        confidence: 0.6,
        evidence: [`Frigate camera ${camNode.label} has no room assignment`],
        recommendedOption: 0,
        options: [
          { id: "foyer", label: "Foyer & Entry" },
          { id: "garage", label: "Garage" },
          { id: "sitting_room", label: "Sitting Room" },
          { id: "kitchen", label: "Kitchen" },
          { id: "shed", label: "Outdoors / Shed" },
        ]
          .filter((o) => store.getNode(`room:${o.id}`))
          .map((o) => ({
            label: o.label,
            description: `Assign ${camNode.label} camera to ${o.label}`,
            patches: [{ nodeId: camNode.id, patch: { roomId: o.id, verified: true } }],
          })),
      });
    }
  }

  // Proposal: active unlabeled plugs in utility drawing live watts + unnamed sensor
  const activeUtilityDevices = Object.values(store.state.nodes).filter(
    (n) =>
      n.type === "device" &&
      n.id !== "device:cluster_power" &&
      n.attrs &&
      n.attrs.roomId === "utility" &&
      !hasCuratedRoom(overrides, n.id) &&
      ((typeof n.attrs.power === "number" && n.attrs.power > 0) || /^0x[0-9a-f]{8,}$/i.test(n.label))
  );
  if (activeUtilityDevices.length > 0) {
    const descList = activeUtilityDevices
      .map((d) => (typeof d.attrs.power === "number" ? `${d.label} (${d.attrs.power}W)` : `${d.label} (unnamed sensor)`))
      .join(", ");
    addProposal({
      id: "proposal:identify_active_utility_plugs",
      kind: "unlabeled_devices",
      priority: "low",
      title: `Identify ${activeUtilityDevices.length} active/unnamed Zigbee device(s) in Utility`,
      question: `What are these devices plugged into or measuring, and which rooms are they in? ${descList}`,
      nodeId: activeUtilityDevices[0].id,
      confidence: 0.5,
      evidence: activeUtilityDevices.map((d) => `${d.label}: state=${d.attrs.state && d.attrs.state.state}, power=${d.attrs.power ?? "?"}W`),
      recommendedOption: 0,
      options: [
        {
          label: "Mark reviewed for now",
          description: "Acknowledge list and curate individual plugs in the Inspector later",
          patches: [],
        },
      ],
    });
  }

  // Proposal: downstairs remotes room assignment
  if (unplacedDownstairsRemotes.length > 0) {
    addProposal({
      id: "proposal:downstairs_remotes_rooms",
      kind: "missing_location",
      priority: "low",
      title: `Place ${unplacedDownstairsRemotes.length} downstairs remote(s) in specific rooms`,
      question: `Node-RED shows ${unplacedDownstairsRemotes.map((r) => r.label).join(", ")} control multiple downstairs rooms. Which room is each physical button/remote kept in?`,
      nodeId: unplacedDownstairsRemotes[0].id,
      confidence: 0.55,
      evidence: unplacedDownstairsRemotes.map((r) => `${r.label} controls [${r.rooms.join(", ")}]`),
      recommendedOption: 0,
      options: [
        {
          label: "Place all in Sitting Room",
          description: "Assign listed downstairs remotes to Sitting Room",
          patches: unplacedDownstairsRemotes.map((r) => ({ nodeId: r.id, patch: { roomId: "sitting_room" } })),
        },
        {
          label: "Place all in Dining Room",
          description: "Assign listed downstairs remotes to Dining Room",
          patches: unplacedDownstairsRemotes.map((r) => ({ nodeId: r.id, patch: { roomId: "dining_room" } })),
        },
        {
          label: "Dismiss (curate individually)",
          description: "Assign each remote individually in the Inspector",
          patches: [],
        },
      ],
    });
  }

  // =========================================================================
  // Rule 10: Application Version Control & Shared-Lib Governance
  // =========================================================================
  const gitState = context.gitState || null;
  const versionHistory = context.versionHistory || null;
  const vcApps = {};
  const vcSharedLibs = {};
  let driftCount = 0;
  let totalReleases = 0;

  for (const appNode of Object.values(store.state.nodes).filter((n) => n.type === "app")) {
    const a = appNode.attrs || {};
    const appName = appNode.label;
    const catalogVersion = a.catalogVersion || a.version || null;
    const packageVersion = a.packageVersion || null;
    const historyVersion = a.historyVersion || null;
    const fleetVersion = a.fleetVersion || null;
    const deployedVersions = a.deployedVersions || {};
    const uniqueDeployed = Array.from(new Set(Object.values(deployedVersions).filter(Boolean)));
    const dirtyCount = a.dirtyFilesCount || 0;
    const releaseCount = a.releaseCount || 0;
    totalReleases += releaseCount;

    const issues = [];
    if (catalogVersion && packageVersion && catalogVersion !== packageVersion) {
      issues.push({
        code: "catalog_pkg_mismatch",
        detail: `catalog.json=${catalogVersion} vs package.json=${packageVersion}`,
      });
    }
    if (catalogVersion && uniqueDeployed.length > 0 && uniqueDeployed.some((v) => v !== catalogVersion)) {
      issues.push({
        code: "fleet_drift",
        detail: `catalog=${catalogVersion} vs deployed=[${uniqueDeployed.join(", ")}]`,
      });
    } else if (catalogVersion && fleetVersion && fleetVersion !== catalogVersion) {
      issues.push({
        code: "fleet_drift",
        detail: `catalog=${catalogVersion} vs fleet=${fleetVersion}`,
      });
    }
    if (versionHistory && (!historyVersion || releaseCount === 0)) {
      issues.push({
        code: "missing_history",
        detail: `Missing release record in apps/version-history.json`,
      });
    }
    if (dirtyCount > 0) {
      issues.push({
        code: "unreleased_changes",
        detail: `${dirtyCount} uncommitted file(s) under apps/${appName}/`,
      });
    }
    if (a.deployed === false) {
      issues.push({
        code: "not_deployed",
        detail: `App is registered in catalog but not running on target host`,
      });
    }

    const hasDrift = issues.some((i) => ["catalog_pkg_mismatch", "fleet_drift", "not_deployed"].includes(i.code));
    if (hasDrift || dirtyCount > 0) driftCount += 1;

    const status = hasDrift ? "drift" : dirtyCount > 0 ? "unreleased" : issues.some((i) => i.code === "missing_history") ? "missing_history" : "in_sync";
    appNode.attrs = {
      ...a,
      versionStatus: status,
      versionIssues: issues,
    };

    vcApps[appName] = {
      id: appNode.id,
      displayName: a.displayName || appName,
      catalogVersion,
      packageVersion,
      historyVersion,
      fleetVersion,
      deployedVersions,
      releaseCount,
      lastRelease: a.lastRelease || null,
      sharedLibs: a.sharedLibs || [],
      dirtyFilesCount: dirtyCount,
      deployed: a.deployed !== false,
      status,
      issues,
    };

    if (issues.some((i) => i.code === "fleet_drift" || i.code === "catalog_pkg_mismatch")) {
      const msg = issues.map((i) => i.detail).join("; ");
      addContradiction({
        id: `gap:version_drift:${appNode.id}`,
        severity: "warn",
        title: `Version drift on '${appName}' (${msg})`,
        nodeId: appNode.id,
        sources: ["catalog", "fleet-overview", "package.json"],
        detail: `${appName} has mismatched versions: ${msg}.`,
        resolutionHint: `Deploy '${appName}' via ./scripts/clusterctl apps deploy ${appName} to align fleet & catalog.`,
      });
      addProposal({
        id: `proposal:version_drift:${appName}`,
        kind: "version_drift",
        priority: "medium",
        title: `Align version drift on '${appName}'`,
        question: `'${appName}' shows version drift (${msg}). Mark reviewed or deploy via ./scripts/clusterctl apps deploy ${appName}?`,
        nodeId: appNode.id,
        confidence: 0.9,
        evidence: issues.map((i) => i.detail),
        recommendedOption: 0,
        options: [
          {
            label: "Acknowledge drift (review later)",
            description: `Run './scripts/clusterctl apps deploy ${appName}' when ready to roll out`,
            patches: [],
          },
        ],
      });
    } else if (issues.some((i) => i.code === "missing_history")) {
      addContradiction({
        id: `gap:missing_history:${appNode.id}`,
        severity: "info",
        title: `'${appName}' has no release entry in apps/version-history.json`,
        nodeId: appNode.id,
        sources: ["version-history"],
        detail: `${appName} (${catalogVersion || "?"}) is in catalog.json but missing from version-history.json.`,
        resolutionHint: `Run ./scripts/clusterctl apps deploy ${appName} or backfill version-history.json.`,
      });
    }
  }

  for (const libNode of Object.values(store.state.nodes).filter((n) => n.type === "shared_lib")) {
    const la = libNode.attrs || {};
    const libName = la.libName || libNode.label;
    const dependentApps = (store.state.edges || [])
      .filter((e) => e.to === libNode.id && e.type === "USES_LIB")
      .map((e) => {
        const an = store.getNode(e.from);
        return an ? an.label : e.from.replace(/^app:/, "");
      });
    libNode.attrs = { ...la, dependentApps };
    vcSharedLibs[libName] = {
      id: libNode.id,
      path: la.path || `shared/${libName}`,
      dependentApps,
      dirtyFilesCount: la.dirtyFilesCount || 0,
      dirtyFiles: la.dirtyFiles || [],
    };
    if ((la.dirtyFilesCount || 0) > 0 && dependentApps.length > 0) {
      driftCount += 1;
      addContradiction({
        id: `gap:dirty_shared_lib:${libName}`,
        severity: "info",
        title: `Shared library 'shared/${libName}' has ${la.dirtyFilesCount} uncommitted change(s)`,
        nodeId: libNode.id,
        sources: ["git-status", "catalog"],
        detail: `Changes in shared/${libName} affect ${dependentApps.length} bundled app(s): ${dependentApps.join(", ")}.`,
        resolutionHint: `Re-deploy affected apps after finalizing shared/${libName} changes.`,
      });
    }
  }

  const versionControl = {
    generatedAt: new Date().toISOString(),
    gitHead: (gitState && gitState.head) || null,
    gitBranch: (gitState && gitState.branch) || null,
    core: (versionHistory && versionHistory.core) || {},
    sharedLibs: vcSharedLibs,
    apps: vcApps,
    driftCount,
    totalReleases,
  };

  const inferredEdgeCount = (store.state.edges || []).filter((e) => e.attrs && e.attrs.inferred).length;
  const questions = proposals.map((p) => ({
    id: `q:${p.id}`,
    proposalId: p.id,
    category: p.kind,
    priority: p.priority,
    question: p.question,
    context: p.evidence,
    options: p.options.map((o, idx) => ({ index: idx, label: o.label, description: o.description })),
  }));

  return {
    generatedAt: new Date().toISOString(),
    inferredEdgeCount,
    appliedInferences,
    contradictions,
    proposals,
    questions,
    versionControl,
  };
}

module.exports = {
  runInferenceEngine,
};

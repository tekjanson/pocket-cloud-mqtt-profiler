(function () {
  "use strict";

  const state = {
    tab: "overview",
    days: 7,
    budget: "standard",
    rhythmMode: "all", // all | weekday | weekend
    overview: null,
    topics: [],
    devicesData: null,
    syntheses: [],
    aiContextText: "",
    aiStreamActive: false,
    aiStreamText: "",
    aiStreamStatus: "",
    liveFirehose: [],
    firehosePaused: false,
    firehoseClass: "",
    firehoseRoom: "",
    firehoseSearch: "",
    firehoseIncludeRetained: false,
    firehoseIncludeBridgeLogs: false,
    firehoseMode: "live", // live | history
    historyResults: null,
    topicSearch: "",
    topicSort: "count",
    deviceSearch: "",
    roomFloorFilter: "all",
    zigbeeMonitor: null,
    zigbeeProbing: false,
    sse: null,
  };

  const $ = (sel) => document.querySelector(sel);

  function esc(s) {
    return String(s === undefined || s === null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtNum(n) {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return "-";
    return Number(n).toLocaleString();
  }

  function fmtBytes(bytes) {
    const b = Number(bytes || 0);
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
    return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function fmtTimeShort(tsOrIso) {
    if (!tsOrIso) return "-";
    const d = new Date(tsOrIso);
    if (Number.isNaN(d.getTime())) return "-";
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }

  function fmtAge(tsOrIso) {
    if (!tsOrIso) return "-";
    const ms = Date.now() - new Date(tsOrIso).getTime();
    if (ms < 0) return "just now";
    const s = Math.floor(ms / 1000);
    if (s < 60) return `${s}s ago`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 48) return `${h}h ago`;
    return `${Math.floor(h / 24)}d ago`;
  }

  function fmtHour(hr) {
    if (hr === null || hr === undefined) return "N/A";
    const h = ((Number(hr) % 24) + 24) % 24;
    const ampm = h >= 12 ? "PM" : "AM";
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:00 ${ampm}`;
  }

  function toast(msg) {
    const stack = $("#toastStack");
    if (!stack) return;
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = msg;
    stack.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3600);
  }

  async function apiJson(relPath, opts = {}) {
    const clean = relPath.replace(/^\/+/, "");
    const res = await fetch(clean, {
      headers: opts.body ? { "Content-Type": "application/json", ...(opts.headers || {}) } : opts.headers,
      ...opts,
    });
    const text = await res.text();
    let data = {};
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  const MORE_TABS = new Set(["routines", "topics", "zigbee"]);

  function renderHeaderPills() {
    const ov = state.overview;
    if (!ov) return;
    const tap = ov.tap || {};
    const db = ov.db || {};
    const meta = (ov.profile && ov.profile.meta) || {};
    const sub = $("#topSubtitle");
    if (sub) {
      sub.textContent = `Node: ${ov.nodeId} | Broker: ${tap.activeHost || "-"}:${tap.port || 1883} | Read-Only Tap`;
    }
    const mobSub = $("#mobMpSub");
    if (mobSub) {
      mobSub.textContent = `${tap.connected ? "Live" : "Offline"} • ${meta.avgMsgsPerMin ?? 0} msg/m • ${fmtNum(db.totalSeenMessages)} msgs`;
    }
    const mobDot = $("#mobMpDot");
    if (mobDot) {
      mobDot.style.color = tap.connected ? "#10b981" : "#f43f5e";
      mobDot.style.background = tap.connected ? "#10b981" : "#f43f5e";
    }
    const mr = $("#moreRoutinesMeta");
    if (mr && ov.profile && ov.profile.dailyRhythm) {
      const sc = ov.profile.dailyRhythm.inferredSchedule || {};
      mr.textContent = sc.confidence ? `${sc.confidence} conf` : "Flows";
    }
    const mt = $("#moreTopicsMeta");
    if (mt) mt.textContent = `${fmtNum(db.uniqueTopics)} topics • ${db.dbSizeMB ?? 0} MB`;
    const mz = $("#moreZigbeeMeta");
    if (mz) {
      const zm = state.zigbeeMonitor;
      mz.textContent = zm ? `${zm.status} • p50 ${zm.scorecard?.p50E2eMs ?? "-"}ms` : "24/7 SLA";
    }
    const pills = $("#statusPills");
    if (pills) {
      const zm = state.zigbeeMonitor;
      const zmCls = !zm ? "pill" : zm.status === "healthy" ? "pill-ok" : zm.status === "degraded" ? "pill-warn" : "pill-bad";
      const zmText = zm ? `Zigbee: ${zm.status} (${zm.scorecard?.p50E2eMs ?? "-"}ms)` : "Zigbee 24/7";
      pills.innerHTML = [
        `<span class="pill ${tap.connected ? "pill-ok" : "pill-bad"}"><span class="dot"></span>${tap.connected ? "MQTT Live" : "Disconnected"}</span>`,
        `<span class="pill ${zmCls}">${esc(zmText)}</span>`,
        `<span class="pill pill-info num">${meta.avgMsgsPerMin ?? 0} msg/m</span>`,
        `<span class="pill pill-violet num">${fmtNum(db.totalSeenMessages)} msgs | ${db.dbSizeMB ?? 0} MB</span>`,
        `<span class="pill">${esc(meta.confidenceLevel || "bootstrapping")} (${meta.observedHours ?? 0}h)</span>`,
      ].join("");
    }
  }

  function setTab(tab) {
    state.tab = tab;
    document.querySelectorAll(".nav-tab, .bnav-btn[data-tab]").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-tab") === tab);
    });
    document.querySelectorAll("[data-more-tab]").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-more-tab") === tab);
    });
    const moreBtn = $("#mobTabMore");
    if (moreBtn) moreBtn.classList.toggle("active", MORE_TABS.has(tab));
    const moreSheet = $("#moreSheet");
    if (moreSheet) moreSheet.classList.remove("open");
    if (tab === "ai" && !state.aiContextText) {
      loadAiContextAndSyntheses();
    } else if (tab === "topics" && !state.topics.length) {
      loadTopics();
    } else if (tab === "rooms" && !state.devicesData) {
      loadDevices();
    } else if (tab === "zigbee" && !state.zigbeeMonitor) {
      loadZigbeeMonitor();
    }
    render();
  }

  async function loadOverview() {
    try {
      const [ov, zmRes] = await Promise.all([
        apiJson(`api/overview?days=${state.days}`),
        apiJson("api/zigbee/monitor").catch(() => null),
      ]);
      state.overview = ov;
      if (zmRes && zmRes.monitor) state.zigbeeMonitor = zmRes.monitor;
      renderHeaderPills();
      render();
    } catch (err) {
      toast(`Overview load failed: ${err.message}`);
    }
  }

  async function loadZigbeeMonitor() {
    try {
      const res = await apiJson("api/zigbee/monitor");
      state.zigbeeMonitor = res.monitor || null;
      renderHeaderPills();
      render();
    } catch (err) {
      toast(`Zigbee monitor error: ${err.message}`);
    }
  }

  async function runZigbeeProbe() {
    if (state.zigbeeProbing) return;
    state.zigbeeProbing = true;
    render();
    try {
      const res = await apiJson("api/zigbee/monitor/probe", { method: "POST", body: "{}" });
      state.zigbeeMonitor = res.monitor || state.zigbeeMonitor;
      renderHeaderPills();
      toast("Zigbee infrastructure probe updated");
    } catch (err) {
      toast(`Probe failed: ${err.message}`);
    } finally {
      state.zigbeeProbing = false;
      render();
    }
  }

  async function loadAiContextAndSyntheses() {
    try {
      const [ctxRes, synRes] = await Promise.all([
        apiJson(`api/profile/ai-context?days=${state.days}&budget=${state.budget}&format=json`),
        apiJson("api/ai/syntheses?limit=15").catch(() => ({ items: [] })),
      ]);
      state.aiContextText = ctxRes.markdown || "";
      state.syntheses = synRes.items || [];
      render();
    } catch (err) {
      toast(`AI profile error: ${err.message}`);
    }
  }

  async function loadTopics() {
    try {
      const res = await apiJson(
        `api/topics?sort=${encodeURIComponent(state.topicSort)}&q=${encodeURIComponent(state.topicSearch)}&limit=400`
      );
      state.topics = res.items || [];
      render();
    } catch (err) {
      toast(`Topics error: ${err.message}`);
    }
  }

  async function loadDevices() {
    try {
      state.devicesData = await apiJson(`api/devices?days=${state.days}`);
      render();
    } catch (err) {
      toast(`Devices error: ${err.message}`);
    }
  }

  async function searchHistoryMessages() {
    try {
      const params = new URLSearchParams({
        q: state.firehoseSearch,
        class: state.firehoseClass,
        room: state.firehoseRoom,
        includeRetained: state.firehoseIncludeRetained ? "1" : "0",
        includeBridgeLogs: state.firehoseIncludeBridgeLogs ? "1" : "0",
        limit: "150",
      });
      state.historyResults = await apiJson(`api/messages?${params.toString()}`);
      render();
    } catch (err) {
      toast(`History search failed: ${err.message}`);
    }
  }

  function renderHourlyChart(hourlyArr, isWeekendView = false) {
    if (!hourlyArr || !hourlyArr.length) return `<div class="small muted">No hourly data yet</div>`;
    const maxVal = Math.max(
      1,
      ...hourlyArr.map((h) => h.humanEvents * 2 + h.stateChanges + h.commands || Math.ceil(h.totalMsgs / 10))
    );
    return `
      <div class="hour-chart">
        ${hourlyArr
          .map((h) => {
            const score = h.humanEvents * 2 + h.stateChanges + h.commands || Math.ceil(h.totalMsgs / 10);
            const pct = Math.max(3, Math.round((score / maxVal) * 100));
            const title = `${String(h.hour).padStart(2, "0")}:00 — ${h.humanEvents} human, ${h.stateChanges} state, ${h.commands} cmd, ${h.totalMsgs} raw`;
            return `
              <div class="hour-col" title="${esc(title)}">
                <div class="hour-bar-wrap">
                  <div class="hour-bar ${isWeekendView ? "weekend" : ""}" style="height:${pct}%"></div>
                </div>
                <div class="hour-lbl">${h.hour % 3 === 0 ? h.hour : ""}</div>
              </div>
            `;
          })
          .join("")}
      </div>
    `;
  }

  function renderOverviewTab() {
    const ov = state.overview;
    if (!ov) return `<div class="card">Loading overview...</div>`;
    const p = ov.profile;
    const m = p.meta;
    const rn = p.rightNow;
    const actors = p.actorBreakdown;
    const rhythm = p.dailyRhythm;

    const hoursData =
      state.rhythmMode === "weekday"
        ? rhythm.hourlyWeekday
        : state.rhythmMode === "weekend"
          ? rhythm.hourlyWeekend
          : rhythm.hourlyAll;

    const statusBadgeClass =
      rn.status === "busy" ? "pill-warn" : rn.status === "unusual_activity" ? "pill-bad" : rn.status === "typical" ? "pill-ok" : "pill-info";

    const lightsHtml =
      rn.activeLightsOn && rn.activeLightsOn.length
        ? rn.activeLightsOn
            .slice(0, 12)
            .map((l) => `<span class="pill pill-warn">${esc(l.deviceName)} (${esc(l.roomName)})</span>`)
            .join(" ")
        : `<span class="small muted">No lights reported ON</span>`;

    const appsHtml =
      rn.activeAppliances && rn.activeAppliances.length
        ? rn.activeAppliances.map((a) => `<span class="pill pill-violet">${esc(a.label)}: ${a.powerW}W</span>`).join(" ")
        : `<span class="small muted">No active high-draw appliances</span>`;

    return `
      <div class="grid-4">
        <div class="kpi-card">
          <div class="kpi-label">Captured MQTT Traffic</div>
          <div class="kpi-val">${fmtNum(m.totalMessages)}</div>
          <div class="kpi-sub">${fmtNum(m.liveMessages)} live (${state.days}d) &bull; ${m.avgMsgsPerMin} msg/min</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Human &amp; Behavioral Signals</div>
          <div class="kpi-val" style="color:#6ee7b7">${fmtNum(m.humanEventsTotal + m.stateChangesTotal)}</div>
          <div class="kpi-sub">${fmtNum(m.humanEventsTotal)} human &bull; ${fmtNum(m.stateChangesTotal)} state &bull; ${fmtNum(m.commandsTotal)} cmd</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Human vs Automation</div>
          <div class="kpi-val" style="color:#c4b5fd">${actors.humanInitiatedPct}%</div>
          <div class="kpi-sub">human-initiated &bull; ${actors.automationPct}% explicit automation</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Unique Topics &amp; Storage</div>
          <div class="kpi-val" style="color:#7dd3fc">${fmtNum(m.uniqueTopics)}</div>
          <div class="kpi-sub">${m.catalogDevices} Zigbee devices &bull; ${m.dbSizeMB} MB WAL DB</div>
        </div>
      </div>

      <div class="card" style="margin-top:14px">
        <div class="between" style="margin-bottom:8px">
          <div>
            <h2 style="margin:0">Right Now in the House</h2>
            <div class="xs">${esc(rn.weekday)} ${esc(rn.localDay)} ${String(rn.localHour).padStart(2, "0")}:00 (${esc(rn.timeBucket)})</div>
          </div>
          <div class="row">
            <span class="pill ${statusBadgeClass}">Status: ${esc(rn.status)}</span>
            <span class="pill">${rn.humanEventsLast30Min} human events / 30m (avg ${rn.historicalExpectedForHour}/hr)</span>
          </div>
        </div>
        <div class="grid-2" style="margin-top:10px">
          <div>
            <div class="xs" style="margin-bottom:5px">LIGHTS CURRENTLY ON (${rn.activeLightsOn.length})</div>
            <div class="row">${lightsHtml}</div>
          </div>
          <div>
            <div class="xs" style="margin-bottom:5px">APPLIANCES &amp; LOCKS</div>
            <div class="row">
              ${appsHtml}
              ${rn.unlockedDoors.map((d) => `<span class="pill pill-bad">Unlocked: ${esc(d.deviceName)}</span>`).join("")}
            </div>
          </div>
        </div>
      </div>

      <div class="grid-2" style="margin-top:14px">
        <div class="card">
          <div class="between">
            <h3>24-Hour Household Rhythm</h3>
            <div class="row h-scroll-row">
              <button class="btn btn-sm ${state.rhythmMode === "all" ? "btn-primary" : ""}" data-rhythm="all">All</button>
              <button class="btn btn-sm ${state.rhythmMode === "weekday" ? "btn-primary" : ""}" data-rhythm="weekday">Weekday</button>
              <button class="btn btn-sm ${state.rhythmMode === "weekend" ? "btn-primary" : ""}" data-rhythm="weekend">Weekend</button>
            </div>
          </div>
          ${renderHourlyChart(hoursData, state.rhythmMode === "weekend")}
          <div class="between xs" style="margin-top:8px">
            <span>Wake: Wkday ${fmtHour(rhythm.inferredSchedule.weekdayWakeHour)} / Wkend ${fmtHour(rhythm.inferredSchedule.weekendWakeHour)}</span>
            <span>Peak Eve: ${fmtHour(rhythm.inferredSchedule.peakEveningHour)}</span>
            <span>Sleep: ${fmtHour(rhythm.inferredSchedule.weekdaySleepHour)}</span>
          </div>
        </div>

        <div class="card">
          <div class="between">
            <h3>Top Active Rooms (${state.days}d)</h3>
            <button class="btn btn-sm" data-goto-tab="rooms">All Rooms &rarr;</button>
          </div>
          <div class="feed-list">
            ${
              p.rooms.length
                ? p.rooms
                    .slice(0, 6)
                    .map(
                      (r) => `
                <div class="feed-item">
                  <div>
                    <strong>${esc(r.roomName)}</strong> <span class="xs">(${esc(r.floorName)})</span>
                    <div class="xs">Peak: ${r.peakHours.map(fmtHour).join(", ") || "-"} &bull; ${r.topDevices.map((d) => esc(d.deviceName)).slice(0, 2).join(", ") || "-"}</div>
                  </div>
                  <div style="text-align:right">
                    <span class="pill pill-ok num">${r.humanEvents} human</span>
                    <div class="xs num">${r.stateChanges} state &bull; ${r.totalMsgs} msgs</div>
                  </div>
                </div>`
                    )
                    .join("")
                : `<div class="small muted">Waiting for live device state changes...</div>`
            }
          </div>
        </div>
      </div>

      <div class="card" style="margin-top:14px">
        <div class="between">
          <h3>Recent Human &amp; Behavioral Timeline</h3>
          <button class="btn btn-sm" data-goto-tab="firehose">Open Live Firehose &rarr;</button>
        </div>
        <div class="feed-list">
          ${
            p.recentHumanTimeline.length
              ? p.recentHumanTimeline
                  .slice(0, 12)
                  .map(
                    (ev) => `
              <div class="feed-item">
                <div>
                  <div><strong>${esc(ev.summary)}</strong></div>
                  <div class="xs">${esc(ev.roomName)} &bull; <span class="mono">${esc(ev.eventType)}</span> &bull; actor: <span class="mono">${esc(ev.actorGuess)}</span>${ev.triggerDevice ? ` &bull; via ${esc(ev.triggerDevice)}` : ""}</div>
                </div>
                <div class="xs mono" style="white-space:nowrap">${fmtTimeShort(ev.at)}<br>${fmtAge(ev.at)}</div>
              </div>`
                  )
                  .join("")
              : `<div class="small muted">No semantic behavioral events captured in this window yet. Toggle a light, press a button, or wait for human activity.</div>`
          }
        </div>
      </div>
    `;
  }

  function renderAiProfileTab() {
    const ov = state.overview;
    const latestSyn = ov && ov.profile && ov.profile.latestAiSynthesis;
    return `
      <div class="card">
        <div class="between">
          <div>
            <h2>AI Usage Context Dossier</h2>
            <div class="small">Structured prompt-ready Markdown explaining how humans interact with the house &amp; cluster.</div>
          </div>
          <div class="row h-scroll-row">
            <button class="btn btn-sm ${state.budget === "compact" ? "btn-primary" : ""}" data-budget="compact">Compact</button>
            <button class="btn btn-sm ${state.budget === "standard" ? "btn-primary" : ""}" data-budget="standard">Standard</button>
            <button class="btn btn-sm ${state.budget === "deep" ? "btn-primary" : ""}" data-budget="deep">Deep</button>
            <button class="btn btn-sm btn-sky" id="btnCopyAiMd">Copy Markdown</button>
            <a class="btn btn-sm" href="api/profile/ai-context?days=${state.days}&budget=${state.budget}&format=markdown" download="mqtt-usage-profile-${state.days}d-${state.budget}.md">Download .md</a>
            <a class="btn btn-sm" href="api/profile?days=${state.days}" download="mqtt-usage-profile-${state.days}d.json">Download .json</a>
            <button class="btn btn-sm btn-teal" id="btnSynthesizeAgy" ${state.aiStreamActive ? "disabled" : ""}>&#x2728; Synthesize with AGY</button>
          </div>
        </div>
        ${
          state.aiStreamActive || state.aiStreamText
            ? `<div class="card" style="margin-top:12px;border-color:rgba(16,185,129,0.4)">
                <div class="between" style="margin-bottom:6px">
                  <strong>AGY Deep Synthesis Stream</strong>
                  <span class="pill pill-info">${esc(state.aiStreamStatus || "running")}</span>
                </div>
                <pre class="md-box" style="max-height:320px">${esc(state.aiStreamText || "Waiting for AGY output...")}</pre>
              </div>`
            : ""
        }
        ${
          latestSyn
            ? `<div class="card" style="margin-top:12px;border-color:rgba(139,92,246,0.4)">
                <div class="between" style="margin-bottom:6px">
                  <strong>Latest Saved AGY Behavioral Synthesis</strong>
                  <span class="xs">${esc(latestSyn.createdAt)} (${latestSyn.windowDays}d${latestSyn.model ? `, ${esc(latestSyn.model)}` : ""})</span>
                </div>
                <pre class="md-box" style="max-height:340px">${esc(latestSyn.summaryMd)}</pre>
              </div>`
            : ""
        }
        <div style="margin-top:12px">
          <div class="xs" style="margin-bottom:6px">GENERATED AI CONTEXT (GET api/profile/ai-context?days=${state.days}&amp;budget=${state.budget}&amp;format=markdown)</div>
          <pre class="md-box">${esc(state.aiContextText || "Loading AI context...")}</pre>
        </div>
      </div>
    `;
  }

  function renderRoutinesTab() {
    const ov = state.overview;
    if (!ov) return `<div class="card">Loading routines...</div>`;
    const p = ov.profile;
    const sched = p.dailyRhythm.inferredSchedule;
    const r = p.routines;
    const apps = p.devices.applianceSessions || [];
    const opps = p.automationOpportunities || [];

    return `
      <div class="grid-4">
        <div class="kpi-card">
          <div class="kpi-label">Weekday Wake / Sleep</div>
          <div class="kpi-val" style="font-size:1.15rem">${fmtHour(sched.weekdayWakeHour)} &rarr; ${fmtHour(sched.weekdaySleepHour)}</div>
          <div class="kpi-sub">Based on human &amp; light activity</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Weekend Wake / Sleep</div>
          <div class="kpi-val" style="font-size:1.15rem">${fmtHour(sched.weekendWakeHour)} &rarr; ${fmtHour(sched.weekendSleepHour)}</div>
          <div class="kpi-sub">Sat / Sun pattern</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Morning / Evening Peaks</div>
          <div class="kpi-val" style="font-size:1.15rem">${fmtHour(sched.peakMorningHour)} / ${fmtHour(sched.peakEveningHour)}</div>
          <div class="kpi-sub">Overall peak: ${fmtHour(sched.overallPeakHour)}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Model Confidence</div>
          <div class="kpi-val" style="font-size:1.15rem">${esc(sched.confidence)}</div>
          <div class="kpi-sub">${p.meta.observedHours}h across ${p.meta.observedDays}d</div>
        </div>
      </div>

      <div class="grid-2" style="margin-top:14px">
        <div class="card">
          <h3>Weekday Activity (24h)</h3>
          ${renderHourlyChart(p.dailyRhythm.hourlyWeekday, false)}
        </div>
        <div class="card">
          <h3>Weekend Activity (24h)</h3>
          ${renderHourlyChart(p.dailyRhythm.hourlyWeekend, true)}
        </div>
      </div>

      <div class="grid-2" style="margin-top:14px">
        <div class="card">
          <h3>Room-to-Room Flows</h3>
          <div class="feed-list">
            ${
              r.roomTransitions.length
                ? r.roomTransitions
                    .map(
                      (t) => `
                  <div class="feed-item">
                    <div><strong>${esc(t.fromRoomName)} &rarr; ${esc(t.toRoomName)}</strong>
                      <div class="xs">avg gap ${t.avgGapSec}s &bull; dominant window: ${esc(t.dominantTimeBucket)}</div>
                    </div>
                    <span class="pill pill-violet num">${t.count}x</span>
                  </div>`
                    )
                    .join("")
                : `<div class="small muted">No cross-room transitions detected yet.</div>`
            }
          </div>
        </div>

        <div class="card">
          <h3>Causal Trigger &rarr; Target Chains</h3>
          <div class="feed-list">
            ${
              r.causalChains.length
                ? r.causalChains
                    .map(
                      (c) => `
                  <div class="feed-item">
                    <div><strong>${esc(c.triggerDevice)} &rarr; ${esc(c.targetDevice)}</strong>
                      <div class="xs">${esc(c.eventType)} &bull; ${esc(c.actorGuess)}</div>
                    </div>
                    <span class="pill pill-ok num">${c.count}x</span>
                  </div>`
                    )
                    .join("")
                : `<div class="small muted">No button/motion/command causal links captured yet.</div>`
            }
          </div>
        </div>
      </div>

      <div class="grid-2" style="margin-top:14px">
        <div class="card">
          <h3>Appliance Usage Sessions</h3>
          <div class="feed-list">
            ${
              apps.length
                ? apps
                    .map(
                      (a) => `
                  <div class="feed-item">
                    <div><strong>${esc(a.label)}</strong> <span class="xs">(${esc(a.roomName)})</span>
                      <div class="xs">${a.sessionCount} sessions &bull; avg ${a.avgDurationMin}m &bull; peak ${a.peakW}W &bull; hours: ${a.typicalHours.map(fmtHour).join(", ") || "-"}</div>
                    </div>
                    <span class="pill pill-info num">${a.totalActiveMin}m total</span>
                  </div>`
                    )
                    .join("")
                : `<div class="small muted">No completed appliance power sessions yet (coffee maker, TV, garage door, EV charger, workstation).</div>`
            }
          </div>
        </div>

        <div class="card">
          <h3>Automation Opportunities &amp; Diagnostics</h3>
          <div class="feed-list">
            ${
              opps.length
                ? opps
                    .map(
                      (o) => `
                  <div class="feed-item">
                    <div>
                      <span class="pill ${o.priority === "high" ? "pill-bad" : o.priority === "medium" ? "pill-warn" : "pill-info"}">${esc(o.priority)}</span>
                      <strong style="margin-left:6px">${esc(o.title)}</strong>
                      <div class="small" style="margin-top:4px">${esc(o.detail)}</div>
                    </div>
                  </div>`
                    )
                    .join("")
                : `<div class="small muted">No automation opportunities flagged yet.</div>`
            }
          </div>
        </div>
      </div>
    `;
  }

  function renderRoomsTab() {
    const ov = state.overview;
    if (!ov) return `<div class="card">Loading rooms &amp; devices...</div>`;
    const p = ov.profile;
    const rooms = p.rooms.filter((r) => state.roomFloorFilter === "all" || r.floorId === state.roomFloorFilter);
    const devs = (p.devices.topInteractive || []).filter((d) => {
      if (!state.deviceSearch) return true;
      const q = state.deviceSearch.toLowerCase();
      return `${d.deviceName} ${d.roomName} ${d.category}`.toLowerCase().includes(q);
    });
    const remotes = p.devices.remoteButtons || [];
    const lowBatt = p.devices.lowBatteryDevices || [];

    return `
      <div class="card">
        <div class="between" style="margin-bottom:10px">
          <h3>Rooms by Human Activity</h3>
          <div class="row h-scroll-row">
            ${["all", "upstairs", "downstairs", "basement", "outdoors"]
              .map(
                (fl) =>
                  `<button class="btn btn-sm ${state.roomFloorFilter === fl ? "btn-primary" : ""}" data-floor-filter="${fl}">${fl}</button>`
              )
              .join("")}
          </div>
        </div>
        <div class="grid-3">
          ${
            rooms.length
              ? rooms
                  .map(
                    (r) => `
                <div class="kpi-card">
                  <div class="between">
                    <strong>${esc(r.roomName)}</strong>
                    <span class="xs">${esc(r.floorName)}</span>
                  </div>
                  <div class="kpi-val num" style="font-size:1.25rem">${r.humanEvents} <span class="xs">human</span> / ${r.stateChanges} <span class="xs">state</span></div>
                  <div class="xs">Peak: ${r.peakHours.map(fmtHour).join(", ") || "-"} &bull; ${r.onTransitions} ON / ${r.offTransitions} OFF</div>
                  <div class="xs" style="margin-top:4px">${r.avgTempC !== null ? `${r.avgTempC}°C` : ""}${r.avgPowerW !== null ? ` &bull; avg ${r.avgPowerW}W` : ""}</div>
                </div>`
                  )
                  .join("")
              : `<div class="small muted">No room activity in this filter.</div>`
          }
        </div>
      </div>

      <div class="card" style="margin-top:14px">
        <div class="between" style="margin-bottom:10px">
          <h3>Interactive Device Attribution</h3>
          <input type="text" id="deviceSearchInput" class="filter-search" value="${esc(state.deviceSearch)}" placeholder="Filter devices, rooms, categories..." />
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Device</th>
                <th>Room</th>
                <th>Category</th>
                <th>Human / State / Cmd</th>
                <th>ON / OFF</th>
                <th style="min-width:150px">Human vs Automation</th>
              </tr>
            </thead>
            <tbody>
              ${
                devs.length
                  ? devs
                      .map((d) => {
                        const humPct = d.humanInitiatedPct || 0;
                        return `
                    <tr>
                      <td data-label="Device"><strong>${esc(d.deviceName)}</strong></td>
                      <td data-label="Room">${esc(d.roomName)}</td>
                      <td data-label="Category"><span class="pill">${esc(d.category)}</span></td>
                      <td data-label="Human / State / Cmd" class="num">${d.humanEvents} / ${d.stateChanges} / ${d.commands}</td>
                      <td data-label="ON / OFF" class="num">${d.onCount} / ${d.offCount}</td>
                      <td data-label="Attribution">
                        <div class="attr-bar">
                          <div class="attr-human" style="width:${humPct}%"></div>
                          <div class="attr-auto" style="width:${Math.max(0, 100 - humPct)}%"></div>
                        </div>
                        <div class="xs num">${humPct}% human</div>
                      </td>
                    </tr>`;
                      })
                      .join("")
                  : `<tr><td colspan="6" class="small muted">No interactive devices matched.</td></tr>`
              }
            </tbody>
          </table>
        </div>
      </div>

      <div class="grid-2" style="margin-top:14px">
        <div class="card">
          <h3>Physical Remote &amp; Button Actions</h3>
          <div class="feed-list">
            ${
              remotes.length
                ? remotes
                    .map(
                      (rm) => `
                  <div class="feed-item">
                    <div>
                      <strong>${esc(rm.deviceName)}</strong> <span class="xs">(${esc(rm.roomName)})</span>
                      <div class="row" style="margin-top:4px">
                        ${Object.entries(rm.actions || {})
                          .map(([a, cnt]) => `<span class="pill pill-violet">${esc(a)}: ${cnt}</span>`)
                          .join("")}
                      </div>
                    </div>
                    <span class="pill pill-ok num">${rm.totalPresses}</span>
                  </div>`
                    )
                    .join("")
                : `<div class="small muted">No button press actions captured yet.</div>`
            }
          </div>
        </div>

        <div class="card">
          <h3>Low Battery &amp; Health Alerts</h3>
          <div class="feed-list">
            ${
              lowBatt.length
                ? lowBatt
                    .map(
                      (b) => `
                  <div class="feed-item">
                    <div><strong>${esc(b.deviceName)}</strong> <span class="xs">(${esc(b.roomName)})</span></div>
                    <span class="pill pill-bad num">${b.batteryPct}%</span>
                  </div>`
                    )
                    .join("")
                : `<div class="small muted">No low-battery devices (&le;15%) detected.</div>`
            }
          </div>
        </div>
      </div>
    `;
  }

  function renderFirehoseTab() {
    const rooms = (state.overview && state.overview.roomsCatalog) || [];
    const filterItems = (arr) =>
      arr.filter((m) => {
        if (!state.firehoseIncludeRetained && m.retain) return false;
        if (!state.firehoseIncludeBridgeLogs && m.trafficClass === "bridge_log") return false;
        if (state.firehoseClass && m.trafficClass !== state.firehoseClass) return false;
        if (state.firehoseRoom && m.roomId !== state.firehoseRoom) return false;
        if (state.firehoseSearch) {
          const q = state.firehoseSearch.toLowerCase();
          if (!`${m.topic} ${m.deviceName} ${m.payload}`.toLowerCase().includes(q)) return false;
        }
        return true;
      });

    const list =
      state.firehoseMode === "history"
        ? (state.historyResults && state.historyResults.items) || []
        : filterItems(state.liveFirehose);

    return `
      <div class="card">
        <div class="between" style="margin-bottom:10px">
          <div class="row h-scroll-row">
            <h2 style="margin:0">MQTT Firehose</h2>
            <button class="btn btn-sm ${state.firehoseMode === "live" ? "btn-primary" : ""}" data-fh-mode="live">Live Stream (${state.liveFirehose.length})</button>
            <button class="btn btn-sm ${state.firehoseMode === "history" ? "btn-primary" : ""}" data-fh-mode="history">SQLite History</button>
          </div>
          <div class="row">
            ${
              state.firehoseMode === "live"
                ? `<button class="btn btn-sm ${state.firehosePaused ? "btn-teal" : ""}" id="btnPauseFirehose">${state.firehosePaused ? "Resume" : "Pause"}</button>`
                : `<button class="btn btn-sm btn-sky" id="btnRunHistorySearch">Query SQLite</button>`
            }
          </div>
        </div>

        <div class="row" style="margin-bottom:10px">
          <input type="text" id="fhSearchInput" value="${esc(state.firehoseSearch)}" placeholder="Search topic, device, payload..." style="flex:1;min-width:180px" />
          <select id="fhClassSelect">
            <option value="">All classes</option>
            ${["human_action", "state_change", "command", "telemetry", "frigate_event", "system_meta", "discovery", "bridge_log", "other"]
              .map((c) => `<option value="${c}" ${state.firehoseClass === c ? "selected" : ""}>${c}</option>`)
              .join("")}
          </select>
          <select id="fhRoomSelect">
            <option value="">All rooms</option>
            ${rooms.map((r) => `<option value="${esc(r.id)}" ${state.firehoseRoom === r.id ? "selected" : ""}>${esc(r.name)}</option>`).join("")}
          </select>
          <label class="small row" style="gap:4px">
            <input type="checkbox" id="fhRetainedChk" ${state.firehoseIncludeRetained ? "checked" : ""} /> Retained
          </label>
          <label class="small row" style="gap:4px">
            <input type="checkbox" id="fhBridgeLogChk" ${state.firehoseIncludeBridgeLogs ? "checked" : ""} /> Bridge Logs
          </label>
        </div>

        <div class="firehose-list">
          ${
            list.length
              ? list
                  .slice(0, 150)
                  .map((m, idx) => {
                    const cls = m.trafficClass || m.traffic_class || "other";
                    const pillCls =
                      cls === "human_action"
                        ? "pill-ok"
                        : cls === "state_change"
                          ? "pill-violet"
                          : cls === "command"
                            ? "pill-warn"
                            : "pill-info";
                    return `
                  <div class="fh-row" data-fh-idx="${idx}">
                    <span class="xs mono fh-time">${fmtTimeShort(m.at || m.ts)}</span>
                    <span class="pill ${pillCls}">${esc(cls)}</span>
                    <span class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(m.topic)}</span>
                    <span class="fh-payload mono">${esc(String(m.payload || "").slice(0, 140))}</span>
                  </div>`;
                  })
                  .join("")
              : `<div class="small muted">No matching messages yet.</div>`
          }
        </div>
      </div>
    `;
  }

  function renderTopicsTab() {
    const ov = state.overview || {};
    const db = ov.db || {};
    const tap = ov.tap || {};
    const cs = ov.cluster || {};
    return `
      <div class="grid-2">
        <div class="card">
          <h3>Broker &amp; Storage Health</h3>
          <div class="small">
            <div><strong>Active Broker:</strong> <span class="mono">${esc(tap.activeHost)}:${tap.port}</span> (${tap.connected ? "Connected" : "Disconnected"})</div>
            <div><strong>SQLite DB:</strong> <span class="mono">${esc(db.dbPath)}</span> (${db.dbSizeMB} MB)</div>
            <div><strong>Rows:</strong> ${fmtNum(db.rawMessageCount)} raw &bull; ${fmtNum(db.semanticEventCount)} semantic &bull; ${fmtNum(db.uniqueTopics)} topics</div>
            <div><strong>Span:</strong> ${esc(db.oldestAt || "-")} &rarr; ${esc(db.newestAt || "-")}</div>
            <div><strong>Last Peer Sync:</strong> ${esc(cs.lastSyncAt || "never")}</div>
          </div>
          <div class="row" style="margin-top:12px">
            <button class="btn btn-sm btn-sky" id="btnSyncPeers">Pull Peer Backfill</button>
            <button class="btn btn-sm" id="btnPruneNow">Prune Retention &amp; Checkpoint</button>
          </div>
        </div>

        <div class="card">
          <h3>Traffic Breakdown by Class</h3>
          <div class="feed-list">
            ${
              ov.profile && ov.profile.trafficBreakdown
                ? ov.profile.trafficBreakdown.byClass
                    .map(
                      (c) => `
                  <div class="feed-item">
                    <div><strong>${esc(c.trafficClass)}</strong></div>
                    <div class="num small">${fmtNum(c.count)} msgs (${c.pct}%) &bull; ${fmtBytes(c.bytes)}</div>
                  </div>`
                    )
                    .join("")
                : `<div class="small muted">Loading...</div>`
            }
          </div>
        </div>
      </div>

      <div class="card" style="margin-top:14px">
        <div class="between" style="margin-bottom:10px">
          <h3>MQTT Topic Registry (${state.topics.length})</h3>
          <div class="row">
            <input type="text" id="topicSearchInput" value="${esc(state.topicSearch)}" placeholder="Search topics..." />
            <select id="topicSortSelect">
              <option value="count" ${state.topicSort === "count" ? "selected" : ""}>Sort: Count</option>
              <option value="bytes" ${state.topicSort === "bytes" ? "selected" : ""}>Sort: Bytes</option>
              <option value="recent" ${state.topicSort === "recent" ? "selected" : ""}>Sort: Recent</option>
              <option value="interval" ${state.topicSort === "interval" ? "selected" : ""}>Sort: Fastest Interval</option>
              <option value="topic" ${state.topicSort === "topic" ? "selected" : ""}>Sort: Topic A-Z</option>
            </select>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Topic</th>
                <th>Class</th>
                <th>Room</th>
                <th>Msgs (Ret)</th>
                <th>Bytes</th>
                <th>Avg Interval</th>
              </tr>
            </thead>
            <tbody>
              ${
                state.topics.length
                  ? state.topics
                      .slice(0, 200)
                      .map(
                        (t) => `
                    <tr class="clickable" data-topic-name="${esc(t.topic)}">
                      <td data-label="Topic" class="mono">${esc(t.topic)}</td>
                      <td data-label="Class"><span class="pill">${esc(t.traffic_class)}</span></td>
                      <td data-label="Room">${esc(t.room_id)}</td>
                      <td data-label="Msgs (Ret)" class="num">${fmtNum(t.total_count)} (${t.retained_count})</td>
                      <td data-label="Bytes" class="num">${fmtBytes(t.total_bytes)}</td>
                      <td data-label="Avg Interval" class="num">${t.interval_ema_sec ? `${t.interval_ema_sec.toFixed(1)}s` : "-"}</td>
                    </tr>`
                      )
                      .join("")
                  : `<tr><td colspan="6" class="small muted">No topics recorded yet.</td></tr>`
              }
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderZigbeeTab() {
    const zm = state.zigbeeMonitor;
    if (!zm) return `<div class="card">Loading rolling 24/7 Zigbee health monitor...</div>`;
    const sc = zm.scorecard || {};
    const diag = zm.diagnosis || {};
    const inf = zm.infra || {};
    const http = inf.http || {};
    const buckets = zm.buckets || [];
    const cmds = zm.recentCommands || [];
    const errs = zm.recentErrors || [];
    const worst = zm.worstDevices || [];
    const lowLqi = zm.lowLqiDevices || [];
    const topTopics = zm.topTopics || [];

    const diagCls = zm.status === "healthy" ? "zb-diag-ok" : zm.status === "degraded" ? "zb-diag-warn" : "zb-diag-bad";
    const statusPill = zm.status === "healthy" ? "pill-ok" : zm.status === "degraded" ? "pill-warn" : "pill-bad";
    const httpPill = (label, code) => {
      const cls = code === 200 ? "pill-ok" : code === null || code === undefined ? "" : "pill-bad";
      return `<span class="pill ${cls}">${esc(label)}: ${code ?? "-"}</span>`;
    };

    return `
      <div class="zb-diag ${diagCls}">
        <div class="between">
          <div>
            <div class="row">
              <span class="pill ${statusPill}">${esc(String(zm.status || "unknown").toUpperCase())}</span>
              <span class="pill pill-info">Bottleneck: ${esc(diag.bottleneck || "none")}</span>
              <span class="pill num">${buckets.length}/${zm.targetBuckets || 96} buckets (24h rolling)</span>
            </div>
            <h2 class="zb-section-gap">${esc(diag.summary || "Monitoring Zigbee & MQTT traffic")}</h2>
          </div>
          <button class="btn btn-sm btn-primary" id="btnZigbeeProbe" type="button" ${state.zigbeeProbing ? "disabled" : ""}>
            ${state.zigbeeProbing ? "Probing..." : "Refresh Probe"}
          </button>
        </div>
        ${
          diag.findings && diag.findings.length
            ? `<ul class="zb-findings">${diag.findings.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>`
            : ""
        }
      </div>

      <div class="grid-4">
        <div class="kpi-card">
          <div class="kpi-label">24h Bucket SLA</div>
          <div class="kpi-val zb-val-ok">${sc.healthyBucketRatePct ?? 100}%</div>
          <div class="kpi-sub">${sc.healthyBuckets ?? 0}/${sc.totalBuckets ?? 0} 15m windows clean</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Command Success SLA</div>
          <div class="kpi-val ${sc.cmdFail > 0 ? "zb-val-warn" : "zb-val-ok"}">${sc.cmdSuccessRatePct ?? 100}%</div>
          <div class="kpi-sub">${sc.cmdOk ?? 0}/${sc.cmdTotal ?? 0} confirmed &bull; ${sc.slowCmdCount ?? 0} slow (&ge;1.5s)</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Node-RED vs Zigbee RF</div>
          <div class="kpi-val zb-val-info">${sc.p50RfMs ?? "-"} ms</div>
          <div class="kpi-sub">Node-RED p50: ${sc.p50NodeRedMs ?? "-"}ms &bull; RF p95: ${sc.p95RfMs ?? "-"}ms &bull; Max: ${sc.maxE2eMs ?? "-"}ms</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">24h Errors &amp; Rejoins</div>
          <div class="kpi-val ${sc.z2mErrors24h > 0 ? "zb-val-bad" : "zb-val-ok"}">${sc.z2mErrors24h ?? 0} err / ${sc.rejoins24h ?? 0} rejoin</div>
          <div class="kpi-sub">${sc.z2mWarnings24h ?? 0} warn &bull; ${fmtNum(sc.buttonPresses24h ?? 0)} button presses</div>
        </div>
      </div>

      <div class="card zb-section-gap">
        <div class="between">
          <h3>Infrastructure Status</h3>
          <div class="row">
            <span class="pill ${inf.mqttConnected ? "pill-ok" : "pill-bad"}">MQTT: ${inf.mqttConnected ? "Connected" : "Offline"} (${esc(inf.mqttHost || "-")}:${inf.mqttPort || 1883})</span>
            <span class="pill ${inf.bridgeState === "online" ? "pill-ok" : "pill-bad"}">Z2M Bridge: ${esc(inf.bridgeState || "unknown")}</span>
            ${httpPill("Z2M", http.z2m)}
            ${httpPill("Node-RED", http.nodered)}
            ${httpPill("HA", http.ha)}
          </div>
        </div>
      </div>

      <div class="card zb-section-gap">
        <div class="between">
          <h3>Rolling 24-Hour 15-Minute Timeline</h3>
          <span class="xs">Updated ${esc(fmtAge(zm.updatedAt))} &bull; Oldest left &rarr; Newest right</span>
        </div>
        ${
          buckets.length
            ? `<div class="zb-heatmap">${buckets
                .map((b) => {
                  const cls = b.status === "bad" ? "zb-bucket-bad" : b.status === "warn" ? "zb-bucket-warn" : "zb-bucket-ok";
                  const tip = `${fmtTimeShort(b.startMs)} | status=${b.status} | cmds=${b.cmdOk}/${b.cmdTotal} (p50=${b.p50E2eMs ?? "-"}ms) | err=${b.z2mErrors} warn=${b.z2mWarnings} rejoin=${b.rejoins} | minLQI=${b.minLqi ?? "-"}`;
                  return `<div class="zb-bucket ${cls}" title="${esc(tip)}"></div>`;
                })
                .join("")}</div>`
            : `<div class="small muted zb-section-gap">Waiting for 15-minute buckets to populate from live MQTT traffic...</div>`
        }
      </div>

      <div class="grid-2 zb-section-gap">
        <div class="card">
          <h3>Recent Button &amp; Light Command Latency (${cmds.length})</h3>
          <div class="table-wrap">
            <table>
              <thead>
                <tr><th>Time</th><th>Source / Target</th><th>Node-RED</th><th>Zigbee RF</th><th>E2E</th><th>Status</th></tr>
              </thead>
              <tbody>
                ${
                  cmds.length
                    ? cmds
                        .slice(0, 20)
                        .map((c) => {
                          const badge = !c.ok ? "pill-bad" : c.slow ? "pill-warn" : "pill-ok";
                          const label = !c.ok ? c.errorType || "FAIL" : c.slow ? "SLOW" : "OK";
                          const src = c.remote ? `${c.remote} (${c.action || "-"}) -> ` : "";
                          return `<tr>
                            <td data-label="Time" class="xs num">${esc(fmtTimeShort(c.ts))}</td>
                            <td data-label="Target">${esc(src)}${esc(c.target)}</td>
                            <td data-label="Node-RED" class="num">${c.actionToSetMs ?? "-"}ms</td>
                            <td data-label="Zigbee RF" class="num">${c.setToConfirmMs ?? "-"}ms</td>
                            <td data-label="E2E" class="num">${c.totalE2eMs ?? "-"}ms</td>
                            <td data-label="Status"><span class="pill ${badge}">${esc(label)}</span></td>
                          </tr>`;
                        })
                        .join("")
                    : `<tr><td colspan="6" class="small muted">No correlated button/command executions recorded yet.</td></tr>`
                }
              </tbody>
            </table>
          </div>
        </div>

        <div class="card">
          <h3>Recent Z2M Errors &amp; Rejoins (${errs.length})</h3>
          <div class="table-wrap">
            <table>
              <thead>
                <tr><th>Time</th><th>Type</th><th>Device</th><th>Detail</th></tr>
              </thead>
              <tbody>
                ${
                  errs.length
                    ? errs
                        .slice(0, 20)
                        .map((e) => {
                          const badge = e.kind === "warning" ? "pill-warn" : e.kind === "rejoin" ? "pill-info" : "pill-bad";
                          return `<tr>
                            <td data-label="Time" class="xs num">${esc(fmtTimeShort(e.ts))}</td>
                            <td data-label="Type"><span class="pill ${badge}">${esc(e.errorType || e.kind)}</span></td>
                            <td data-label="Device">${esc(e.device || "-")}</td>
                            <td data-label="Detail" class="xs">${esc(e.message || "")}</td>
                          </tr>`;
                        })
                        .join("")
                    : `<tr><td colspan="4" class="small muted">Zero Z2M errors or rejoins recorded in this window.</td></tr>`
                }
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div class="grid-2 zb-section-gap">
        <div class="card">
          <h3>Devices Needing Attention (${worst.length} Failing / ${lowLqi.length} Low LQI)</h3>
          <div class="table-wrap">
            <table>
              <thead>
                <tr><th>Device</th><th>Errors</th><th>Timeouts</th><th>Rejoins</th><th>Last LQI</th></tr>
              </thead>
              <tbody>
                ${
                  worst.length || lowLqi.length
                    ? [...worst, ...lowLqi.filter((l) => !worst.some((w) => w.device === l.device))]
                        .slice(0, 15)
                        .map((d) => `<tr>
                          <td data-label="Device">${esc(d.device)}</td>
                          <td data-label="Errors" class="num">${d.errors || 0}</td>
                          <td data-label="Timeouts" class="num">${d.timeouts || 0}</td>
                          <td data-label="Rejoins" class="num">${d.rejoins || 0}</td>
                          <td data-label="Last LQI" class="num">${d.lastLqi ?? "-"}</td>
                        </tr>`)
                        .join("")
                    : `<tr><td colspan="5" class="small muted">No failing or low-LQI devices detected.</td></tr>`
                }
              </tbody>
            </table>
          </div>
        </div>

        <div class="card">
          <h3>Chattiest Live Topics</h3>
          <div class="table-wrap">
            <table>
              <thead>
                <tr><th>Topic</th><th>Non-Retained Publishes</th></tr>
              </thead>
              <tbody>
                ${
                  topTopics.length
                    ? topTopics
                        .map((t) => `<tr>
                          <td data-label="Topic" class="mono xs">${esc(t.topic)}</td>
                          <td data-label="Count" class="num">${fmtNum(t.count)}</td>
                        </tr>`)
                        .join("")
                    : `<tr><td colspan="2" class="small muted">Waiting for live traffic...</td></tr>`
                }
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;
  }

  function render() {
    const root = $("#appRoot");
    if (!root) return;
    if (state.tab === "overview") root.innerHTML = renderOverviewTab();
    else if (state.tab === "ai") root.innerHTML = renderAiProfileTab();
    else if (state.tab === "routines") root.innerHTML = renderRoutinesTab();
    else if (state.tab === "rooms") root.innerHTML = renderRoomsTab();
    else if (state.tab === "firehose") root.innerHTML = renderFirehoseTab();
    else if (state.tab === "topics") root.innerHTML = renderTopicsTab();
    else if (state.tab === "zigbee") root.innerHTML = renderZigbeeTab();
    bindDynamicEvents();
  }

  function showDetailModal(title, obj) {
    $("#detailModalTitle").textContent = title;
    let bodyHtml = `<pre class="md-box">${esc(JSON.stringify(obj, null, 2))}</pre>`;
    try {
      if (obj && typeof obj.payload === "string" && (obj.payload.trim().startsWith("{") || obj.payload.trim().startsWith("["))) {
        const parsed = JSON.parse(obj.payload);
        bodyHtml = `<div class="xs">Topic: <span class="mono">${esc(obj.topic)}</span></div><pre class="md-box" style="margin-top:8px">${esc(JSON.stringify(parsed, null, 2))}</pre>`;
      }
    } catch {}
    $("#detailModalBody").innerHTML = bodyHtml;
    $("#detailModal").classList.add("open");
  }

  async function openSettingsModal() {
    const cfg = (state.overview && state.overview.config) || (await apiJson("api/config")).config;
    $("#settingsBody").innerHTML = `
      <div class="grid" style="gap:10px">
        <label class="small">Primary MQTT Host<br><input type="text" id="cfgMqttHost" value="${esc(cfg.mqttHost)}" style="width:100%" /></label>
        <label class="small">Fallback MQTT Host (Tailscale)<br><input type="text" id="cfgMqttFallback" value="${esc(cfg.mqttFallbackHost)}" style="width:100%" /></label>
        <div class="grid-2">
          <label class="small">MQTT Port<br><input type="number" id="cfgMqttPort" value="${esc(cfg.mqttPort)}" style="width:100%" /></label>
          <label class="small">Timezone (IANA)<br><input type="text" id="cfgTz" value="${esc(cfg.timeZone)}" style="width:100%" /></label>
        </div>
        <div class="grid-2">
          <label class="small">Max DB Size (MB)<br><input type="number" id="cfgMaxDb" value="${esc(cfg.maxDbMB)}" style="width:100%" /></label>
          <label class="small">Raw Telemetry Retention (Days)<br><input type="number" id="cfgRetTel" value="${esc(cfg.retentionDays.telemetry)}" style="width:100%" /></label>
        </div>
        <label class="small row"><input type="checkbox" id="cfgBridgeLogs" ${cfg.captureBridgeLogs ? "checked" : ""} /> Capture zigbee2mqtt/bridge/logging raw traffic</label>
        <label class="small row"><input type="checkbox" id="cfgSysTopics" ${cfg.captureSysTopics ? "checked" : ""} /> Subscribe to Mosquitto $SYS/broker/load/#</label>
        <div class="row" style="justify-content:flex-end;margin-top:8px">
          <button class="btn btn-primary" id="btnSaveConfig">Save &amp; Sync Across Cluster</button>
        </div>
      </div>
    `;
    $("#settingsModal").classList.add("open");
    $("#btnSaveConfig").onclick = async () => {
      try {
        const patch = {
          mqttHost: $("#cfgMqttHost").value.trim(),
          mqttFallbackHost: $("#cfgMqttFallback").value.trim(),
          mqttPort: parseInt($("#cfgMqttPort").value, 10) || 1883,
          timeZone: $("#cfgTz").value.trim(),
          maxDbMB: parseInt($("#cfgMaxDb").value, 10) || 1024,
          captureBridgeLogs: $("#cfgBridgeLogs").checked,
          captureSysTopics: $("#cfgSysTopics").checked,
          retentionDays: {
            telemetry: parseInt($("#cfgRetTel").value, 10) || 14,
          },
        };
        const res = await apiJson("api/config", { method: "POST", body: JSON.stringify(patch) });
        toast(`Saved config (replicated to ${res.replication ? res.replication.replicated : 0} peers)`);
        $("#settingsModal").classList.remove("open");
        loadOverview();
      } catch (err) {
        toast(`Save failed: ${err.message}`);
      }
    };
  }

  async function startAgySynthesis() {
    state.aiStreamActive = true;
    state.aiStreamText = "";
    state.aiStreamStatus = "starting...";
    render();
    try {
      const res = await apiJson("api/ai/synthesize", {
        method: "POST",
        body: JSON.stringify({ days: state.days }),
      });
      state.aiStreamStatus = `streaming (${res.hostNodeId || "workstation"})`;
      render();

      const es = new EventSource(`api/ai/run-stream/${encodeURIComponent(res.runId)}`);
      es.onmessage = (ev) => {
        try {
          const data = JSON.parse(ev.data);
          if (data.type === "delta" && data.text) {
            state.aiStreamText += data.text;
            const pre = document.querySelector(".md-box");
            if (pre) pre.textContent = state.aiStreamText;
          } else if (data.type === "done") {
            state.aiStreamActive = false;
            state.aiStreamStatus = "completed";
            es.close();
            loadOverview();
            loadAiContextAndSyntheses();
            toast("AGY behavioral synthesis completed!");
          } else if (data.type === "error" || data.type === "cancelled") {
            state.aiStreamActive = false;
            state.aiStreamStatus = data.type;
            es.close();
            render();
            toast(`AGY synthesis ${data.type}: ${data.error || ""}`);
          }
        } catch {}
      };
      es.onerror = () => {
        state.aiStreamActive = false;
        state.aiStreamStatus = "stream closed";
        es.close();
        render();
      };
    } catch (err) {
      state.aiStreamActive = false;
      state.aiStreamStatus = "failed";
      render();
      toast(`AGY synthesis error: ${err.message}`);
    }
  }

  function bindDynamicEvents() {
    document.querySelectorAll("[data-rhythm]").forEach((b) => {
      b.onclick = () => {
        state.rhythmMode = b.getAttribute("data-rhythm");
        render();
      };
    });
    document.querySelectorAll("[data-goto-tab]").forEach((b) => {
      b.onclick = () => setTab(b.getAttribute("data-goto-tab"));
    });
    document.querySelectorAll("[data-budget]").forEach((b) => {
      b.onclick = () => {
        state.budget = b.getAttribute("data-budget");
        loadAiContextAndSyntheses();
      };
    });
    document.querySelectorAll("[data-floor-filter]").forEach((b) => {
      b.onclick = () => {
        state.roomFloorFilter = b.getAttribute("data-floor-filter");
        render();
      };
    });
    document.querySelectorAll("[data-fh-mode]").forEach((b) => {
      b.onclick = () => {
        state.firehoseMode = b.getAttribute("data-fh-mode");
        if (state.firehoseMode === "history" && !state.historyResults) searchHistoryMessages();
        else render();
      };
    });
    document.querySelectorAll("[data-fh-idx]").forEach((row) => {
      row.onclick = () => {
        const idx = parseInt(row.getAttribute("data-fh-idx"), 10);
        const list =
          state.firehoseMode === "history"
            ? (state.historyResults && state.historyResults.items) || []
            : state.liveFirehose.filter((m) => {
                if (!state.firehoseIncludeRetained && m.retain) return false;
                if (!state.firehoseIncludeBridgeLogs && m.trafficClass === "bridge_log") return false;
                if (state.firehoseClass && m.trafficClass !== state.firehoseClass) return false;
                if (state.firehoseRoom && m.roomId !== state.firehoseRoom) return false;
                if (state.firehoseSearch) {
                  const q = state.firehoseSearch.toLowerCase();
                  if (!`${m.topic} ${m.deviceName} ${m.payload}`.toLowerCase().includes(q)) return false;
                }
                return true;
              });
        const item = list[idx];
        if (item) showDetailModal(item.topic || "MQTT Message", item);
      };
    });
    document.querySelectorAll("[data-topic-name]").forEach((tr) => {
      tr.onclick = () => {
        const topic = tr.getAttribute("data-topic-name");
        const found = state.topics.find((t) => t.topic === topic);
        if (found) showDetailModal(found.topic, found);
      };
    });

    const copyBtn = $("#btnCopyAiMd");
    if (copyBtn) {
      copyBtn.onclick = async () => {
        try {
          await window.PocketUI.copyTextToClipboard(state.aiContextText || "");
          toast("AI Usage Context copied to clipboard");
        } catch {
          toast("Clipboard blocked; use Download .md");
        }
      };
    }

    const synBtn = $("#btnSynthesizeAgy");
    if (synBtn) synBtn.onclick = startAgySynthesis;

    const devSearch = $("#deviceSearchInput");
    if (devSearch) {
      devSearch.oninput = (e) => {
        state.deviceSearch = e.target.value;
        render();
      };
    }

    const pauseBtn = $("#btnPauseFirehose");
    if (pauseBtn) {
      pauseBtn.onclick = () => {
        state.firehosePaused = !state.firehosePaused;
        render();
      };
    }

    const histBtn = $("#btnRunHistorySearch");
    if (histBtn) histBtn.onclick = searchHistoryMessages;

    const fhSearch = $("#fhSearchInput");
    if (fhSearch) {
      fhSearch.oninput = (e) => {
        state.firehoseSearch = e.target.value;
        if (state.firehoseMode === "live") render();
      };
    }
    const fhCls = $("#fhClassSelect");
    if (fhCls) {
      fhCls.onchange = (e) => {
        state.firehoseClass = e.target.value;
        if (state.firehoseMode === "history") searchHistoryMessages();
        else render();
      };
    }
    const fhRm = $("#fhRoomSelect");
    if (fhRm) {
      fhRm.onchange = (e) => {
        state.firehoseRoom = e.target.value;
        if (state.firehoseMode === "history") searchHistoryMessages();
        else render();
      };
    }
    const fhRet = $("#fhRetainedChk");
    if (fhRet) {
      fhRet.onchange = (e) => {
        state.firehoseIncludeRetained = e.target.checked;
        if (state.firehoseMode === "history") searchHistoryMessages();
        else render();
      };
    }
    const fhBr = $("#fhBridgeLogChk");
    if (fhBr) {
      fhBr.onchange = (e) => {
        state.firehoseIncludeBridgeLogs = e.target.checked;
        if (state.firehoseMode === "history") searchHistoryMessages();
        else render();
      };
    }

    const tSearch = $("#topicSearchInput");
    if (tSearch) {
      tSearch.onchange = (e) => {
        state.topicSearch = e.target.value;
        loadTopics();
      };
    }
    const tSort = $("#topicSortSelect");
    if (tSort) {
      tSort.onchange = (e) => {
        state.topicSort = e.target.value;
        loadTopics();
      };
    }

    const syncBtn = $("#btnSyncPeers");
    if (syncBtn) {
      syncBtn.onclick = async () => {
        try {
          const r = await apiJson("api/sync/pull", { method: "POST", body: "{}" });
          toast(`Peer sync: imported ${r.imported ?? 0} messages${r.sourceNode ? ` from ${r.sourceNode}` : ""}`);
          loadOverview();
        } catch (err) {
          toast(`Sync failed: ${err.message}`);
        }
      };
    }

    const pruneBtn = $("#btnPruneNow");
    if (pruneBtn) {
      pruneBtn.onclick = async () => {
        try {
          const r = await apiJson("api/maintenance/prune", { method: "POST", body: "{}" });
          toast(`Pruned ${r.deletedRaw} raw, ${r.deletedSemantic} semantic (DB ${r.dbSizeMB} MB)`);
          loadOverview();
        } catch (err) {
          toast(`Prune failed: ${err.message}`);
        }
      };
    }

    const probeBtn = $("#btnZigbeeProbe");
    if (probeBtn) probeBtn.onclick = runZigbeeProbe;
  }

  function connectSse() {
    if (state.sse) state.sse.close();
    const es = new EventSource("api/stream");
    state.sse = es;
    es.addEventListener("message", (ev) => {
      if (state.firehosePaused) return;
      try {
        const msg = JSON.parse(ev.data);
        state.liveFirehose.unshift(msg);
        if (state.liveFirehose.length > 250) state.liveFirehose.length = 250;
        if (state.tab === "firehose" && state.firehoseMode === "live") {
          render();
        }
      } catch {}
    });
    es.addEventListener("semantic_event", (ev) => {
      try {
        const sev = JSON.parse(ev.data);
        if (state.overview && state.overview.profile) {
          state.overview.profile.recentHumanTimeline.unshift(sev);
          if (state.overview.profile.recentHumanTimeline.length > 25) {
            state.overview.profile.recentHumanTimeline.length = 25;
          }
          if (state.tab === "overview") render();
        }
      } catch {}
    });
    es.addEventListener("stats", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (state.overview) {
          state.overview.tap = d.tap;
          state.overview.db = d.db;
          renderHeaderPills();
        }
      } catch {}
    });
    es.addEventListener("synthesis", () => {
      loadOverview();
      if (state.tab === "ai") loadAiContextAndSyntheses();
    });
    es.addEventListener("zigbee_monitor", (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data && data.snapshot) {
          state.zigbeeMonitor = data.snapshot;
          renderHeaderPills();
          if (state.tab === "zigbee") render();
        }
      } catch {}
    });
  }

  // Global bindings
  document.querySelectorAll(".nav-tab, .bnav-btn[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => setTab(btn.getAttribute("data-tab")));
  });
  $("#mobTabMore")?.addEventListener("click", () => {
    $("#moreSheet")?.classList.add("open");
  });
  document.querySelectorAll("[data-more-tab]").forEach((btn) => {
    btn.addEventListener("click", () => setTab(btn.getAttribute("data-more-tab")));
  });
  $("#moreRefreshBtn")?.addEventListener("click", () => {
    $("#moreSheet")?.classList.remove("open");
    $("#btnRefresh")?.click();
  });
  $("#moreSettingsBtn")?.addEventListener("click", () => {
    $("#moreSheet")?.classList.remove("open");
    openSettingsModal();
  });
  ["moreSheet", "detailModal", "settingsModal"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener("click", (e) => {
        if (e.target === el) el.classList.remove("open");
      });
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      ["moreSheet", "detailModal", "settingsModal"].forEach((id) => {
        document.getElementById(id)?.classList.remove("open");
      });
    }
  });
  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-close-modal");
      const m = document.getElementById(id);
      if (m) m.classList.remove("open");
    });
  });
  $("#windowSelect").addEventListener("change", (e) => {
    state.days = parseInt(e.target.value, 10) || 7;
    state.aiContextText = "";
    state.devicesData = null;
    loadOverview();
    if (state.tab === "ai") loadAiContextAndSyntheses();
    if (state.tab === "rooms") loadDevices();
  });
  $("#btnRefresh").addEventListener("click", () => {
    loadOverview();
    if (state.tab === "ai") loadAiContextAndSyntheses();
    if (state.tab === "topics") loadTopics();
  });
  $("#btnSettings").addEventListener("click", openSettingsModal);

  loadOverview();
  connectSse();
  setInterval(loadOverview, 30000);
})();

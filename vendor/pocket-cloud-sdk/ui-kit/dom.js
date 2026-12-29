/* Pocket Cloud Shared UI Kit — Classic Browser Script Helpers */
(function (globalScope) {
  "use strict";

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function el(tag, props, children) {
    const node = document.createElement(tag);
    if (props && typeof props === "object") {
      for (const key of Object.keys(props)) {
        const val = props[key];
        if (val == null || val === false) continue;
        if (key === "className") {
          node.className = String(val);
        } else if (key === "textContent") {
          node.textContent = String(val);
        } else if (key === "dataset" && typeof val === "object") {
          for (const dk of Object.keys(val)) {
            if (val[dk] != null) node.dataset[dk] = String(val[dk]);
          }
        } else if (key === "on" && typeof val === "object") {
          for (const ev of Object.keys(val)) {
            if (typeof val[ev] === "function") node.addEventListener(ev, val[ev]);
          }
        } else if (val === true) {
          node.setAttribute(key, "");
        } else {
          node.setAttribute(key, String(val));
        }
      }
    }
    const list = Array.isArray(children) ? children : children != null ? [children] : [];
    for (const child of list) {
      if (child == null || child === false) continue;
      if (typeof child === "string" || typeof child === "number") {
        node.appendChild(document.createTextNode(String(child)));
      } else {
        node.appendChild(child);
      }
    }
    return node;
  }

  function copyTextToClipboard(text) {
    const value = String(text == null ? "" : text);
    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function" &&
      globalScope.isSecureContext
    ) {
      return navigator.clipboard.writeText(value).catch(() => fallbackCopy(value));
    }
    return Promise.resolve(fallbackCopy(value));
  }

  function fallbackCopy(value) {
    try {
      const ta = document.createElement("textarea");
      ta.value = value;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-9999px";
      ta.style.left = "-9999px";
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, value.length);
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch (_e) {
      return false;
    }
  }

  const MOTION_PREF_KEY = "pc_motion_pref";

  function prefersReducedMotion() {
    if (typeof document !== "undefined" && document.documentElement && document.documentElement.dataset) {
      const mode = document.documentElement.dataset.motion;
      if (mode === "reduced") return true;
      if (mode === "full") return false;
    }
    if (typeof globalScope.matchMedia === "function") {
      try {
        return Boolean(globalScope.matchMedia("(prefers-reduced-motion: reduce)").matches);
      } catch (_e) {}
    }
    return false;
  }

  function setMotionPreference(mode) {
    const clean = mode === "full" || mode === "reduced" ? mode : "auto";
    if (typeof document !== "undefined" && document.documentElement && document.documentElement.dataset) {
      if (clean === "auto") {
        delete document.documentElement.dataset.motion;
      } else {
        document.documentElement.dataset.motion = clean;
      }
    }
    try {
      if (globalScope.localStorage) {
        if (clean === "auto") globalScope.localStorage.removeItem(MOTION_PREF_KEY);
        else globalScope.localStorage.setItem(MOTION_PREF_KEY, clean);
      }
    } catch (_e) {}
    return clean;
  }

  function initMotionPreference() {
    let saved = "auto";
    try {
      if (globalScope.localStorage) {
        saved = globalScope.localStorage.getItem(MOTION_PREF_KEY) || "auto";
      }
    } catch (_e) {}
    if ((saved === "full" || saved === "reduced") && typeof document !== "undefined" && document.documentElement && document.documentElement.dataset) {
      document.documentElement.dataset.motion = saved;
    }
    return saved;
  }

  function pulse(node, className) {
    if (!node || !node.classList) return;
    const cls = className || "pc-hit-flash";
    if (prefersReducedMotion()) return;
    node.classList.remove(cls);
    void node.offsetWidth;
    node.classList.add(cls);
    const cleanup = () => {
      node.classList.remove(cls);
      if (typeof node.removeEventListener === "function") {
        node.removeEventListener("animationend", cleanup);
      }
    };
    if (typeof node.addEventListener === "function") {
      node.addEventListener("animationend", cleanup, { once: true });
    }
    setTimeout(cleanup, 700);
  }

  function stagger(container, selector, opts) {
    if (!container || typeof container.querySelectorAll !== "function") return [];
    const options = opts || {};
    const sel = selector || ":scope > *";
    const cap = Number.isFinite(options.cap) ? options.cap : 12;
    const cls = options.className === undefined ? "pc-stage-enter" : options.className;
    const reduced = prefersReducedMotion();
    let list;
    try {
      list = Array.from(container.querySelectorAll(sel));
    } catch (_e) {
      list = Array.from(container.children || []);
    }
    list.forEach((item, idx) => {
      if (item.style && typeof item.style.setProperty === "function") {
        item.style.setProperty("--pc-i", reduced ? "0" : String(Math.min(idx, cap)));
      }
      if (cls && !reduced && item.classList) {
        item.classList.remove(cls);
        void item.offsetWidth;
        item.classList.add(cls);
      }
    });
    return list;
  }

  function flip(elements, mutateFn, opts) {
    const options = opts || {};
    const list = Array.from(elements || []).filter((n) => n && typeof n.getBoundingClientRect === "function");
    const firstRects = new Map();
    for (const node of list) {
      firstRects.set(node, node.getBoundingClientRect());
    }
    if (typeof mutateFn === "function") mutateFn();
    if (prefersReducedMotion()) return;
    const duration = Number(options.duration) || 240;
    const easing = options.easing || "cubic-bezier(0.22, 1, 0.36, 1)";
    for (const node of list) {
      if (typeof node.animate !== "function") continue;
      const first = firstRects.get(node);
      const last = node.getBoundingClientRect();
      if (!first || !last || (last.width === 0 && last.height === 0)) continue;
      const dx = first.left - last.left;
      const dy = first.top - last.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      try {
        node.animate(
          [
            { transform: `translate3d(${dx}px, ${dy}px, 0)` },
            { transform: "translate3d(0, 0, 0)" },
          ],
          { duration, easing }
        );
      } catch (_e) {}
    }
  }

  function glideIndicator(groupEl, activeEl, indicatorEl) {
    if (!groupEl || !activeEl || !indicatorEl) return;
    if (typeof groupEl.getBoundingClientRect !== "function" || typeof activeEl.getBoundingClientRect !== "function") return;
    const grpRect = groupEl.getBoundingClientRect();
    const actRect = activeEl.getBoundingClientRect();
    if (actRect.width <= 0 || actRect.height <= 0) return;
    const x = actRect.left - grpRect.left + (groupEl.scrollLeft || 0);
    const y = actRect.top - grpRect.top + (groupEl.scrollTop || 0);
    const prevX = Number(indicatorEl.dataset ? indicatorEl.dataset.glideX : NaN);
    if (indicatorEl.dataset) indicatorEl.dataset.glideX = String(x);
    if (!prefersReducedMotion() && Number.isFinite(prevX) && Math.abs(x - prevX) > 70 && indicatorEl.classList) {
      indicatorEl.classList.add("is-smearing");
      setTimeout(() => {
        try { indicatorEl.classList.remove("is-smearing"); } catch (_e) {}
      }, 150);
    }
    indicatorEl.style.width = `${Math.round(actRect.width * 10) / 10}px`;
    indicatorEl.style.height = `${Math.round(actRect.height * 10) / 10}px`;
    indicatorEl.style.transform = `translate3d(${Math.round(x * 10) / 10}px, ${Math.round(y * 10) / 10}px, 0)`;
    if (indicatorEl.classList) indicatorEl.classList.add("is-ready");
  }

  function arcFly(fromEl, toEl, opts) {
    const options = opts || {};
    if (!toEl || typeof toEl.getBoundingClientRect !== "function") return;
    if (prefersReducedMotion() || !fromEl || typeof fromEl.getBoundingClientRect !== "function" || typeof document === "undefined" || !document.body) {
      pulse(toEl, options.catchClass || "pc-catch-pulse");
      return;
    }
    const r1 = fromEl.getBoundingClientRect();
    const r2 = toEl.getBoundingClientRect();
    if (r1.width <= 0 || r2.width <= 0) {
      pulse(toEl, options.catchClass || "pc-catch-pulse");
      return;
    }
    const label = String(options.label || (fromEl.textContent || "").trim() || "•").slice(0, 28);
    const ghost = el("span", { className: "pc-arc-ghost", textContent: label, "aria-hidden": "true" });
    document.body.appendChild(ghost);

    const sx = r1.left + r1.width * 0.5;
    const sy = r1.top + r1.height * 0.5;
    const ex = r2.left + r2.width * 0.5;
    const ey = r2.top + r2.height * 0.5;
    const lift = Number.isFinite(options.lift) ? options.lift : 48;
    const cx = (sx + ex) * 0.5;
    const cy = Math.min(sy, ey) - lift;
    const duration = Number(options.duration) || 380;
    const startTime = typeof performance !== "undefined" ? performance.now() : Date.now();
    const raf = globalScope.requestAnimationFrame || ((fn) => setTimeout(() => fn(Date.now()), 16));

    function frame(now) {
      const elapsed = now - startTime;
      const rawT = Math.min(1, Math.max(0, elapsed / duration));
      const t = 1 - Math.pow(1 - rawT, 3);
      const u = 1 - t;
      const x = u * u * sx + 2 * u * t * cx + t * t * ex;
      const y = u * u * sy + 2 * u * t * cy + t * t * ey;
      const scale = 1 - 0.18 * rawT;
      ghost.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0) translate(-50%, -50%) scale(${scale.toFixed(3)})`;
      ghost.style.opacity = rawT > 0.82 ? String(Math.max(0, (1 - rawT) / 0.18)) : "1";
      if (rawT < 1) {
        raf(frame);
      } else {
        try { ghost.remove(); } catch (_e) {}
        pulse(toEl, options.catchClass || "pc-catch-pulse");
      }
    }
    raf(frame);
  }

  function countTo(node, target, opts) {
    if (!node) return;
    const options = opts || {};
    const dest = Number(target);
    if (!Number.isFinite(dest)) return;
    const fmt = typeof options.format === "function" ? options.format : (v) => String(Math.round(v));
    const currentRaw = parseFloat(String(node.textContent || "").replace(/[^0-9.-]/g, ""));
    const startVal = Number.isFinite(currentRaw) ? currentRaw : dest;
    if (prefersReducedMotion() || startVal === dest) {
      node.textContent = fmt(dest);
      return;
    }
    const duration = Number(options.duration) || 320;
    const startTime = typeof performance !== "undefined" ? performance.now() : Date.now();
    const raf = globalScope.requestAnimationFrame || ((fn) => setTimeout(() => fn(Date.now()), 16));

    function tick(now) {
      const t = Math.min(1, Math.max(0, (now - startTime) / duration));
      const eased = 1 - Math.pow(1 - t, 3);
      node.textContent = fmt(startVal + (dest - startVal) * eased);
      if (t < 1) raf(tick);
      else node.textContent = fmt(dest);
    }
    raf(tick);
  }

  function drawSvg(svgEl, opts) {
    if (!svgEl || typeof svgEl.querySelectorAll !== "function") return;
    if (prefersReducedMotion()) return;
    const options = opts || {};
    const duration = Number(options.duration) || 420;
    const staggerMs = Number(options.staggerMs) || 45;
    const shapes = Array.from(svgEl.querySelectorAll("path, line, polyline, polygon, rect, circle"));
    shapes.forEach((shape, idx) => {
      let len = 0;
      try {
        if (typeof shape.getTotalLength === "function") len = shape.getTotalLength();
      } catch (_e) {}
      if (!len || !Number.isFinite(len)) return;
      const origDash = shape.getAttribute("stroke-dasharray");
      if (origDash) {
        if (typeof shape.animate === "function") {
          try {
            shape.animate([{ opacity: 0 }, { opacity: 1 }], {
              duration: Math.max(180, duration * 0.65),
              delay: idx * staggerMs,
              fill: "both",
            });
          } catch (_e) {}
        }
        return;
      }
      shape.style.strokeDasharray = `${len}`;
      shape.style.strokeDashoffset = `${len}`;
      if (typeof shape.animate === "function") {
        try {
          const anim = shape.animate(
            [{ strokeDashoffset: `${len}` }, { strokeDashoffset: "0" }],
            { duration, delay: idx * staggerMs, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" }
          );
          anim.onfinish = () => {
            shape.style.strokeDasharray = "";
            shape.style.strokeDashoffset = "";
          };
          return;
        } catch (_e) {}
      }
      shape.style.strokeDasharray = "";
      shape.style.strokeDashoffset = "";
    });
  }

  function showToast(message, kind, durationMs) {
    if (typeof document === "undefined" || !document.body) return null;
    const prev = document.querySelector(".pc-toast");
    if (prev) prev.remove();
    const toast = el("div", {
      className: "pc-toast" + (kind === "error" ? " error" : ""),
      role: "status",
      textContent: String(message || ""),
    });
    document.body.appendChild(toast);
    const totalMs = durationMs || 2600;
    if (prefersReducedMotion()) {
      setTimeout(() => {
        try { toast.remove(); } catch (_e) {}
      }, totalMs);
    } else {
      const leaveDelay = Math.max(180, totalMs - 180);
      setTimeout(() => {
        try { toast.classList.add("is-leaving"); } catch (_e) {}
      }, leaveDelay);
      setTimeout(() => {
        try { toast.remove(); } catch (_e) {}
      }, leaveDelay + 180);
    }
    return toast;
  }

  function connectSSE(url, handlers) {
    const opts = handlers || {};
    const es = new EventSource(url);
    if (typeof opts.onOpen === "function") es.onopen = opts.onOpen;
    if (typeof opts.onError === "function") es.onerror = opts.onError;
    if (typeof opts.onMessage === "function") {
      es.onmessage = (ev) => {
        let parsed = ev.data;
        try { parsed = JSON.parse(ev.data); } catch (_e) {}
        opts.onMessage(parsed, ev);
      };
    }
    if (opts.events && typeof opts.events === "object") {
      for (const name of Object.keys(opts.events)) {
        const fn = opts.events[name];
        if (typeof fn !== "function") continue;
        es.addEventListener(name, (ev) => {
          let parsed = ev.data;
          try { parsed = JSON.parse(ev.data); } catch (_e) {}
          fn(parsed, ev);
        });
      }
    }
    return es;
  }

  async function apiJson(url, opts) {
    const reqOpts = Object.assign({ credentials: "same-origin" }, opts || {});
    if (reqOpts.body && typeof reqOpts.body === "object" && !(reqOpts.body instanceof FormData)) {
      reqOpts.headers = Object.assign({ "Content-Type": "application/json" }, reqOpts.headers || {});
      reqOpts.body = JSON.stringify(reqOpts.body);
    }
    const res = await fetch(url, reqOpts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error((data && data.error) || `HTTP ${res.status}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  const motion = Object.freeze({
    prefersReducedMotion,
    setMotionPreference,
    initMotionPreference,
    stagger,
    flip,
    glideIndicator,
    arcFly,
    countTo,
    drawSvg,
    pulse,
  });

  initMotionPreference();

  const api = {
    esc,
    el,
    copyTextToClipboard,
    showToast,
    connectSSE,
    apiJson,
    motion,
  };

  globalScope.PocketUI = api;
  if (typeof globalScope.esc !== "function") {
    globalScope.esc = esc;
  }
})(typeof window !== "undefined" ? window : globalThis);

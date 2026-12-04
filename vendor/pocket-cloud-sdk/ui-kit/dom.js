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
    setTimeout(() => {
      try { toast.remove(); } catch (_e) {}
    }, durationMs || 2600);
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

  const api = {
    esc,
    el,
    copyTextToClipboard,
    showToast,
    connectSSE,
    apiJson,
  };

  globalScope.PocketUI = api;
  if (typeof globalScope.esc !== "function") {
    globalScope.esc = esc;
  }
})(typeof window !== "undefined" ? window : globalThis);

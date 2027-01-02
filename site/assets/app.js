/* N30 Markets -- shared front-end helpers: data loading, formatting, top bar + ticker search,
   diverging colors, tooltips, sortable tables, small SVG charts. No framework, no build step. */
(function () {
  "use strict";

  // Same origin on GitHub Pages (nwimmy.github.io) and in the local dev server, which mirrors
  // the layout: /n30/markets/ (this app), /n30-live/ (intraday), /n30-markets/ (nightly data).
  const LIVE = "/n30-live/";
  const DATA = "/n30-markets/";
  const HOME = "/n30/";
  const APP = "/n30/markets/";

  const cache = new Map();
  function load(url, { fresh = false } = {}) {
    if (!fresh && cache.has(url)) return cache.get(url);
    // Intraday files change every ~15 min; bust the browser/CDN cache on a 5-minute bucket.
    const bust = url.startsWith(LIVE) ? (url.includes("?") ? "&" : "?") + "b=" + Math.floor(Date.now() / 300000) : "";
    const p = fetch(url + bust).then((r) => {
      if (!r.ok) throw new Error(r.status + " " + url);
      return r.json();
    });
    cache.set(url, p);
    p.catch(() => cache.delete(url));
    return p;
  }
  const live = (f) => load(LIVE + f);
  const data = (f) => load(DATA + f);
  /** One symbol's live quote from its small per-letter shard (q/A.json ...), falling back to the
   *  full quotes.json if shards aren't published: {q: [price, %chg, volume, mcap B] | null, asof, status},
   *  or null if no quote data is available at all. */
  function liveQuote(sym) {
    const c = (sym[0] || "").toUpperCase();
    const shard = c >= "A" && c <= "Z" ? c : "0";
    return live(`q/${shard}.json`).catch(() => live("quotes.json"))
      .then((j) => (j ? { q: (j.q && j.q[sym]) || null, asof: j.asof, status: j.status } : null)).catch(() => null);
  }
  // Mirrors common.safe_name: Windows device names get a trailing underscore.
  const RESERVED = new Set(["CON", "PRN", "AUX", "NUL", ...[...Array(10).keys()].flatMap((i) => ["COM" + i, "LPT" + i])]);
  const fkey = (sym) => {
    const k = sym.replace(/\//g, ".").replace(/\^/g, "_").replace(/=/g, "-").toUpperCase();
    return RESERVED.has(k.split(".")[0]) ? k + "_" : k;
  };

  // ------------------------------------------------------------------ formatting
  const isNum = (x) => typeof x === "number" && isFinite(x);
  function fmtNum(x, d = 2) {
    if (!isNum(x)) return "—";
    return x.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
  }
  function fmtPrice(x) {
    if (!isNum(x)) return "—";
    const a = Math.abs(x);
    return fmtNum(x, a >= 1000 ? 2 : a >= 1 ? 2 : 4);
  }
  function fmtPct(x, d = 2, sign = true) {
    if (!isNum(x)) return "—";
    return (sign && x > 0 ? "+" : "") + x.toFixed(d) + "%";
  }
  function fmtBig(x, d = 1, prefix = "") {
    if (!isNum(x)) return "—";
    const a = Math.abs(x), s = x < 0 ? "-" : "";
    if (a >= 1e12) return s + prefix + (a / 1e12).toFixed(d) + "T";
    if (a >= 1e9) return s + prefix + (a / 1e9).toFixed(d) + "B";
    if (a >= 1e6) return s + prefix + (a / 1e6).toFixed(d) + "M";
    if (a >= 1e3) return s + prefix + (a / 1e3).toFixed(d) + "K";
    return s + prefix + a.toFixed(0);
  }
  const fmtMoney = (x, d = 1) => fmtBig(x, d, "$");
  const fmtX = (x, d = 1) => (isNum(x) ? x.toFixed(d) + "x" : "—");
  const dirClass = (x) => (!isNum(x) ? "flat" : x > 0 ? "up" : x < 0 ? "down" : "flat");
  function chgHTML(x, d = 2, suffix = "%") {
    if (!isNum(x)) return '<span class="flat">—</span>';
    const arrow = x > 0 ? "▲" : x < 0 ? "▼" : "";
    return `<span class="${dirClass(x)}"><span class="arrow">${arrow}</span>${(x > 0 ? "+" : "") + x.toFixed(d)}${suffix}</span>`;
  }
  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function timeET(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    return d.toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";
  }
  function ageMinutes(iso) { return iso ? (Date.now() - new Date(iso).getTime()) / 60000 : Infinity; }

  // ------------------------------------------------------------------ colors
  function cssVar(name) { return getComputedStyle(document.querySelector(".viz-root")).getPropertyValue(name).trim(); }
  function hexToRgb(h) {
    h = h.replace("#", "");
    if (h.length === 3) h = h.split("").map((c) => c + c).join("");
    const n = parseInt(h, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  // Linear mix in sRGB is fine for a 2-arm ramp from a neutral gray; lightness stays monotone.
  function mix(a, b, t) {
    const A = hexToRgb(a), B = hexToRgb(b);
    return A.map((v, i) => Math.round(v + (B[i] - v) * t));
  }
  let palette = null;
  function pal() {
    if (!palette) palette = { up: cssVar("--up"), down: cssVar("--down"), mid: cssVar("--mid"), surface: cssVar("--surface") };
    return palette;
  }
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { palette = null; document.dispatchEvent(new Event("themechange")); });
  /** Diverging fill for a % change. `span` = value at full intensity. Returns {bg, fg}. */
  function divColor(x, span = 3) {
    const p = pal();
    if (!isNum(x)) return { bg: p.mid, fg: "var(--ink-sec)" };
    const t = Math.min(1, Math.abs(x) / span);
    const rgb = mix(p.mid, x >= 0 ? p.up : p.down, 0.15 + 0.85 * t);
    const lum = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
    return { bg: `rgb(${rgb.join(",")})`, fg: lum > 0.6 ? "#17140f" : "#ffffff" };
  }
  /** Soft wash for table cells: alpha scales with |x|, text stays in ink. */
  function washBg(x, span = 10) {
    if (!isNum(x) || x === 0) return "";
    const p = pal(), rgb = hexToRgb(x > 0 ? p.up : p.down);
    const a = 0.06 + 0.3 * Math.min(1, Math.abs(x) / span);
    return `background:rgba(${rgb.join(",")},${a.toFixed(3)})`;
  }

  // ------------------------------------------------------------------ tooltip
  let tipEl;
  function tip() {
    if (!tipEl) { tipEl = document.createElement("div"); tipEl.className = "tip"; tipEl.setAttribute("role", "tooltip"); (document.querySelector(".viz-root") || document.body).appendChild(tipEl); }
    return tipEl;
  }
  /** rows: [{value, label, color?}] or a DOM-building function. Uses textContent for labels. */
  function showTip(ev, title, rows) {
    const t = tip();
    t.textContent = "";
    if (title) { const h = document.createElement("div"); h.className = "tl"; h.textContent = title; h.style.marginBottom = "3px"; t.appendChild(h); }
    for (const r of rows) {
      const row = document.createElement("div"); row.className = "tr";
      if (r.color) { const k = document.createElement("span"); k.className = "key"; k.style.background = r.color; row.appendChild(k); }
      const v = document.createElement("span"); v.className = r.big ? "tv" : ""; v.style.fontWeight = "700"; v.textContent = r.value; row.appendChild(v);
      if (r.label) { const l = document.createElement("span"); l.className = "tl"; l.textContent = r.label; row.appendChild(l); }
      t.appendChild(row);
    }
    t.classList.add("show");
    moveTip(ev);
  }
  function moveTip(ev) {
    const t = tip(); if (!ev) return;
    let x = (ev.clientX ?? 0) + 14, y = (ev.clientY ?? 0) + 14;
    if (ev.type === "focus" || ev.clientX === undefined) { const r = ev.target.getBoundingClientRect(); x = r.left + r.width / 2; y = r.bottom + 6; }
    const w = t.offsetWidth, h = t.offsetHeight;
    if (x + w > innerWidth - 8) x = Math.max(8, x - w - 28);
    if (y + h > innerHeight - 8) y = Math.max(8, y - h - 28);
    t.style.left = x + "px"; t.style.top = y + "px";
  }
  function hideTip() { if (tipEl) tipEl.classList.remove("show"); }

  // ------------------------------------------------------------------ top bar & search
  const MARK = '<svg viewBox="0 0 72 72" aria-hidden="true"><path d="M4,60 C14,59 20,55 26,44 C30,36 32,10 36,10 C40,10 42,36 46,44 C52,55 58,59 68,60 L68,60 L4,60 Z" fill="var(--pos)" fill-opacity="0.4"></path><path d="M4,60 C14,59 20,55 26,44 C30,36 32,10 36,10 C40,10 42,36 46,44 C52,55 58,59 68,60" fill="none" stroke="var(--pos)" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"></path></svg>';
  const NAV = [
    ["index.html", "Overview"], ["screener.html", "Screener"], ["compare.html", "Compare"],
    ["etfs.html", "ETFs"], ["macro.html", "Macro"], ["methodology.html", "Methodology"],
  ];
  function topbar(active) {
    const el = document.createElement("header");
    el.className = "topbar";
    el.innerHTML = `<div class="wrap">
      <a class="home-link" href="${HOME}" title="N30 home">${MARK}<span>N30</span><span class="sec-name">Markets</span></a>
      <nav class="nav">${NAV.map(([h, l]) => `<a href="${APP}${h}" class="${h === active ? "active" : ""}">${l}</a>`).join("")}</nav>
      <div class="search"><svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
        <input type="search" placeholder="Ticker or company" aria-label="Search tickers" autocomplete="off" spellcheck="false">
        <div class="search-results" role="listbox"></div></div>
    </div>`;
    document.querySelector(".viz-root").prepend(el);
    wireSearch(el.querySelector(".search input"), el.querySelector(".search-results"));
  }
  let universe = null;
  function getUniverse() {
    if (!universe) universe = data("ref/universe.json").then((j) => j.u.map((r) => ({ s: r[0], n: r[1] || "", t: r[2], sl: r[0].toLowerCase(), nl: (r[1] || "").toLowerCase() })));
    return universe;
  }
  function searchUniverse(u, q, limit = 12) {
    q = q.trim().toLowerCase();
    if (!q) return [];
    const exact = [], pre = [], namePre = [], nameIn = [];
    for (const r of u) {
      if (r.sl === q) exact.push(r);
      else if (r.sl.startsWith(q)) pre.push(r);
      else if (q.length >= 2 && r.nl.startsWith(q)) namePre.push(r);
      else if (q.length >= 3 && r.nl.includes(q)) nameIn.push(r);
      if (exact.length + pre.length > 200) break;
    }
    pre.sort((a, b) => a.s.length - b.s.length || (a.t === "S" ? -1 : 1));
    return exact.concat(pre, namePre, nameIn).slice(0, limit);
  }
  function tickerURL(sym) { return `${APP}ticker.html?t=${encodeURIComponent(sym)}`; }
  function wireSearch(input, box) {
    let hl = -1, items = [];
    const render = () => {
      box.textContent = "";
      items.forEach((r, i) => {
        const a = document.createElement("a");
        a.href = tickerURL(r.s); a.className = i === hl ? "hl" : ""; a.setAttribute("role", "option");
        const s = document.createElement("span"); s.className = "sym"; s.textContent = r.s;
        const n = document.createElement("span"); n.className = "nm"; n.textContent = r.n;
        const t = document.createElement("span"); t.className = "ty"; t.textContent = r.t === "E" ? "ETF" : "";
        a.append(s, n, t); box.appendChild(a);
      });
      box.classList.toggle("open", items.length > 0);
    };
    input.addEventListener("focus", () => getUniverse());
    input.addEventListener("input", async () => {
      const u = await getUniverse().catch(() => []);
      items = searchUniverse(u, input.value); hl = items.length ? 0 : -1; render();
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") { hl = Math.min(items.length - 1, hl + 1); render(); e.preventDefault(); }
      else if (e.key === "ArrowUp") { hl = Math.max(0, hl - 1); render(); e.preventDefault(); }
      else if (e.key === "Enter") {
        const v = input.value.trim();
        if (hl >= 0 && items[hl]) location.href = tickerURL(items[hl].s);
        else if (v) location.href = tickerURL(v.toUpperCase());
      } else if (e.key === "Escape") { items = []; render(); input.blur(); }
    });
    document.addEventListener("click", (e) => { if (!box.contains(e.target) && e.target !== input) box.classList.remove("open"); });
  }

  function footer() {
    const f = document.createElement("div");
    f.className = "wrap";
    f.innerHTML = `<p class="foot">Data: Nasdaq (US quotes, refreshed about every 15 minutes during market hours and delayed),
      Yahoo Finance via yfinance (index, futures, currency and crypto prices, price history, company stats), SEC EDGAR (financial statements),
      FRED (macro series). Independent research shared for interest &mdash; <b>not investment advice</b>. Numbers can be delayed, revised or wrong;
      check a primary source before acting on anything here. <a href="${APP}methodology.html">How it's built</a>.</p>`;
    document.querySelector(".viz-root").appendChild(f);
  }

  // ------------------------------------------------------------------ sortable table
  /**
   * cols: [{key, label, cls?, fmt?(v,row) -> html, sort?:'num'|'str', wash?:span, title?}]
   * Returns the <table>; re-sorts in place on header click.
   */
  function table(container, cols, rows, { sortKey = null, sortDir = -1, limit = null, onRender = null } = {}) {
    const wrap = document.createElement("div"); wrap.className = "tbl-wrap";
    const t = document.createElement("table"); t.className = "data";
    wrap.appendChild(t);
    container.textContent = ""; container.appendChild(wrap);
    let key = sortKey, dir = sortDir;
    // Phones: a Ticker column followed by a Company/Name column merges into one frozen cell
    // ("AAPL" over a small "Apple Inc."); the separate name column is hidden by CSS under 640px.
    const symIdx = cols.findIndex((c) => (c.cls || "").includes("sym"));
    const mergeName = symIdx >= 0 && cols[symIdx + 1] && (cols[symIdx + 1].cls || "").includes("name") ? cols[symIdx + 1] : null;
    if (mergeName && !(mergeName.cls || "").includes("name-merge")) mergeName.cls += " name-merge";
    function draw() {
      let rs = rows.slice();
      if (key) {
        const c = cols.find((c) => c.key === key);
        const get = c && c.get ? c.get : (r) => r[key];
        rs.sort((a, b) => {
          const va = get(a), vb = get(b);
          const na = va === null || va === undefined || (typeof va === "number" && !isFinite(va));
          const nb = vb === null || vb === undefined || (typeof vb === "number" && !isFinite(vb));
          if (na && nb) return 0; if (na) return 1; if (nb) return -1;
          return (typeof va === "string" ? va.localeCompare(vb) : va - vb) * dir;
        });
      }
      if (limit) rs = rs.slice(0, limit);
      const head = "<thead><tr>" + cols.map((c) =>
        `<th class="${c.cls || ""} ${c.nosort ? "" : "sortable"} ${c.key === key ? "sorted" + (dir > 0 ? " asc" : "") : ""}" data-k="${c.key}" ${c.title ? `title="${esc(c.title)}"` : ""}>${esc(c.label)}</th>`).join("") + "</tr></thead>";
      const body = "<tbody>" + (rs.length ? rs.map((r) => "<tr>" + cols.map((c) => {
        const v = c.get ? c.get(r) : r[c.key];
        const style = c.wash ? washBg(v, c.wash) : "";
        let inner = c.fmt ? c.fmt(v, r) : esc(v ?? "—");
        if (mergeName && c === cols[symIdx]) {
          const nm = mergeName.get ? mergeName.get(r) : r[mergeName.key];
          if (nm) inner += `<span class="sub-name">${esc(nm)}</span>`;
        }
        return `<td class="${c.cls || ""}" style="${style}">${inner}</td>`;
      }).join("") + "</tr>").join("") : `<tr><td colspan="${cols.length}" class="empty">No rows</td></tr>`) + "</tbody>";
      t.innerHTML = head + body;
      if (onRender) onRender(t);
    }
    t.addEventListener("click", (e) => {
      const th = e.target.closest("th.sortable"); if (!th) return;
      const k = th.dataset.k;
      if (k === key) dir = -dir; else { key = k; dir = cols.find((c) => c.key === k).sort === "str" ? 1 : -1; }
      draw();
    });
    draw();
    return { el: t, setRows(r) { rows = r; draw(); }, redraw: draw };
  }
  // Edge shadow on a frozen first column only once its table has actually been scrolled sideways.
  document.addEventListener("scroll", (e) => {
    const w = e.target;
    if (w && w.classList && w.classList.contains("tbl-wrap")) w.classList.toggle("scrolled", w.scrollLeft > 2);
  }, true);
  const symCell = (v) => `<a class="sym" href="${tickerURL(v)}">${esc(v)}</a>`;

  // ------------------------------------------------------------------ small charts (SVG)
  function sparkline(values, { width = 160, height = 34, color = null, baseline = null } = {}) {
    const v = (values || []).filter(isNum);
    if (v.length < 2) return `<svg class="spark" viewBox="0 0 ${width} ${height}"></svg>`;
    const lo = Math.min(...v, baseline ?? Infinity), hi = Math.max(...v, baseline ?? -Infinity);
    const sx = (i) => (i / (v.length - 1)) * (width - 4) + 2;
    const sy = (y) => height - 3 - ((y - lo) / (hi - lo || 1)) * (height - 6);
    const d = v.map((y, i) => (i ? "L" : "M") + sx(i).toFixed(1) + "," + sy(y).toFixed(1)).join("");
    const col = color || (v[v.length - 1] >= (baseline ?? v[0]) ? "var(--up)" : "var(--down)");
    const base = baseline !== null ? `<line x1="2" x2="${width - 2}" y1="${sy(baseline).toFixed(1)}" y2="${sy(baseline).toFixed(1)}" stroke="var(--baseline)" stroke-width="1" stroke-dasharray="0"/>` : "";
    const area = `<path d="${d}L${sx(v.length - 1).toFixed(1)},${height}L${sx(0).toFixed(1)},${height}Z" fill="${col}" fill-opacity="0.10"/>`;
    return `<svg class="spark" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">${base}${area}<path d="${d}" fill="none" stroke="${col}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/></svg>`;
  }

  /** Diverging horizontal bars, symmetric around zero. rows: [{label, sub?, value, href?}] */
  function divBars(container, rows, { fmt = (x) => fmtPct(x), span = null } = {}) {
    const m = span || Math.max(0.5, ...rows.map((r) => Math.abs(r.value || 0)));
    container.innerHTML = `<div class="brows">${rows.map((r, i) => {
      const w = Math.min(50, (Math.abs(r.value || 0) / m) * 50);
      const lab = r.href ? `<a href="${r.href}" style="text-decoration:none">${esc(r.label)}</a>` : esc(r.label);
      return `<div class="brow" data-i="${i}" tabindex="0"><div class="lab" title="${esc(r.label)}">${lab}${r.sub ? ` <small>${esc(r.sub)}</small>` : ""}</div>
        <div class="track"><div class="zero"></div><div class="b ${r.value >= 0 ? "pos" : "neg"}" style="width:${w}%"></div></div>
        <div class="val">${fmt(r.value)}</div></div>`;
    }).join("")}</div>`;
  }

  // ------------------------------------------------------------------ squarified treemap
  function squarify(items, x, y, w, h) {
    // items: [{v, ...}] sorted desc by v; returns items with {x,y,w,h}
    const out = [];
    const total = items.reduce((s, d) => s + d.v, 0);
    if (!total || w <= 0 || h <= 0) return out;
    const scale = (w * h) / total;
    let rest = items.map((d) => ({ ...d, a: d.v * scale }));
    let X = x, Y = y, W = w, H = h;
    while (rest.length) {
      const short = Math.min(W, H);
      let row = [rest[0]], best = worst(row, short), i = 1;
      while (i < rest.length) {
        const cand = row.concat(rest[i]); const s = worst(cand, short);
        if (s > best) break;
        row = cand; best = s; i++;
      }
      const sum = row.reduce((s, d) => s + d.a, 0);
      if (W >= H) { // lay out a column on the left
        const cw = sum / H; let cy = Y;
        for (const d of row) { const ch = d.a / cw; out.push({ ...d, x: X, y: cy, w: cw, h: ch }); cy += ch; }
        X += cw; W -= cw;
      } else {
        const rh = sum / W; let cx = X;
        for (const d of row) { const cw2 = d.a / rh; out.push({ ...d, x: cx, y: Y, w: cw2, h: rh }); cx += cw2; }
        Y += rh; H -= rh;
      }
      rest = rest.slice(row.length);
    }
    return out;
    function worst(row, s) {
      const sum = row.reduce((a, d) => a + d.a, 0), mx = Math.max(...row.map((d) => d.a)), mn = Math.min(...row.map((d) => d.a));
      return Math.max((s * s * mx) / (sum * sum), (sum * sum) / (s * s * mn));
    }
  }

  function qs(name) { return new URLSearchParams(location.search).get(name); }

  window.N30 = {
    LIVE, DATA, APP, load, live, data, fkey, isNum, fmtNum, fmtPrice, fmtPct, fmtBig, fmtMoney, fmtX, dirClass, chgHTML, esc,
    liveQuote, timeET, ageMinutes, cssVar, divColor, washBg, showTip, moveTip, hideTip, topbar, footer, table, symCell, sparkline,
    divBars, squarify, qs, tickerURL, getUniverse, searchUniverse, pal: () => pal(),
  };
})();

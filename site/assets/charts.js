/* N30 Markets -- SVG charts: time-series (price / indexed compare / macro) and column charts.
   Specs follow the dataviz method: 2px lines, ~10% area wash, hairline recessive grid, one y-axis,
   crosshair + single tooltip listing every series, legend whenever there are 2+ series. */
(function () {
  "use strict";
  const N = window.N30;
  const NS = "http://www.w3.org/2000/svg";
  const SERIES = ["var(--s1)", "var(--s2)", "var(--s3)", "var(--s4)"];

  function el(tag, attrs = {}, parent) {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }

  function niceTicks(lo, hi, n = 5) {
    if (!(hi > lo)) { hi = lo + 1; lo = lo - 1; }
    const span = hi - lo, step0 = span / n, mag = Math.pow(10, Math.floor(Math.log10(step0)));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= n) || 10 * mag;
    const out = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(+v.toFixed(10));
    return out;
  }

  function dateTicks(t0, t1, width) {
    const days = (t1 - t0) / 864e5, out = [];
    const maxTicks = Math.max(2, Math.floor(width / 90));
    let unit, step;
    if (days <= 45) { unit = "d"; step = Math.ceil(days / maxTicks); }
    else if (days <= 800) { unit = "m"; step = Math.max(1, Math.ceil(days / 30 / maxTicks)); }
    else { unit = "y"; step = Math.max(1, Math.ceil(days / 365 / maxTicks)); }
    const d = new Date(t0);
    if (unit === "d") { d.setHours(0, 0, 0, 0); }
    else if (unit === "m") { d.setDate(1); d.setHours(0, 0, 0, 0); d.setMonth(d.getMonth() + 1); }
    else { d.setMonth(0, 1); d.setHours(0, 0, 0, 0); d.setFullYear(d.getFullYear() + 1); }
    if (unit === "m") { while (d.getMonth() % step) d.setMonth(d.getMonth() + 1); }
    if (unit === "y") { while (d.getFullYear() % step) d.setFullYear(d.getFullYear() + 1); }
    while (d.getTime() <= t1) {
      out.push({ t: d.getTime(), label: unit === "d" ? d.toLocaleDateString("en-US", { month: "short", day: "numeric" })
        : unit === "m" ? (d.getMonth() === 0 ? String(d.getFullYear()) : d.toLocaleDateString("en-US", { month: "short" }))
          : String(d.getFullYear()) });
      if (unit === "d") d.setDate(d.getDate() + step);
      else if (unit === "m") d.setMonth(d.getMonth() + step);
      else d.setFullYear(d.getFullYear() + step);
    }
    return out;
  }

  /**
   * Time-series chart.
   * series: [{name, t:[ms], v:[number|null], color?, dash?, area?, width?}]
   * opts: {height, yFmt, tipFmt, volume:{t,v}, baseline:number, zeroLine, legend:true|false, dateFmt}
   */
  function timeChart(container, series, opts = {}) {
    const H = opts.height || 300, volH = opts.volume ? 52 : 0;
    const M = { t: 10, r: 56, b: 24, l: 8 };
    container.textContent = "";
    container.style.position = "relative";
    const W = Math.max(280, container.clientWidth);
    const svg = el("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": opts.label || "chart" }, container);
    svg.style.display = "block"; svg.style.overflow = "visible";
    const live = series.filter((s) => s.t.length);
    if (!live.length) { container.innerHTML = '<p class="empty">No data for this range.</p>'; return; }
    let t0 = Infinity, t1 = -Infinity, lo = Infinity, hi = -Infinity;
    for (const s of live) {
      t0 = Math.min(t0, s.t[0]); t1 = Math.max(t1, s.t[s.t.length - 1]);
      for (const v of s.v) if (v !== null && isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
    }
    if (opts.baseline !== undefined && opts.baseline !== null) { lo = Math.min(lo, opts.baseline); hi = Math.max(hi, opts.baseline); }
    if (opts.zeroLine) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
    const pad = (hi - lo) * 0.06 || Math.abs(hi) * 0.05 || 1;
    lo -= pad; hi += pad;
    if (opts.floorZero && lo < 0 && Math.min(...live.flatMap((s) => s.v.filter((x) => x !== null))) >= 0) lo = 0;
    const plotB = H - M.b - volH;
    const x = (t) => M.l + ((t - t0) / (t1 - t0 || 1)) * (W - M.l - M.r);
    const y = (v) => M.t + (1 - (v - lo) / (hi - lo)) * (plotB - M.t);
    const yFmt = opts.yFmt || ((v) => N.fmtNum(v, Math.abs(hi - lo) < 10 ? 2 : 0));

    // grid + y labels (right side, like most financial charts)
    const g = el("g", {}, svg);
    for (const v of niceTicks(lo, hi, Math.max(3, Math.floor((plotB - M.t) / 55)))) {
      const yy = y(v);
      el("line", { x1: M.l, x2: W - M.r, y1: yy, y2: yy, stroke: "var(--gridline)", "stroke-width": 1 }, g);
      const tx = el("text", { x: W - M.r + 6, y: yy + 3.5, "font-size": 10.5, fill: "var(--ink-muted)", "font-family": "var(--mono)" }, g);
      tx.textContent = yFmt(v);
    }
    for (const tk of dateTicks(t0, t1, W)) {
      const xx = x(tk.t);
      if (xx < M.l + 10 || xx > W - M.r - 10) continue;
      el("line", { x1: xx, x2: xx, y1: plotB, y2: plotB + 4, stroke: "var(--baseline)" }, g);
      const tx = el("text", { x: xx, y: H - 6, "font-size": 10.5, fill: "var(--ink-muted)", "text-anchor": "middle", "font-family": "var(--mono)" }, g);
      tx.textContent = tk.label;
    }
    el("line", { x1: M.l, x2: W - M.r, y1: plotB, y2: plotB, stroke: "var(--baseline)" }, g);
    if (opts.baseline !== undefined && opts.baseline !== null) {
      el("line", { x1: M.l, x2: W - M.r, y1: y(opts.baseline), y2: y(opts.baseline), stroke: "var(--baseline)", "stroke-width": 1 }, g);
    }
    if (opts.zeroLine) el("line", { x1: M.l, x2: W - M.r, y1: y(0), y2: y(0), stroke: "var(--baseline)", "stroke-width": 1 }, g);
    if (opts.shade) { // e.g. recessions: [{t0, t1}]
      for (const sh of opts.shade) {
        const a = Math.max(t0, sh.t0), b = Math.min(t1, sh.t1);
        if (b > a) el("rect", { x: x(a), y: M.t, width: Math.max(1, x(b) - x(a)), height: plotB - M.t, fill: "var(--ink)", "fill-opacity": 0.06 }, g);
      }
    }

    // volume
    if (opts.volume && opts.volume.t.length) {
      const vt = opts.volume.t, vv = opts.volume.v;
      const vmax = Math.max(...vv.filter((q) => q)) || 1;
      const bw = Math.max(1, ((W - M.l - M.r) / vt.length) * 0.7);
      let d = "";
      for (let i = 0; i < vt.length; i++) {
        if (vt[i] < t0 || !vv[i]) continue;
        const h = (vv[i] / vmax) * (volH - 8), xx = x(vt[i]) - bw / 2;
        d += `M${xx.toFixed(1)},${(H - M.b).toFixed(1)}v${(-h).toFixed(1)}h${bw.toFixed(1)}v${h.toFixed(1)}z`;
      }
      el("path", { d, fill: "var(--ink-muted)", "fill-opacity": 0.35 }, svg);
    }

    // series
    live.forEach((s, si) => {
      const col = s.color || SERIES[si % 4];
      let d = "", started = false, first = null, last = null;
      for (let i = 0; i < s.t.length; i++) {
        const v = s.v[i];
        if (v === null || !isFinite(v)) { started = false; continue; }
        const px = x(s.t[i]).toFixed(1), py = y(v).toFixed(1);
        d += (started ? "L" : "M") + px + "," + py; started = true;
        if (!first) first = [px, py]; last = [px, py];
      }
      if (s.area && first) el("path", { d: d + `L${last[0]},${plotB}L${first[0]},${plotB}Z`, fill: col, "fill-opacity": 0.10 }, svg);
      el("path", { d, fill: "none", stroke: col, "stroke-width": s.width || 2, "stroke-linejoin": "round", "stroke-linecap": "round", "stroke-dasharray": s.dash || "" }, svg);
      if (last && !s.noDot) el("circle", { cx: last[0], cy: last[1], r: 4, fill: col, stroke: "var(--surface)", "stroke-width": 2 }, svg);
    });

    // legend for 2+ series
    if (live.length > 1 && opts.legend !== false) {
      const lg = document.createElement("div");
      lg.style.cssText = "display:flex;gap:14px;flex-wrap:wrap;font-size:12px;color:var(--ink-sec);margin:6px 0 0";
      live.forEach((s, si) => {
        const it = document.createElement("span"); it.style.cssText = "display:flex;align-items:center;gap:6px";
        const k = document.createElement("span");
        k.style.cssText = `width:14px;height:0;border-top:2px ${s.dash ? "dashed" : "solid"} ${s.color || SERIES[si % 4]};display:inline-block`;
        const tx = document.createElement("span"); tx.textContent = s.name;
        it.append(k, tx); lg.appendChild(it);
      });
      container.appendChild(lg);
    }

    // crosshair + tooltip
    const cross = el("line", { y1: M.t, y2: plotB, stroke: "var(--ink-muted)", "stroke-width": 1, visibility: "hidden" }, svg);
    const dots = live.map((s, si) => el("circle", { r: 4, fill: s.color || SERIES[si % 4], stroke: "var(--surface)", "stroke-width": 2, visibility: "hidden" }, svg));
    const hit = el("rect", { x: M.l, y: M.t, width: W - M.l - M.r, height: H - M.t - M.b, fill: "transparent", tabindex: 0 }, svg);
    const ref = live.reduce((a, b) => (b.t.length > a.t.length ? b : a));
    const tipFmt = opts.tipFmt || ((v) => yFmt(v));
    const dateFmt = opts.dateFmt || ((t) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }));
    function at(s, t) { // nearest index by binary search
      let a = 0, b = s.t.length - 1;
      while (b - a > 1) { const m = (a + b) >> 1; if (s.t[m] < t) a = m; else b = m; }
      return Math.abs(s.t[a] - t) <= Math.abs(s.t[b] - t) ? a : b;
    }
    function move(ev) {
      const r = svg.getBoundingClientRect();
      const px = (ev.clientX - r.left) * (W / r.width);
      const t = t0 + ((px - M.l) / (W - M.l - M.r)) * (t1 - t0);
      const i = at(ref, t), tt = ref.t[i];
      cross.setAttribute("x1", x(tt)); cross.setAttribute("x2", x(tt)); cross.setAttribute("visibility", "visible");
      const rows = [];
      live.forEach((s, si) => {
        const j = at(s, tt), v = s.v[j];
        if (v === null || v === undefined || Math.abs(s.t[j] - tt) > 10 * 864e5) { dots[si].setAttribute("visibility", "hidden"); return; }
        dots[si].setAttribute("cx", x(s.t[j])); dots[si].setAttribute("cy", y(v)); dots[si].setAttribute("visibility", "visible");
        rows.push({ value: tipFmt(v, s, j), label: live.length > 1 || opts.nameInTip ? s.name : "", color: live.length > 1 ? (s.color || SERIES[si % 4]) : null });
      });
      if (opts.volume && opts.volume.t.length) {
        const j = at(opts.volume, tt);
        if (opts.volume.v[j]) rows.push({ value: N.fmtBig(opts.volume.v[j]), label: "volume" });
      }
      N.showTip(ev, dateFmt(tt), rows);
    }
    function leave() { cross.setAttribute("visibility", "hidden"); dots.forEach((d) => d.setAttribute("visibility", "hidden")); N.hideTip(); }
    hit.addEventListener("pointermove", move);
    hit.addEventListener("pointerleave", leave);
    return { svg };
  }

  /**
   * Column chart. labels: [str], series: [{name, v:[...], color?}] (1-2 series grouped).
   * opts: {height, fmt, labelLast:true}
   */
  function columns(container, labels, series, opts = {}) {
    const H = opts.height || 220, M = { t: 18, r: 8, b: 22, l: 52 };
    container.textContent = "";
    const W = Math.max(260, container.clientWidth);
    const svg = el("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": opts.label || "column chart" }, container);
    svg.style.display = "block";
    const all = series.flatMap((s) => s.v).filter((v) => v !== null && isFinite(v));
    if (!all.length) { container.innerHTML = '<p class="empty">Not reported.</p>'; return; }
    let lo = Math.min(0, ...all), hi = Math.max(0, ...all);
    const ticks = niceTicks(lo, hi, 4); lo = Math.min(lo, ticks[0]); hi = Math.max(hi, ticks[ticks.length - 1]);
    const y = (v) => M.t + (1 - (v - lo) / (hi - lo || 1)) * (H - M.t - M.b);
    const fmt = opts.fmt || ((v) => N.fmtBig(v));
    for (const v of ticks) {
      el("line", { x1: M.l, x2: W - M.r, y1: y(v), y2: y(v), stroke: v === 0 ? "var(--baseline)" : "var(--gridline)" }, svg);
      const t = el("text", { x: M.l - 6, y: y(v) + 3.5, "text-anchor": "end", "font-size": 10.5, fill: "var(--ink-muted)", "font-family": "var(--mono)" }, svg);
      t.textContent = fmt(v);
    }
    const n = labels.length, band = (W - M.l - M.r) / n, k = series.length;
    const bw = Math.min(24, (band * 0.7) / k), gap = 2;
    const every = Math.ceil(n / Math.max(2, Math.floor((W - M.l) / 46)));
    labels.forEach((lab, i) => {
      const cx = M.l + band * (i + 0.5);
      if (i % every === 0 || i === n - 1) {
        const t = el("text", { x: cx, y: H - 6, "text-anchor": "middle", "font-size": 10.5, fill: "var(--ink-muted)", "font-family": "var(--mono)" }, svg);
        t.textContent = lab;
      }
      series.forEach((s, si) => {
        const v = s.v[i];
        if (v === null || v === undefined || !isFinite(v)) return;
        const x0 = cx - (k * bw + (k - 1) * gap) / 2 + si * (bw + gap);
        const y0 = y(0), y1 = y(v), h = Math.abs(y1 - y0), top = Math.min(y0, y1);
        const r = Math.min(4, h, bw / 2);
        const col = s.color || (opts.signColor ? (v >= 0 ? "var(--up)" : "var(--down)") : SERIES[si % 4]);
        // rounded data-end, square at the baseline
        const d = v >= 0
          ? `M${x0},${y0}V${top + r}Q${x0},${top} ${x0 + r},${top}H${x0 + bw - r}Q${x0 + bw},${top} ${x0 + bw},${top + r}V${y0}Z`
          : `M${x0},${y0}V${top + h - r}Q${x0},${top + h} ${x0 + r},${top + h}H${x0 + bw - r}Q${x0 + bw},${top + h} ${x0 + bw},${top + h - r}V${y0}Z`;
        el("path", { d, fill: col }, svg);
        const hit = el("rect", { x: cx - band / 2, y: M.t, width: band, height: H - M.t - M.b, fill: "transparent" }, svg);
        hit.addEventListener("pointermove", (ev) => N.showTip(ev, lab, series.map((ss, j) => ({ value: ss.v[i] === null || ss.v[i] === undefined ? "—" : fmt(ss.v[i]), label: k > 1 ? ss.name : "", color: k > 1 ? (ss.color || SERIES[j % 4]) : null }))));
        hit.addEventListener("pointerleave", N.hideTip);
      });
    });
    // label the latest value
    if (opts.labelLast !== false && k === 1) {
      const i = series[0].v.length - 1, v = series[0].v[i];
      if (v !== null && v !== undefined && isFinite(v)) {
        const cx = M.l + band * (i + 0.5);
        const t = el("text", { x: Math.min(cx, W - 20), y: v >= 0 ? y(v) - 5 : y(v) + 13, "text-anchor": "middle", "font-size": 11, "font-weight": 600, fill: "var(--ink)", "font-family": "var(--mono)" }, svg);
        t.textContent = fmt(v);
      }
    }
    if (k > 1) {
      const lg = document.createElement("div");
      lg.style.cssText = "display:flex;gap:14px;font-size:12px;color:var(--ink-sec);margin-top:4px";
      series.forEach((s, si) => {
        const it = document.createElement("span"); it.style.cssText = "display:flex;align-items:center;gap:6px";
        const sw = document.createElement("span"); sw.style.cssText = `width:10px;height:10px;border-radius:2px;background:${s.color || SERIES[si % 4]}`;
        const tx = document.createElement("span"); tx.textContent = s.name; it.append(sw, tx); lg.appendChild(it);
      });
      container.appendChild(lg);
    }
  }

  // ------------------------------------------------------------------ history loading
  const ymdToMs = (n) => Date.UTC(Math.floor(n / 10000), Math.floor((n % 10000) / 100) - 1, n % 100);
  /** Loads daily (3y) + weekly (all) history. Returns {daily:{t,c,v}, weekly:{t,c}, ev}. */
  /** opts.weekly: weekly file name (default w.json; indexes also have w_recent.json, ~11 years). */
  async function loadHistory(sym, opts = {}) {
    const k = N.fkey(sym), base = `h/${k}/`;
    // Latest year with daily files, published by the nightly build (ref/status.json "hy"); the calendar
    // year is only a fallback -- it's wrong between New Year's Day and the year's first session.
    const st = await N.data("ref/status.json").catch(() => null);
    const yr = (st && st.hy) || new Date().getFullYear();
    const files = [yr - 2, yr - 1, yr].map((y) => N.data(base + `d${y}.json`).catch(() => null));
    const [d0, d1, d2, w, ev] = await Promise.all([...files, (opts.weekly ? N.data(base + opts.weekly).catch(() => N.data(base + "w.json")) : N.data(base + "w.json")).catch(() => null), N.data(base + "ev.json").catch(() => null)]);
    const daily = { t: [], c: [], v: [] };
    for (const d of [d0, d1, d2]) if (d) { daily.t.push(...d.t.map(ymdToMs)); daily.c.push(...d.c); daily.v.push(...d.v); }
    const weekly = w ? { t: w.t.map(ymdToMs), c: w.c } : { t: [], c: [] };
    return { daily, weekly, ev: ev || { div: [], spl: [] }, ymdToMs };
  }
  /** Slice history for a range preset; uses daily up to 2Y, weekly beyond (with daily tail appended). */
  function sliceRange(h, range) {
    const now = h.daily.t.length ? h.daily.t[h.daily.t.length - 1] : Date.now();
    const back = { "1M": 31, "3M": 92, "6M": 183, "1Y": 366, "2Y": 731, "5Y": 1827, "10Y": 3653, "Max": 1e6 }[range];
    let start = range === "YTD" ? Date.UTC(new Date(now).getUTCFullYear(), 0, 1) - 864e5 * 4 : now - back * 864e5;
    const useDaily = range === "YTD" || back <= 731;
    if (useDaily && h.daily.t.length && h.daily.t[0] <= start + 7 * 864e5) {
      const i = h.daily.t.findIndex((t) => t >= start);
      return { t: h.daily.t.slice(i), c: h.daily.c.slice(i), v: h.daily.v.slice(i), daily: true };
    }
    const t = [], c = [];
    const lastW = h.weekly.t.length ? h.weekly.t[h.weekly.t.length - 1] : 0;
    for (let i = 0; i < h.weekly.t.length; i++) if (h.weekly.t[i] >= start) { t.push(h.weekly.t[i]); c.push(h.weekly.c[i]); }
    for (let i = 0; i < h.daily.t.length; i++) if (h.daily.t[i] > lastW && h.daily.t[i] >= start) { t.push(h.daily.t[i]); c.push(h.daily.c[i]); }
    if (!t.length && h.daily.t.length) return { t: h.daily.t.slice(), c: h.daily.c.slice(), v: h.daily.v.slice(), daily: true };
    return { t, c, v: null, daily: false };
  }
  function movingAvg(c, n) {
    const out = new Array(c.length).fill(null); let s = 0, k = 0;
    for (let i = 0; i < c.length; i++) {
      if (c[i] !== null) { s += c[i]; k++; }
      if (i >= n && c[i - n] !== null) { s -= c[i - n]; k--; }
      if (i >= n - 1 && k) out[i] = s / k;
    }
    return out;
  }

  window.N30C = { timeChart, columns, loadHistory, sliceRange, movingAvg, SERIES, ymdToMs };
})();

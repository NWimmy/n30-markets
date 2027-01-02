/* Stock screener: filters run client-side over /n30-markets/screener.json */
(async function () {
  "use strict";
  const N = window.N30;
  N.topbar("screener.html");
  N.footer();
  const $ = (id) => document.getElementById(id);

  // metric catalogue: key -> [label, unit, decimals]
  const M = {
    m: ["Market cap", "$", 1], p: ["Price", "$p", 2], pc: ["Change today", "%", 2],
    pe: ["P/E (TTM)", "x", 1], fpe: ["Forward P/E", "x", 1], peg: ["PEG ratio", "x", 2], ps: ["Price / sales", "x", 1],
    pb: ["Price / book", "x", 1], evebitda: ["EV / EBITDA", "x", 1], fcfy: ["FCF yield", "%", 2],
    dy: ["Dividend yield", "%", 2], payout: ["Payout ratio", "%", 0], dstreak: ["Years of dividend increases", "n", 0],
    revg: ["Revenue growth (latest qtr y/y)", "%", 1], rev5: ["Revenue CAGR 5y", "%", 1], eps5: ["EPS CAGR 5y", "%", 1],
    gm: ["Gross margin", "%", 1], om: ["Operating margin", "%", 1], nm: ["Net margin", "%", 1],
    roe: ["Return on equity", "%", 1], roic: ["Return on invested capital", "%", 1],
    de: ["Debt / equity", "x", 2], ndebitda: ["Net debt / EBITDA", "x", 1], cr: ["Current ratio", "x", 2],
    beta: ["Beta (1y)", "n", 2], vol: ["Volatility (1y)", "%", 1],
    w1: ["Return 1W", "%", 1], m1: ["Return 1M", "%", 1], m3: ["Return 3M", "%", 1], ytd: ["Return YTD", "%", 1],
    y1: ["Return 1Y", "%", 1], y5: ["Return 5Y", "%", 1], off52: ["Below 52-week high", "%", 1], rsi: ["RSI (14-day)", "n", 0],
    short: ["Short % of float", "%", 1], inst: ["Institutional ownership", "%", 0], tgtup: ["Upside to analyst target", "%", 1],
    recm: ["Analyst rating (1 = strong buy)", "n", 1], f: ["Piotroski F-score", "n", 0], z: ["Altman Z-score", "n", 2],
    moat: ["Moat indicators score", "n", 0], adv: ["Avg daily $ volume", "$", 1],
  };
  const fmtM = (k, v) => {
    if (!N.isNum(v)) return "—";
    const [, u, d] = M[k];
    if (u === "$") return N.fmtMoney(v, d);
    if (u === "$p") return N.fmtPrice(v);
    if (u === "%") return v.toFixed(d) + "%";
    if (u === "x") return v.toFixed(d) + "x";
    return v.toFixed(d);
  };
  const COLSETS = {
    Overview: ["m", "p", "pc", "pe", "dy", "y1", "moat"],
    Valuation: ["m", "pe", "fpe", "peg", "ps", "pb", "evebitda", "fcfy"],
    Profitability: ["m", "gm", "om", "nm", "roe", "roic", "f"],
    Growth: ["m", "revg", "rev5", "eps5", "y1", "y5"],
    Dividends: ["m", "dy", "payout", "dstreak", "fcfy", "de"],
    Performance: ["pc", "w1", "m1", "m3", "ytd", "y1", "y5", "off52"],
    Risk: ["m", "beta", "vol", "de", "ndebitda", "cr", "z", "short"],
    Analysts: ["m", "p", "tgtup", "recm", "inst", "short"],
  };
  const PRESETS = [
    ["Quality compounders", { cap: 2e9, f: [["moat", 75, null], ["roic", 15, null], ["rev5", 5, null]] }],
    ["Dividend growers", { cap: 2e9, f: [["dstreak", 10, null], ["dy", 1.5, null], ["payout", null, 75]] }],
    ["High yield, covered", { cap: 1e9, f: [["dy", 4, null], ["payout", null, 90], ["fcfy", 5, null]] }],
    ["Cheap & profitable", { cap: 1e9, f: [["pe", 0.01, 15], ["fcfy", 6, null], ["f", 6, null]] }],
    ["Momentum leaders", { cap: 2e9, f: [["y1", 30, null], ["m3", 5, null], ["off52", -5, null]] }],
    ["Near 52-week lows", { cap: 10e9, f: [["off52", null, -30]] }],
    ["Fortress balance sheets", { cap: 2e9, f: [["ndebitda", null, 0.5], ["cr", 1.5, null], ["z", 3, null]] }],
    ["Heavily shorted", { cap: 300e6, f: [["short", 15, null]] }],
    ["Analyst favorites", { cap: 10e9, f: [["recm", null, 1.8], ["tgtup", 15, null]] }],
  ];

  // Two-stage load: screener_core.json (the default Overview view, ~1/5 the size) first; the full
  // screener.json only once a filter, another column set, a sort on a non-core column or the CSV
  // download needs it. Keep CORE_KEYS in step with SCREEN_CORE in pipeline/nightly.py.
  const CORE_KEYS = new Set(["s", "n", "sec", "ind", "m", "p", "pc", "pe", "dy", "y1", "moat", "idx"]);
  let state = { sec: "", cap: 0, idx: "", txt: "", f: [], cs: "Overview", sort: "m", dir: -1 };
  try { if (location.hash.length > 1) state = Object.assign(state, JSON.parse(decodeURIComponent(location.hash.slice(1)))); } catch (e) { /* ignore */ }
  let isFull = false, fullP = null;
  const needFull = () => state.cs !== "Overview" || state.f.length > 0 || !CORE_KEYS.has(state.sort);

  let raw, cols, rows = [], quotes = null;
  try {
    const wantFull = needFull();
    [raw, quotes] = await Promise.all([
      wantFull ? N.data("screener.json") : N.data("screener_core.json").catch(() => N.data("screener.json")),
      N.live("quotes_stk.json").catch(() => N.live("quotes.json")).catch(() => null)]);
    isFull = raw.cols.length > CORE_KEYS.size;
  } catch (e) {
    $("results").innerHTML = `<p class="empty">Screener data isn't available yet (${N.esc(e.message)}).</p>`; return;
  }
  rows = buildRows(raw);
  function loadFull() {
    if (!fullP) fullP = N.data("screener.json").then((j) => { raw = j; rows = buildRows(j); isFull = true; });
    return fullP;
  }
  function buildRows(raw) {
  cols = raw.cols;
  return raw.rows.map((a) => {
    const o = {}; cols.forEach((c, i) => (o[c] = a[i]));
    const q = quotes && quotes.q[o.s];
    if (q) { // refresh price-based fields with the intraday quote
      const ratio = o.p && q[0] ? q[0] / o.p : 1;
      o.pc = q[1];
      for (const k of ["w1", "m1", "m3", "ytd", "y1", "y5"]) if (N.isNum(o[k])) o[k] = ((1 + o[k] / 100) * ratio - 1) * 100;
      if (N.isNum(o.off52)) o.off52 = Math.min(0, ((1 + o.off52 / 100) * ratio - 1) * 100);
      for (const k of ["pe", "ps", "pb", "fpe"]) if (N.isNum(o[k])) o[k] *= ratio;
      for (const k of ["dy", "fcfy"]) if (N.isNum(o[k])) o[k] /= ratio;
      o.p = q[0]; if (q[3]) o.m = q[3] * 1e9;
    }
    o.txt = `${o.s} ${o.n || ""} ${o.ind || ""}`.toLowerCase();
    return o;
  });
  }
  $("meta").innerHTML = `<span>${N.fmtNum(rows.length, 0)} stocks</span><span>Fundamentals built ${N.timeET(raw.asof)}</span>${quotes ? `<span>Prices ${N.timeET(quotes.asof)}</span>` : ""}`;
  const secs = [...new Set(rows.map((r) => r.sec).filter(Boolean))].sort();
  $("f-sector").insertAdjacentHTML("beforeend", secs.map((s) => `<option>${N.esc(s)}</option>`).join(""));

  // ------------------------------------------------------------------ state (mirrored to the URL hash)
  let limit = 100;

  const filtersEl = $("filters");
  function metricSelect(sel) {
    return `<select class="fm">${Object.entries(M).map(([k, [l]]) => `<option value="${k}" ${k === sel ? "selected" : ""}>${N.esc(l)}</option>`).join("")}</select>`;
  }
  function renderFilters() {
    filtersEl.innerHTML = state.f.map((f, i) => `<div class="frow" data-i="${i}">${metricSelect(f[0])}
      <input class="f fmin" type="number" step="any" placeholder="min" value="${f[1] ?? ""}"><input class="f fmax" type="number" step="any" placeholder="max" value="${f[2] ?? ""}">
      <button class="x" title="Remove filter" aria-label="Remove filter">×</button></div>`).join("");
  }
  filtersEl.addEventListener("input", (e) => {
    const r = e.target.closest(".frow"); if (!r) return;
    const i = +r.dataset.i, num = (v) => (v === "" ? null : +v);
    state.f[i] = [r.querySelector(".fm").value, num(r.querySelector(".fmin").value), num(r.querySelector(".fmax").value)];
    limit = 100; run();
  });
  filtersEl.addEventListener("click", (e) => {
    if (!e.target.classList.contains("x")) return;
    state.f.splice(+e.target.closest(".frow").dataset.i, 1); renderFilters(); run();
  });
  $("add").onclick = () => { state.f.push(["pe", null, null]); renderFilters(); };
  $("clear").onclick = () => { state = Object.assign(state, { sec: "", cap: 0, idx: "", txt: "", f: [] }); syncInputs(); renderFilters(); run(); };
  for (const [id, key] of [["f-sector", "sec"], ["f-cap", "cap"], ["f-index", "idx"]]) $(id).addEventListener("change", (e) => { state[key] = key === "cap" ? +e.target.value : e.target.value; limit = 100; run(); });
  $("f-text").addEventListener("input", (e) => { state.txt = e.target.value; limit = 100; run(); });
  function syncInputs() { $("f-sector").value = state.sec; $("f-cap").value = String(state.cap); $("f-index").value = state.idx; $("f-text").value = state.txt; }

  $("presets").innerHTML = PRESETS.map(([n], i) => `<button class="chip" data-i="${i}">${N.esc(n)}</button>`).join("");
  $("presets").addEventListener("click", (e) => {
    const b = e.target.closest(".chip"); if (!b) return;
    const [, p] = PRESETS[+b.dataset.i];
    state = Object.assign(state, { sec: "", idx: "", txt: "", cap: p.cap, f: p.f.map((x) => x.slice()) });
    document.querySelectorAll("#presets .chip").forEach((c) => c.classList.toggle("on", c === b));
    const first = p.f[0][0]; state.sort = first; state.dir = (p.f[0][2] !== null && p.f[0][1] === null) ? 1 : -1;
    syncInputs(); renderFilters(); limit = 100; run();
  });
  $("colsets").innerHTML = Object.keys(COLSETS).map((c) => `<button data-v="${c}" class="${c === state.cs ? "on" : ""}">${c}</button>`).join("");
  $("colsets").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    state.cs = b.dataset.v; document.querySelectorAll("#colsets button").forEach((x) => x.classList.toggle("on", x === b)); run();
  });
  $("more").onclick = () => { limit += 200; run(); };

  let current = [];
  function run() {
    if (!isFull && needFull()) {
      $("count").textContent = "Loading all metrics…";
      loadFull().then(run, () => { $("count").textContent = "Couldn't load the full metric set"; });
      return;
    }
    const t = state.txt.trim().toLowerCase();
    current = rows.filter((r) => {
      if (state.sec && r.sec !== state.sec) return false;
      if (state.cap && !(r.m >= state.cap)) return false;
      if (state.idx && r.idx !== state.idx) return false;
      if (t && !r.txt.includes(t)) return false;
      for (const [k, lo, hi] of state.f) {
        const v = r[k];
        if (lo === null && hi === null) continue;
        if (!N.isNum(v)) return false;
        if (lo !== null && v < lo) return false;
        if (hi !== null && v > hi) return false;
      }
      return true;
    });
    $("count").textContent = `${N.fmtNum(current.length, 0)} match${current.length === 1 ? "" : "es"}`;
    const filterKeys = state.f.map((f) => f[0]).filter((k) => !COLSETS[state.cs].includes(k));
    const keys = [...COLSETS[state.cs], ...new Set(filterKeys)];
    const tcols = [
      { key: "s", label: "Ticker", cls: "l sym", fmt: N.symCell, sort: "str" },
      { key: "n", label: "Company", cls: "l name", sort: "str", fmt: (v) => N.esc(v) },
      { key: "sec", label: "Sector", cls: "l name hide-sm", sort: "str", fmt: (v) => N.esc(v || "—") },
      ...keys.map((k) => ({ key: k, label: M[k][0].replace(/ \(.*\)/, ""), title: M[k][0], fmt: (v) => (k === "pc" ? N.chgHTML(v) : fmtM(k, v)),
        wash: ["pc", "w1", "m1", "m3", "ytd", "y1"].includes(k) ? { pc: 3, w1: 6, m1: 12, m3: 20, ytd: 30, y1: 40 }[k] : null })),
    ];
    if (!tcols.some((c) => c.key === state.sort)) { state.sort = "m"; state.dir = -1; }
    const tbl = N.table($("results"), tcols, current, { sortKey: state.sort, sortDir: state.dir, limit,
      onRender: (el) => { const th = el.querySelector("th.sorted"); if (th) { state.sort = th.dataset.k; state.dir = th.classList.contains("asc") ? 1 : -1; saveHash(); if (!isFull && needFull()) run(); } } });
    $("more").style.display = current.length > limit ? "inline-block" : "none";
    saveHash();
  }
  function saveHash() { history.replaceState(null, "", "#" + encodeURIComponent(JSON.stringify(state))); }

  $("csv").onclick = async () => {
    if (!isFull) { await loadFull(); run(); }
    const keys = ["s", "n", "sec", "ind", ...Object.keys(M)];
    const esc = (v) => (v === null || v === undefined ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    const lines = [keys.join(","), ...current.map((r) => keys.map((k) => esc(N.isNum(r[k]) ? +r[k].toFixed(4) : r[k])).join(","))];
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
    a.download = "n30-screener.csv"; a.click();
  };

  syncInputs(); renderFilters(); run();
})();

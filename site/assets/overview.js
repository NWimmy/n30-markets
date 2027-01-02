/* Markets overview page. Reads /n30-live/snapshot.json (intraday) and a few nightly reference files. */
(function () {
  "use strict";
  const N = window.N30;
  N.topbar("index.html");
  N.footer();
  const $ = (id) => document.getElementById(id);

  const perfCols = (nameLabel = "Name", withSym = true) => [
    ...(withSym ? [{ key: "s", label: "Ticker", cls: "l sym", fmt: N.symCell, sort: "str" }] : []),
    { key: "n", label: nameLabel, cls: "l name", sort: "str", fmt: (v) => N.esc(v) },
    { key: "p", label: "Price", fmt: N.fmtPrice, cls: "hide-sm" },
    { key: "pc", label: "1D", fmt: (v) => N.fmtPct(v), wash: 2 },
    { key: "w1", label: "1W", fmt: (v) => N.fmtPct(v, 1), wash: 4 },
    { key: "m1", label: "1M", fmt: (v) => N.fmtPct(v, 1), wash: 8 },
    { key: "m3", label: "3M", fmt: (v) => N.fmtPct(v, 1), wash: 15, cls: "hide-sm" },
    { key: "ytd", label: "YTD", fmt: (v) => N.fmtPct(v, 1), wash: 25 },
    { key: "y1", label: "1Y", fmt: (v) => N.fmtPct(v, 1), wash: 25, cls: "hide-sm" },
  ];
  const smallCols = [
    { key: "s", label: "Ticker", cls: "l sym", fmt: N.symCell, sort: "str" },
    { key: "n", label: "Name", cls: "l name", sort: "str", fmt: (v) => N.esc(v) },
    { key: "pc", label: "1D", fmt: (v) => N.fmtPct(v), wash: 2 },
    { key: "ytd", label: "YTD", fmt: (v) => N.fmtPct(v, 1), wash: 25 },
  ];

  let snap;
  N.live("snapshot.json").then((s) => { snap = s; render(); }).catch((e) => {
    $("summary").textContent = "The intraday snapshot isn't available right now (" + e.message + ").";
  });
  N.data("ref/earnings.json").then(renderEarnings).catch(() => {});
  N.live("news.json").then(renderNews).catch(() => {});

  function render() {
    // ---- header
    const spx = snap.tiles.find((t) => t.s === "^GSPC");
    const b = snap.breadth;
    const lead = snap.sectors.slice().sort((a, c) => c.pc - a.pc);
    const open = snap.status === "Market Open";
    const verb = (x) => (x > 0 ? "rose" : x < 0 ? "fell" : "was flat");
    $("headline").textContent = open ? "Markets today" : "How markets closed";
    $("summary").innerHTML = spx ? `The <b>S&amp;P 500 ${verb(spx.pc)} ${N.fmtPct(Math.abs(spx.pc), 2, false)}</b>${open ? " so far" : ""}.
      ${N.fmtNum(b.adv, 0)} stocks rose and ${N.fmtNum(b.dec, 0)} fell.
      <b>${N.esc(lead[0].n)}</b> led the sectors (${N.fmtPct(lead[0].pc)}) and <b>${N.esc(lead[lead.length - 1].n)}</b> lagged (${N.fmtPct(lead[lead.length - 1].pc)}).` : "";
    const age = N.ageMinutes(snap.asof);
    $("meta").innerHTML = `<span><span class="status-dot ${open ? "open" : ""}"></span>${N.esc(snap.status || "—")}</span>
      <span>Updated ${N.timeET(snap.asof)}</span><span>Session ${N.esc(snap.trade_date)}</span>
      ${open && age > 45 ? `<span class="stale">Last update was ${Math.round(age)} minutes ago</span>` : ""}`;

    // ---- US tiles
    $("us-tiles").innerHTML = snap.tiles.filter((t) => t.g === "US").map(tileHTML).join("");

    // ---- other markets
    const groups = ["Futures", "Rates", "Currencies", "Commodities", "Crypto", "Global"];
    const tabs = $("mkt-tabs");
    tabs.innerHTML = groups.map((g, i) => `<button data-v="${g}" class="${i ? "" : "on"}">${g}</button>`).join("");
    const drawMkt = (g) => {
      const rows = snap.tiles.filter((t) => t.g === g);
      N.table($("mkt-table"), [
        { key: "n", label: "Market", cls: "l name", sort: "str", fmt: (v) => N.esc(v) },
        { key: "p", label: "Last", fmt: (v, r) => (r.k === "rate" ? N.fmtNum(v, 3) + "%" : N.fmtPrice(v)) },
        { key: "pc", label: "Change", get: (r) => (r.k === "rate" ? (r.p - r.pv) * 100 : r.pc),
          fmt: (v, r) => (r.k === "rate" ? N.chgHTML(v, 1, " bp") : N.chgHTML(v)) },
        { key: "spark", label: "Session", nosort: true, cls: "hide-sm", fmt: (v, r) => `<span style="display:inline-block;width:130px">${N.sparkline(v, { width: 130, height: 22, baseline: r.pv })}</span>` },
        { key: "r1m", label: "1M", fmt: (v) => N.fmtPct(v, 1), wash: 8 },
        { key: "rytd", label: "YTD", fmt: (v) => N.fmtPct(v, 1), wash: 25 },
      ], rows);
    };
    segWire(tabs, drawMkt);
    drawMkt(groups[0]);

    // ---- heatmap
    drawTreemap();
    let rt; addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(drawTreemap, 150); });
    document.addEventListener("themechange", drawTreemap);
    const heatRows = snap.heatmap.flatMap((g) => g.stocks.flatMap((s) => [{ s: s[0], sec: g.sec, m: s[1], pc: s[2] },
      ...(s[3] || []).map(([a, pc]) => ({ s: a, sec: g.sec, m: s[1], pc }))]));
    N.table($("heat-table"), [
      { key: "s", label: "Ticker", cls: "l sym", fmt: N.symCell, sort: "str" },
      { key: "sec", label: "Sector", cls: "l name", sort: "str", fmt: (v) => N.esc(v) },
      { key: "m", label: "Mkt cap", fmt: (v) => N.fmtMoney(v * 1e9) },
      { key: "pc", label: "1D", fmt: (v) => N.fmtPct(v), wash: 3 },
    ], heatRows, { sortKey: "m" });

    // ---- sectors
    N.table($("sector-table"), perfCols("Sector"), snap.sectors, { sortKey: "pc" });

    // ---- breadth
    const tot = b.adv + b.dec + b.unch;
    const pct = (x) => (x / tot) * 100;
    const vtot = b.upv + b.dnv;
    $("breadth").innerHTML = `
      <div style="font-size:12px;color:var(--ink-sec)">Advancing vs declining stocks</div>
      <div class="segbar" role="img" aria-label="${b.adv} advancing, ${b.unch} unchanged, ${b.dec} declining">
        <div class="a" style="flex:${pct(b.adv)}">${pct(b.adv) > 12 ? N.fmtNum(b.adv, 0) : ""}</div>
        <div class="u" style="flex:${Math.max(pct(b.unch), 0.5)}"></div>
        <div class="d" style="flex:${pct(b.dec)}">${pct(b.dec) > 12 ? N.fmtNum(b.dec, 0) : ""}</div></div>
      <div style="display:flex;justify-content:space-between;font-size:11.5px;color:var(--ink-sec);font-family:var(--mono)"><span>${N.fmtNum(b.adv, 0)} up</span><span>${N.fmtNum(b.unch, 0)} flat</span><span>${N.fmtNum(b.dec, 0)} down</span></div>
      <div style="font-size:12px;color:var(--ink-sec);margin-top:14px">Volume in rising vs falling stocks</div>
      <div class="segbar" role="img" aria-label="up volume ${N.fmtBig(b.upv)}, down volume ${N.fmtBig(b.dnv)}">
        <div class="a" style="flex:${b.upv}">${b.upv / vtot > 0.15 ? N.fmtBig(b.upv) : ""}</div>
        <div class="d" style="flex:${b.dnv}">${b.dnv / vtot > 0.15 ? N.fmtBig(b.dnv) : ""}</div></div>
      <div class="kv">
        ${meterKV("Above 50-day avg", b.pct50)}
        ${meterKV("Above 200-day avg", b.pct200)}
        <div><div class="k">New 52-wk highs</div><div class="v">${b.hi ?? "—"}</div></div>
        <div><div class="k">New 52-wk lows</div><div class="v">${b.lo ?? "—"}</div></div>
      </div>
      ${b.pct50 === null ? '<p style="font-size:11.5px;color:var(--ink-muted);margin:10px 0 0">Moving-average and 52-week stats appear after the first nightly price-history run.</p>' : ""}`;

    // ---- industries
    const drawInd = (v) => {
      if (v === "etf") {
        $("ind-sub").textContent = "Industry ETFs. Shows how each group has trended over time, not just today.";
        N.table($("ind-body"), [
          ...perfCols("Industry").slice(0, 2),
          { key: "sec", label: "Sector", cls: "l name hide-sm", sort: "str", fmt: (x) => N.esc(x) },
          ...perfCols("Industry").slice(2),
        ], snap.industries, { sortKey: "pc" });
      } else {
        $("ind-sub").textContent = "Today's change by GICS sub-industry, weighted by market cap, across S&P 500, 400 and 600 members. Showing the 12 best and 12 worst (3+ members each).";
        const s = snap.subind;
        const rows = s.slice(0, 12).concat(s.slice(-12)).map((r) => ({ label: r.n, sub: r.sec, value: r.pc }));
        N.divBars($("ind-body"), rows);
      }
    };
    segWire($("ind-tabs"), drawInd);
    drawInd("etf");

    // ---- movers
    let mv = "gain", size = "large";
    const drawMov = () => {
      const key = mv === "active" ? "active" : size === "all" ? mv + "_all" : mv;
      N.table($("movers"), [
        { key: "s", label: "Ticker", cls: "l sym", fmt: N.symCell, sort: "str" },
        { key: "n", label: "Company", cls: "l name", sort: "str", fmt: (v) => N.esc(v) },
        { key: "p", label: "Price", fmt: N.fmtPrice },
        { key: "pc", label: "1D", fmt: (v) => N.chgHTML(v) },
        { key: "v", label: "Volume", fmt: (v) => N.fmtBig(v), cls: "hide-sm" },
        { key: "m", label: "Mkt cap", fmt: (v) => N.fmtMoney(v) },
      ], snap.movers[key], { sortKey: mv === "active" ? null : "pc", sortDir: mv === "lose" ? 1 : -1 });
      $("mov-size").style.visibility = mv === "active" ? "hidden" : "visible";
    };
    segWire($("mov-tabs"), (v) => { mv = v; drawMov(); });
    segWire($("mov-size"), (v) => { size = v; drawMov(); });
    drawMov();

    // ---- small ETF groups
    N.table($("style-table"), smallCols, snap.styles);
    N.table($("asset-table"), smallCols, snap.assets);
    N.table($("country-table"), smallCols, snap.countries, { sortKey: "pc" });
  }

  function meterKV(label, v) {
    return `<div><div class="k">${label}</div><div class="v">${v === null || v === undefined ? "—" : v.toFixed(0) + "%"}</div>
      ${v === null || v === undefined ? "" : `<div class="meter"><i style="width:${v}%"></i></div>`}</div>`;
  }

  function tileHTML(t) {
    const val = t.k === "rate" ? N.fmtNum(t.p, 3) + "%" : N.fmtPrice(t.p);
    const chg = t.k === "rate" ? N.chgHTML((t.p - t.pv) * 100, 1, " bp") : N.chgHTML(t.pc);
    const abs = t.k === "rate" ? "" : `<span style="color:var(--ink-muted)"> ${(t.p - t.pv >= 0 ? "+" : "") + N.fmtNum(t.p - t.pv, 2)}</span>`;
    return `<div class="tile" title="${N.esc(t.n)} (${N.esc(t.s)})"><div class="lbl">${N.esc(t.n)}</div><div class="val">${val}</div>
      <div class="chg">${chg}${abs}</div>${N.sparkline(t.spark, { baseline: t.pv })}</div>`;
  }

  function segWire(seg, fn) {
    seg.addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      seg.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
      fn(b.dataset.v);
    });
  }

  // ---------------------------------------------------------------- treemap
  let tmArmed = null;
  document.addEventListener("pointerdown", (ev) => {
    if (tmArmed && !tmArmed.contains(ev.target)) { tmArmed = null; N.hideTip(); }
  });
  function drawTreemap() {
    if (!snap) return;
    const el = $("treemap");
    const W = el.clientWidth, H = el.clientHeight;
    el.textContent = "";
    const secs = snap.heatmap.map((g) => ({ ...g, v: g.stocks.reduce((s, r) => s + r[1], 0) }));
    const placed = N.squarify(secs.sort((a, b) => b.v - a.v), 0, 0, W, H);
    const GAP = 2, HEAD = 16;
    const frag = document.createDocumentFragment();
    for (const s of placed) {
      const box = document.createElement("div");
      box.className = "tm-sec";
      Object.assign(box.style, { left: s.x + "px", top: s.y + "px", width: s.w + "px", height: s.h + "px" });
      const head = s.h > 60 && s.w > 50 ? HEAD : 0;
      if (head) {
        const lab = document.createElement("div"); lab.className = "tm-sec-label";
        lab.textContent = s.sec; box.appendChild(lab);
      }
      const cells = N.squarify(s.stocks.map((r) => ({ s: r[0], v: r[1], pc: r[2], alt: r[3] || [] })), GAP / 2, head + GAP / 2, s.w - GAP, s.h - head - GAP);
      for (const c of cells) {
        const a = document.createElement("a");
        a.className = "tm-cell"; a.href = N.tickerURL(c.s);
        const col = N.divColor(c.pc, 3);
        Object.assign(a.style, { left: c.x + GAP / 2 + "px", top: c.y + GAP / 2 + "px", width: Math.max(0, c.w - GAP) + "px", height: Math.max(0, c.h - GAP) + "px", background: col.bg, color: col.fg });
        // Several share classes of one company share a tile (see snapshot.py); label it with all of them.
        const label = [c.s, ...c.alt.map((x) => x[0])].join(" · ");
        a.setAttribute("aria-label", `${label} ${N.fmtPct(c.pc)}`);
        if (c.w > 34 && c.h > 20) {
          const big = c.w > 90 && c.h > 50;
          const t = document.createElement("span"); t.className = "t"; t.textContent = c.alt.length && c.w > 70 ? label : c.s; if (big) t.style.fontSize = Math.min(20, c.w / 6) + "px";
          a.appendChild(t);
          if (c.h > 32 && c.w > 44) { const v = document.createElement("span"); v.className = "v"; v.textContent = N.fmtPct(c.pc); if (big) v.style.fontSize = "12px"; a.appendChild(v); }
        }
        const rows = [{ value: N.fmtPct(c.pc), label: c.alt.length ? `${c.s} today` : "today", big: true },
          ...c.alt.map(([x, pc]) => ({ value: N.fmtPct(pc), label: `${x} today` })),
          { value: N.fmtMoney(c.v * 1e9), label: c.alt.length ? "company market cap (all classes)" : "market cap" }];
        const show = (ev) => N.showTip(ev, `${label} · ${s.sec}`, rows);
        a.addEventListener("pointermove", (ev) => { if (ev.pointerType === "mouse") show(ev); });
        a.addEventListener("focus", show);
        a.addEventListener("pointerleave", (ev) => { if (ev.pointerType === "mouse") N.hideTip(); });
        a.addEventListener("blur", N.hideTip);
        // Touch: there's no hover, so the first tap shows the details and a second tap opens the stock.
        a.addEventListener("pointerdown", (ev) => { a._touch = ev.pointerType !== "mouse"; });
        a.addEventListener("click", (ev) => {
          if (!a._touch || tmArmed === a) return;
          ev.preventDefault();
          tmArmed = a;
          N.showTip(ev, `${label} · ${s.sec}`, [...rows, { value: "Tap again to open", label: "" }]);
        });
        box.appendChild(a);
      }
      frag.appendChild(box);
    }
    el.appendChild(frag);
    const stops = [-3, -1.5, 0, 1.5, 3].map((x) => N.divColor(x, 3).bg);
    $("heat-legend").innerHTML = `<span>−3%</span><span class="bar" style="background:linear-gradient(90deg,${stops.join(",")})"></span><span>+3%</span>`;
  }

  // ---------------------------------------------------------------- earnings & news
  function renderEarnings(j) {
    const rows = (j.rows || []).filter((r) => (r.m || 0) >= 2e9).slice(0, 40);
    if (!rows.length) return;
    N.table($("earnings"), [
      { key: "s", label: "Ticker", cls: "l sym", fmt: N.symCell, sort: "str" },
      { key: "n", label: "Company", cls: "l name", sort: "str", fmt: (v) => N.esc(v) },
      { key: "d", label: "Date", cls: "l", sort: "str", fmt: (v, r) => `${N.esc(v.slice(5))} <span class="pill">${r.t === "time-pre-market" ? "pre" : r.t === "time-after-hours" ? "post" : "—"}</span>` },
      { key: "m", label: "Mkt cap", fmt: (v) => N.fmtMoney(v) },
      { key: "eps", label: "EPS est.", fmt: (v) => (N.isNum(v) ? "$" + v.toFixed(2) : "—"), cls: "hide-sm" },
    ], rows, { sortKey: "d", sortDir: 1 });
  }
  function renderNews(j) {
    const items = (j.market || []).slice(0, 12);
    if (!items.length) return;
    const ul = document.createElement("ul"); ul.className = "news";
    for (const it of items) {
      const li = document.createElement("li");
      const a = document.createElement("a"); a.href = it.u; a.target = "_blank"; a.rel = "noopener"; a.textContent = it.t;
      const s = document.createElement("div"); s.className = "src"; s.textContent = (it.src ? it.src + " · " : "") + (it.d ? N.timeET(it.d) : "");
      li.append(a, s); ul.appendChild(li);
    }
    $("headlines").textContent = ""; $("headlines").appendChild(ul);
  }
})();

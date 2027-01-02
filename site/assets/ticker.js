/* Ticker deep-dive page: ticker.html?t=SYMBOL */
(async function () {
  "use strict";
  const N = window.N30, C = window.N30C;
  N.topbar("");
  N.footer();
  const $ = (id) => document.getElementById(id);
  const sym = (N.qs("t") || "").trim().toUpperCase().replace(/-/g, ".").replace(/\//g, ".");
  if (!sym) { $("tk-name").textContent = "Search for a ticker above"; return; }
  document.title = sym + " · N30 Markets";
  const k = N.fkey(sym);
  const opt = (p) => p.catch(() => null);
  // The summary file (s/) says which other files exist ("has"), so an ETF never asks for SEC
  // financials and small caps never ask for news that was never fetched. Without it (unknown
  // symbol, older data) every file is tried.
  const sP = opt(N.data(`s/${k}.json`));
  const want = (key) => sP.then((S) => (!S || !S.has || S.has[key] ? opt(N.data(`${key}/${k}.json`)) : null));
  const [quotes, S, I, F, NW, H, SPX, snap] = await Promise.all([
    N.liveQuote(sym), sP, want("i"), want("f"), want("n"),
    opt(C.loadHistory(sym)), opt(C.loadHistory("^GSPC", { weekly: "w_recent.json" })), opt(N.live("snapshot.json")),
  ]);
  const q = quotes && quotes.q;
  const row = (S && S.row) || {};
  // Valuation fields: the nightly row is refreshed for every stock from batch quotes, the per-company
  // record (I) only when its rotation comes round -- prefer the row, fall back to I.
  const V = (k) => (row[k] !== undefined && row[k] !== null ? row[k] : I ? I[k] : null);
  const isETF = !!(S && S.etf) || (I && I.qt === "ETF");
  const hasHist = H && (H.daily.t.length || H.weekly.t.length);
  if (!q && !S && !I && !hasHist) {
    $("tk-name").textContent = sym;
    $("tk-sub").innerHTML = `No data for <b>${N.esc(sym)}</b>. N30 Markets covers US-listed stocks and ETFs. Check the symbol, or try the search box above.`;
    return;
  }

  // ------------------------------------------------------------------ header
  const name = (I && I.name) || row.n || sym;
  const price = q ? q[0] : row.p ?? (H && H.daily.c[H.daily.c.length - 1]);
  const pc = q ? q[1] : null;
  const prev = N.isNum(price) && N.isNum(pc) ? price / (1 + pc / 100) : null;
  const mcap = q && q[3] ? q[3] * 1e9 : row.m || (I && I.mcap);
  $("tk-eyebrow").textContent = `${sym} · ${isETF ? "ETF" : (I && I.exch) || "US stock"}`;
  $("tk-name").textContent = name;
  const sector = row.sec || (I && I.sector), industry = row.ind || (I && I.industry);
  $("tk-sub").textContent = isETF ? [(I && I.cat), (I && I.family)].filter(Boolean).join(" · ") : [sector, industry].filter(Boolean).join(" · ");
  $("tk-px").textContent = N.isNum(price) ? "$" + N.fmtPrice(price) : "—";
  $("tk-chg").innerHTML = N.isNum(pc) ? `${N.chgHTML(pc)} <span style="color:var(--ink-muted)">${(price - prev >= 0 ? "+" : "") + N.fmtNum(price - prev, 2)}</span>` : "";
  $("tk-asof").textContent = quotes ? `${quotes.status || ""} · ${N.timeET(quotes.asof)}` : "";

  const body = $("tk-body");
  const sections = [];
  function section(id, title, sub = "") {
    const c = document.createElement("section");
    c.className = "card"; c.id = id;
    c.innerHTML = `<div class="card-head"><div><h2>${N.esc(title)}</h2>${sub ? `<p class="card-sub">${sub}</p>` : ""}</div><div class="hdr-ctl"></div></div><div class="bd"></div>`;
    body.appendChild(c); sections.push([id, title]);
    return { el: c, bd: c.querySelector(".bd"), ctl: c.querySelector(".hdr-ctl") };
  }
  function seg(container, options, on, fn) {
    const s = document.createElement("div"); s.className = "seg";
    s.innerHTML = options.map(([v, l]) => `<button data-v="${v}" class="${v === on ? "on" : ""}">${N.esc(l)}</button>`).join("");
    s.addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      s.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b)); fn(b.dataset.v);
    });
    container.appendChild(s); return s;
  }
  const stat = (label, value, sub = "") => `<div><div class="k">${label}</div><div class="v">${value}${sub ? ` <small>${sub}</small>` : ""}</div></div>`;
  const pctOrDash = (v, d = 1) => (N.isNum(v) ? v.toFixed(d) + "%" : "—");
  const last = (arr) => (arr || []).slice().reverse().find((x) => x !== null && x !== undefined);

  // ------------------------------------------------------------------ price chart
  {
    const s = section("chart", "Price", "Daily closes, adjusted for splits but not dividends. Volume is shown below the line.");
    const ctl = document.createElement("div"); ctl.className = "controls";
    s.bd.appendChild(ctl);
    const box = document.createElement("div"); s.bd.appendChild(box);
    let range = "1Y", ma = { 50: false, 200: false }, vsSpx = false;
    const ranges = ["1M", "3M", "6M", "YTD", "1Y", "2Y", "5Y", "10Y", "Max"];
    seg(ctl, ranges.map((r) => [r, r]), range, (v) => { range = v; draw(); });
    const mk = (label, fn) => { const l = document.createElement("label"); l.className = "chk"; l.innerHTML = `<input type="checkbox"> ${label}`; l.querySelector("input").addEventListener("change", (e) => { fn(e.target.checked); draw(); }); ctl.appendChild(l); };
    mk("50-day avg", (v) => (ma[50] = v));
    mk("200-day avg", (v) => (ma[200] = v));
    if (sym !== "^GSPC") mk("vs S&amp;P 500 (indexed)", (v) => (vsSpx = v));
    function draw() {
      if (!hasHist) { box.innerHTML = '<p class="empty">Price history builds after the next nightly run.</p>'; return; }
      const r = C.sliceRange(H, range);
      // append today's live price if the history ends before today
      if (N.isNum(price) && quotes && r.t.length) {
        const lt = r.t[r.t.length - 1], qt = new Date(quotes.asof).setUTCHours(0, 0, 0, 0);
        if (qt > lt) { r.t = r.t.concat(qt); r.c = r.c.concat(price); if (r.v) r.v = r.v.concat(q[2] || null); }
      }
      const up = r.c[r.c.length - 1] >= r.c[0];
      if (vsSpx && SPX) {
        // The S&P 500 loads with ~11 years of weekly history (enough for every range but Max);
        // fetch the full record the first time Max is compared.
        if (range === "Max" && !SPX.full) {
          SPX.full = true;
          N.data("h/_GSPC/w.json").then((w) => { SPX.weekly = { t: w.t.map(SPX.ymdToMs), c: w.c }; draw(); }).catch(() => {});
        }
        const sp = C.sliceRange(SPX, range);
        const idx = (c) => { const b = c.find((x) => x); return c.map((x) => (x ? (x / b - 1) * 100 : null)); };
        C.timeChart(box, [
          { name: sym, t: r.t, v: idx(r.c), color: "var(--s1)" },
          { name: "S&P 500", t: sp.t, v: idx(sp.c), color: "var(--s2)" },
        ], { height: 320, zeroLine: true, yFmt: (v) => v.toFixed(0) + "%", tipFmt: (v) => N.fmtPct(v, 1) });
        return;
      }
      const series = [{ name: sym, t: r.t, v: r.c, area: true, color: up ? "var(--up)" : "var(--down)" }];
      if (r.daily && (ma[50] || ma[200])) {
        // compute MAs on the full daily series, then slice to the window
        const full = H.daily, i0 = full.t.findIndex((t) => t >= r.t[0]);
        if (ma[50]) series.push({ name: "50-day avg", t: full.t.slice(i0), v: C.movingAvg(full.c, 50).slice(i0), color: "var(--s2)", noDot: true });
        if (ma[200]) series.push({ name: "200-day avg", t: full.t.slice(i0), v: C.movingAvg(full.c, 200).slice(i0), color: "var(--s3)", noDot: true });
      }
      C.timeChart(box, series, {
        height: 320, baseline: r.c[0], volume: r.v ? { t: r.t, v: r.v } : null,
        yFmt: (v) => "$" + N.fmtNum(v, v < 10 ? 2 : 0), tipFmt: (v) => "$" + N.fmtPrice(v),
      });
      if (!r.daily && (ma[50] || ma[200])) box.insertAdjacentHTML("beforeend", '<p class="note">Moving averages show on ranges up to 2 years (daily data).</p>');
    }
    draw();
    let rt; addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(draw, 150); });
  }

  // ------------------------------------------------------------------ key stats
  const T = (S && S.trail) || {};
  {
    const s = section("stats", isETF ? "Fund facts" : "Key stats");
    const lo = T.lo52, hi = T.hi52;
    const pos = N.isNum(lo) && N.isNum(hi) && hi > lo && N.isNum(price) ? Math.max(0, Math.min(100, ((price - lo) / (hi - lo)) * 100)) : null;
    const range52 = N.isNum(lo) ? `<div><div class="k">52-week range</div><div class="v">${N.fmtPrice(lo)} – ${N.fmtPrice(hi)}</div>${pos !== null ? `<div class="range52"><i style="left:${pos}%"></i></div>` : ""}</div>` : "";
    let html;
    if (isETF) {
      html = stat("Net assets", N.fmtMoney(I && I.aum)) + stat("Expense ratio", I && N.isNum(I.er) ? I.er.toFixed(2) + "%" : "—") +
        stat("Yield", pctOrDash(I && I.yld, 2)) + stat("YTD return", pctOrDash(row.ytd)) + stat("1-year return", pctOrDash(row.y1)) +
        stat("Volatility", pctOrDash(T.vol), "ann.") + stat("Beta", N.isNum(T.beta) ? T.beta.toFixed(2) : "—") +
        stat("Avg $ volume", N.fmtMoney(T.adv)) + stat("Inception", (I && I.incept) || "—") + range52;
    } else {
      html = stat("Market cap", N.fmtMoney(mcap)) + stat("P/E (TTM)", N.fmtX(V("pe"))) + stat("Forward P/E", N.fmtX(V("fpe"))) +
        stat("EPS (TTM)", I && N.isNum(I.eps) ? "$" + I.eps.toFixed(2) : "—") + stat("Dividend yield", pctOrDash(V("dy"), 2)) +
        stat("Beta (1y)", N.isNum(row.beta) ? row.beta.toFixed(2) : "—") + stat("Volatility", pctOrDash(T.vol), "ann.") +
        stat("Revenue (TTM)", F && F.cur && F.cur !== "USD" ? N.fmtBig(F.ttm && F.ttm.rev, 2) : N.fmtMoney(F && F.ttm && F.ttm.rev, 2), F && F.cur && F.cur !== "USD" ? F.cur : "") +
        stat("Next earnings", (I && I.next_earn) || "—") + stat("Avg $ volume", N.fmtMoney(T.adv)) +
        stat("Employees", I && I.emp ? N.fmtNum(I.emp, 0) : "—") + range52;
    }
    s.bd.innerHTML = `<div class="stats">${html}</div>`;
  }

  // ------------------------------------------------------------------ performance
  if (hasHist) {
    const s = section("performance", "Performance", "Price return. Periods over 1 year are also shown annualized. Dividends are not included.");
    const horizons = [["1W", 7], ["1M", 30], ["3M", 91], ["6M", 182], ["YTD", 0], ["1Y", 365], ["3Y", 1095], ["5Y", 1826], ["10Y", 3652]];
    const ret = (h, days, p) => {
      if (!h) return null;
      const end = h.daily.t.length ? h.daily.t[h.daily.t.length - 1] : h.weekly.t[h.weekly.t.length - 1];
      const target = days ? end - days * 864e5 : Date.UTC(new Date(end).getUTCFullYear(), 0, 1) - 864e5;
      const src = days > 700 ? h.weekly : { t: h.daily.t, c: h.daily.c };
      let base = null;
      for (let i = src.t.length - 1; i >= 0; i--) if (src.t[i] <= target) { base = src.c[i]; break; }
      if (!base || (src.t[0] > target)) return null;
      return (p / base - 1) * 100;
    };
    const pNow = price ?? H.daily.c[H.daily.c.length - 1];
    const spNow = snap && snap.tiles.find((t) => t.s === "^GSPC") ? snap.tiles.find((t) => t.s === "^GSPC").p : SPX && SPX.daily.c[SPX.daily.c.length - 1];
    const rows = horizons.map(([lab, d]) => {
      const a = ret(H, d, pNow), b = ret(SPX, d, spNow), yrs = d / 365.25;
      const ann = (x) => (N.isNum(x) && yrs > 1.5 ? (Math.pow(1 + x / 100, 1 / yrs) - 1) * 100 : null);
      return { lab, a, b, aa: ann(a), ba: ann(b), diff: N.isNum(a) && N.isNum(b) ? a - b : null };
    });
    N.table(s.bd, [
      { key: "lab", label: "Period", cls: "l", nosort: true },
      { key: "a", label: sym, fmt: (v) => N.fmtPct(v, 1), wash: 25, nosort: true },
      { key: "aa", label: "Annualized", fmt: (v) => N.fmtPct(v, 1), nosort: true, cls: "hide-sm" },
      { key: "b", label: "S&P 500", fmt: (v) => N.fmtPct(v, 1), nosort: true },
      { key: "diff", label: "Difference", fmt: (v) => N.chgHTML(v, 1, " pts"), nosort: true },
    ], rows);
    const tech = [];
    if (N.isNum(T.ma50)) tech.push(stat("50-day avg", "$" + N.fmtPrice(T.ma50), N.fmtPct((pNow / T.ma50 - 1) * 100, 1)));
    if (N.isNum(T.ma200)) tech.push(stat("200-day avg", "$" + N.fmtPrice(T.ma200), N.fmtPct((pNow / T.ma200 - 1) * 100, 1)));
    if (N.isNum(T.rsi)) tech.push(stat("RSI (14-day)", T.rsi.toFixed(0), T.rsi >= 70 ? "overbought" : T.rsi <= 30 ? "oversold" : ""));
    if (N.isNum(T.mdd5)) tech.push(stat("Max drawdown (5y)", T.mdd5.toFixed(1) + "%"));
    if (N.isNum(T.hi52)) tech.push(stat("Off 52-week high", N.fmtPct((pNow / T.hi52 - 1) * 100, 1)));
    if (tech.length) s.bd.insertAdjacentHTML("beforeend", `<div class="stats" style="margin-top:14px">${tech.join("")}</div>`);
  }

  // ------------------------------------------------------------------ ETF holdings
  if (isETF && I) {
    if (I.holdings && I.holdings.length) {
      const s = section("holdings", "Top holdings", "Largest positions by weight, from the fund's most recent disclosure.");
      N.table(s.bd, [
        { key: 0, label: "Ticker", cls: "l sym", fmt: (v) => (v && /^[A-Z.\-]+$/.test(v) ? N.symCell(v.replace("-", ".")) : N.esc(v)), sort: "str" },
        { key: 1, label: "Name", cls: "l name", sort: "str", fmt: (v) => N.esc(v) },
        { key: 2, label: "Weight", fmt: (v) => pctOrDash(v, 2) },
      ], I.holdings, { sortKey: 2 });
    }
    if (I.sectors_w && Object.keys(I.sectors_w).length) {
      const s = section("mix", "Sector mix");
      const nice = (x) => x.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()).replace("Realestate", "Real Estate");
      const rows = Object.entries(I.sectors_w).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
      const mx = Math.max(...rows.map((r) => r[1]));
      s.bd.innerHTML = `<div class="brows">${rows.map(([k2, v]) => `<div class="brow" style="grid-template-columns:170px 1fr 58px"><div class="lab">${N.esc(nice(k2))}</div>
        <div class="track"><div class="b pos" style="left:0;width:${(v / mx) * 100}%;border-radius:0 4px 4px 0"></div></div><div class="val">${v.toFixed(1)}%</div></div>`).join("")}</div>`;
    }
  }

  // ------------------------------------------------------------------ financials
  if (!isETF && F && F.a) {
    const s = section("financials", "Financials", `From SEC filings (XBRL)${F.cur && F.cur !== "USD" ? `, reported in <b>${N.esc(F.cur)}</b>` : ""}. Quarterly values for a fiscal Q4 are the year minus the first three quarters.`);
    const ctl = document.createElement("div"); ctl.className = "controls"; s.bd.appendChild(ctl);
    const box = document.createElement("div"); s.bd.appendChild(box);
    let period = "a", metric = "rev";
    const metrics = [["rev", "Revenue"], ["gp", "Gross profit"], ["oi", "Operating income"], ["ni", "Net income"], ["eps", "EPS (diluted)"],
      ["fcf", "Free cash flow"], ["ocf", "Operating cash flow"], ["cashdebt", "Cash vs debt"], ["shares", "Shares outstanding"]];
    seg(ctl, [["a", "Annual"], ["q", "Quarterly"]], period, (v) => { period = v; draw(); });
    const sel = document.createElement("select");
    sel.style.cssText = "font:inherit;font-size:12.5px;padding:4px 8px;border-radius:6px;border:1px solid var(--border);background:var(--page);color:var(--ink)";
    sel.innerHTML = metrics.map(([v, l]) => `<option value="${v}">${l}</option>`).join("");
    sel.addEventListener("change", () => { metric = sel.value; draw(); });
    ctl.appendChild(sel);
    const cur = F.cur && F.cur !== "USD" ? "" : "$";
    function draw() {
      const src = period === "a" ? F.a : F.q;
      const labels = period === "a" ? src.y.map(String) : (src.p || []).map((p) => p.replace(/^20/, "'").replace("Q", " Q"));
      if (metric === "cashdebt") {
        if (period === "q") { box.innerHTML = '<p class="empty">Cash and debt are shown on the annual view.</p>'; return; }
        C.columns(box, labels, [{ name: "Cash", v: src.cash || [], color: "var(--s1)" }, { name: "Debt", v: src.debt || [], color: "var(--s2)" }], { fmt: (v) => N.fmtBig(v, 1, cur) });
        return;
      }
      const key = metric === "shares" ? (src.dilshares ? "dilshares" : "shares") : metric;
      const vals = src[key] || [];
      const fmt = metric === "eps" ? (v) => (cur || "") + v.toFixed(2) : metric === "shares" ? (v) => N.fmtBig(v, 2) : (v) => N.fmtBig(v, 1, cur);
      C.columns(box, labels, [{ name: metrics.find((m) => m[0] === metric)[1], v: vals, color: "var(--s1)" }], { fmt, signColor: false });
    }
    draw();
    let rt; addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(draw, 150); });

    // margins over time
    const r = F.r || {};
    const yearsT = (F.a.end || F.a.y.map((y) => y + "-12-31")).map((e) => Date.parse(e));
    const mbox = document.createElement("div"); mbox.style.marginTop = "20px";
    mbox.innerHTML = '<h2 style="font-size:13.5px;margin:0 0 6px">Margins</h2>';
    const mchart = document.createElement("div"); mbox.appendChild(mchart); s.bd.appendChild(mbox);
    const mseries = [["gm", "Gross margin"], ["om", "Operating margin"], ["nm", "Net margin"], ["fcfm", "FCF margin"]]
      .filter(([kk]) => (r[kk] || []).some((v) => v !== null)).map(([kk, nm], i) => ({ name: nm, t: yearsT, v: r[kk], color: C.SERIES[i] }));
    const drawM = () => C.timeChart(mchart, mseries, { height: 220, zeroLine: true, yFmt: (v) => v.toFixed(0) + "%", tipFmt: (v) => v.toFixed(1) + "%", dateFmt: (t) => "FY " + new Date(t).getUTCFullYear() + (new Date(t).getUTCMonth() <= 0 ? "" : "") });
    if (mseries.length) drawM();

    // statement table
    const det = document.createElement("details"); det.style.marginTop = "14px";
    det.innerHTML = '<summary style="font-size:12.5px;color:var(--ink-sec);cursor:pointer">Annual statement table</summary><div class="tbody" style="margin-top:8px"></div>';
    s.bd.appendChild(det);
    const yrs = F.a.y.slice(-10), off = F.a.y.length - yrs.length;
    const lines = [["Revenue", "rev"], ["Gross profit", "gp"], ["Operating income", "oi"], ["Net income", "ni"], ["EPS (diluted)", "eps", 2],
      ["Operating cash flow", "ocf"], ["Capital expenditure", "capex"], ["Free cash flow", "fcf"], ["R&D", "rnd"], ["Stock-based comp.", "sbc"],
      ["Dividends paid", "divpaid"], ["Buybacks", "buyback"], ["Cash", "cash"], ["Total debt", "debt"], ["Total assets", "assets"],
      ["Shareholders' equity", "equity"], ["Diluted shares", "dilshares", 3]];
    const tr = lines.filter(([, kk]) => F.a[kk] && F.a[kk].some((v) => v !== null)).map(([lab, kk, d]) => {
      const o = { lab }; yrs.forEach((y, i) => { o["y" + y] = F.a[kk][off + i]; o.d = d; }); return o;
    });
    N.table(det.querySelector(".tbody"), [{ key: "lab", label: "", cls: "l name", nosort: true },
      ...yrs.map((y) => ({ key: "y" + y, label: "FY" + String(y).slice(2), nosort: true, fmt: (v, o) => (o.d === 2 ? (N.isNum(v) ? v.toFixed(2) : "—") : N.fmtBig(v, o.d === 3 ? 2 : 1)) }))], tr);
  }

  // ------------------------------------------------------------------ valuation
  if (!isETF && (I || row.pe !== undefined)) {
    const s = section("valuation", "Valuation", "Current multiples next to the sector median, with this company's percentile among sector peers. A higher percentile means a higher value than peers, which is cheaper for yields and pricier for multiples.");
    const pct = (S && S.pct) || {}, med = (S && S.secmed) || {};
    const lines = [
      ["P/E (TTM)", "pe", V("pe"), "x"], ["Forward P/E", null, V("fpe"), "x"], ["PEG ratio", null, I && I.peg, "x"],
      ["Price / sales", "ps", V("ps"), "x"], ["Price / book", null, V("pb"), "x"], ["EV / EBITDA", "evebitda", V("evebitda"), "x"],
      ["Free cash flow yield", "fcfy", row.fcfy, "%"], ["Dividend yield", "dy", V("dy"), "%"],
    ];
    const rows = lines.map(([lab, key, v, u]) => ({ lab, v, u, med: key ? med[key] : null, pct: key ? pct[key] : null }));
    N.table(s.bd, [
      { key: "lab", label: "Metric", cls: "l", nosort: true },
      { key: "v", label: sym, nosort: true, fmt: (v, r) => (N.isNum(v) ? v.toFixed(r.u === "%" ? 2 : 1) + (r.u === "%" ? "%" : "x") : "—") },
      { key: "med", label: "Sector median", nosort: true, fmt: (v, r) => (N.isNum(v) ? v.toFixed(r.u === "%" ? 2 : 1) + (r.u === "%" ? "%" : "x") : "—") },
      { key: "pct", label: "Sector percentile", nosort: true, fmt: (v) => (N.isNum(v) ? `<span style="display:inline-flex;align-items:center;gap:6px"><span style="width:60px;height:6px;border-radius:3px;background:var(--gridline);position:relative;display:inline-block"><i style="position:absolute;left:${v}%;top:-3px;width:3px;height:12px;background:var(--ink);border-radius:1px"></i></span>${v}</span>` : "—") },
    ], rows);

    // historical P/E at each fiscal year end
    if (F && F.a && F.a.eps && hasHist && (!F.cur || F.cur === "USD")) {
      const ends = F.a.end || [];
      const pe = ends.map((e, i) => {
        const t = Date.parse(e), eps = F.a.eps[i];
        if (!eps || eps <= 0) return null;
        let px = null;
        for (let j = H.weekly.t.length - 1; j >= 0; j--) if (H.weekly.t[j] <= t + 3 * 864e5) { px = H.weekly.c[j]; break; }
        return px ? px / eps : null;
      });
      if (pe.filter((v) => v).length >= 3) {
        const b = document.createElement("div"); b.style.marginTop = "18px";
        b.innerHTML = '<h2 style="font-size:13.5px;margin:0 0 2px">P/E at each fiscal year end</h2><p class="card-sub">Share price at the fiscal year end divided by that year\'s diluted EPS. Years with losses are left blank.</p>';
        const cb = document.createElement("div"); b.appendChild(cb); s.bd.appendChild(b);
        C.columns(cb, F.a.y.map(String), [{ name: "P/E", v: pe.map((v) => (v && v < 300 ? v : null)), color: "var(--s1)" }], { fmt: (v) => v.toFixed(0) + "x", height: 190 });
      }
    }

    // reverse DCF
    const ttm = (F && F.ttm) || {};
    if (N.isNum(ttm.fcf) && ttm.fcf > 0 && N.isNum(mcap) && (!F.cur || F.cur === "USD")) {
      const b = document.createElement("div"); b.style.marginTop = "18px";
      b.innerHTML = `<h2 style="font-size:13.5px;margin:0 0 2px">What growth is priced in? (reverse DCF)</h2>
        <p class="card-sub">Solves for the yearly free-cash-flow growth over the next 10 years that makes a discounted cash flow model equal today's enterprise value. Lower means the bar for the stock is lower.</p>
        <div class="calc"><label>Discount rate <input type="number" step="0.5" value="9" data-k="r">%</label>
        <label>Terminal growth <input type="number" step="0.5" value="2.5" data-k="g">%</label>
        <span>TTM free cash flow <b style="font-family:var(--mono)">${N.fmtMoney(ttm.fcf)}</b></span>
        <span>Enterprise value <b style="font-family:var(--mono)">${N.fmtMoney(mcap + (ttm.debt || 0) - (ttm.cash || 0))}</b></span></div>
        <div class="score-big" data-out>—</div><p class="note" data-note></p>`;
      s.bd.appendChild(b);
      const solve = () => {
        const r = +b.querySelector('[data-k="r"]').value / 100, tg = +b.querySelector('[data-k="g"]').value / 100;
        const ev = mcap + (ttm.debt || 0) - (ttm.cash || 0);
        const val = (g) => { let pv = 0, f = ttm.fcf; for (let t = 1; t <= 10; t++) { f *= 1 + g; pv += f / Math.pow(1 + r, t); } return pv + (f * (1 + tg)) / (r - tg) / Math.pow(1 + r, 10); };
        const out = b.querySelector("[data-out]"), note = b.querySelector("[data-note]");
        if (!(r > tg)) { out.textContent = "—"; note.textContent = "The discount rate must be above terminal growth."; return; }
        let lo = -0.5, hi = 1.0;
        if (val(lo) > ev) { out.innerHTML = "below −50% <small>per year</small>"; return; }
        if (val(hi) < ev) { out.innerHTML = "above 100% <small>per year</small>"; return; }
        for (let i = 0; i < 80; i++) { const m = (lo + hi) / 2; if (val(m) < ev) lo = m; else hi = m; }
        const g = (lo + hi) / 2 * 100;
        out.innerHTML = `${g.toFixed(1)}% <small>per year implied FCF growth</small>`;
        const hist = F.g && N.isNum(F.g.fcf5) ? ` For context, free cash flow grew ${F.g.fcf5.toFixed(1)}% a year over the last 5 fiscal years.` : "";
        note.textContent = `A model, not a forecast. Small input changes swing the result a lot.${hist}`;
      };
      b.querySelectorAll("input").forEach((x) => x.addEventListener("input", solve));
      solve();
    }
    // earnings yield vs 10-year
    const tnx = snap && snap.tiles.find((t) => t.s === "^TNX");
    if (N.isNum(V("pe")) && V("pe") > 0 && tnx) {
      const ey = 100 / V("pe");
      s.bd.insertAdjacentHTML("beforeend", `<div class="stats" style="margin-top:14px">${stat("Earnings yield", ey.toFixed(2) + "%", "1 ÷ P/E")}${stat("10-year Treasury", tnx.p.toFixed(2) + "%")}${stat("Spread", N.fmtPct(ey - tnx.p, 2).replace("%", " pts"))}</div>`);
    }
  }

  // ------------------------------------------------------------------ dividends
  if (H && H.ev && H.ev.div && H.ev.div.length) {
    const s = section("dividends", "Dividends", "Cash dividends per share by calendar year, from the payment history. Special dividends are included.");
    const by = {};
    for (const [t, a] of H.ev.div) { const y = Math.floor(t / 10000); by[y] = (by[y] || 0) + a; }
    const thisY = new Date().getFullYear();
    const firstY = Math.max(Math.min(...Object.keys(by).map(Number)), thisY - 15);
    const ys = []; for (let y = firstY; y <= thisY; y++) { ys.push(y); by[y] = by[y] || 0; }
    const fullYs = ys.filter((y) => y < thisY);
    const g5 = fullYs.length > 5 && by[fullYs[fullYs.length - 6]] > 0 ? (Math.pow(by[fullYs[fullYs.length - 1]] / by[fullYs[fullYs.length - 6]], 1 / 5) - 1) * 100 : null;
    const lastDiv = H.ev.div[H.ev.div.length - 1];
    s.bd.innerHTML = `<div class="stats">${stat("Yield", pctOrDash(V("dy") ?? (I && I.yld), 2))}${stat("Annual rate", I && N.isNum(I.dps) ? "$" + I.dps.toFixed(2) : "—")}
      ${isETF ? "" : stat("Payout ratio", pctOrDash(I && I.payout, 0))}${stat("Years of increases", N.isNum(row.dstreak) ? row.dstreak : "—", "consecutive")}
      ${stat("5-yr growth", N.isNum(g5) ? N.fmtPct(g5, 1) : "—", "per year")}${stat("Last payment", "$" + lastDiv[1].toFixed(4).replace(/0+$/, "").replace(/\.$/, ""), String(lastDiv[0]).replace(/(\d{4})(\d{2})(\d{2})/, "$1-$2-$3"))}
      ${I && I.exdiv ? stat("Ex-dividend date", I.exdiv) : ""}</div><div class="cb" style="margin-top:16px"></div>`;
    C.columns(s.bd.querySelector(".cb"), ys.map((y) => (y === thisY ? y + "*" : String(y))), [{ name: "Dividends per share", v: ys.map((y) => by[y]), color: "var(--s1)" }],
      { fmt: (v) => "$" + v.toFixed(2), height: 200 });
    s.bd.insertAdjacentHTML("beforeend", `<p class="note">* ${thisY} is year to date.</p>`);
  }

  // ------------------------------------------------------------------ quality
  if (!isETF && F && F.sc) {
    const s = section("quality", "Quality & moat indicators", "Numbers only, looking back. A durable competitive advantage tends to show up as high, steady returns on capital and margins. These scores measure those footprints. They don't prove a moat exists or will last. <a href=\"methodology.html#moat\">How the scores work</a>.");
    const mq = F.sc.q || {}, fs = F.sc.f, z = row.z;
    const zone = N.isNum(z) ? (z > 2.99 ? "safe" : z >= 1.81 ? "grey" : "distress") : null;
    s.bd.innerHTML = `<div class="grid three" style="gap:22px">
      <div><div class="k" style="font-size:11px;color:var(--ink-muted);font-weight:600;text-transform:uppercase;letter-spacing:.05em">Moat indicators</div>
        <div class="score-big">${N.isNum(mq.score) ? mq.score : "—"}<small>/100 ${mq.label ? "· " + mq.label : ""}</small></div>
        ${mq.parts ? `<div class="parts">${mq.parts.map((p) => `<div class="part"><div class="nm">${N.esc(p.n)}<small>${N.esc(p.d)}</small></div><div class="pips"><i class="${p.p >= 1 ? "on" : ""}"></i><i class="${p.p >= 2 ? "on" : ""}"></i></div></div>`).join("")}</div>` : `<p class="note">${N.esc(mq.why || "Not enough reported history.")}</p>`}
      </div>
      <div><div class="k" style="font-size:11px;color:var(--ink-muted);font-weight:600;text-transform:uppercase;letter-spacing:.05em">Piotroski F-score</div>
        <div class="score-big">${fs ? fs.score : "—"}<small>/9 ${fs ? "· FY" + fs.year : ""}</small></div>
        ${fs ? `<div class="check">${Object.entries(fs.parts).map(([n, v]) => `<div><span class="ic ${v ? "y" : "n"}">${v ? "✓" : "–"}</span>${N.esc(n)}</div>`).join("")}</div>` : ""}
        <p class="note">Nine pass/fail tests of profitability, leverage and efficiency, comparing the last two fiscal years. 8–9 is strong, 0–2 is weak.</p>
      </div>
      <div><div class="k" style="font-size:11px;color:var(--ink-muted);font-weight:600;text-transform:uppercase;letter-spacing:.05em">Altman Z-score</div>
        <div class="score-big">${N.isNum(z) ? z.toFixed(2) : "—"}${zone ? `<span class="zone">${zone === "safe" ? "Safe zone" : zone === "grey" ? "Grey zone" : "Distress zone"}</span>` : ""}</div>
        <p class="note">An estimate of bankruptcy risk from working capital, retained earnings, operating profit, market value and sales relative to assets. Above 3.0 is the safe zone and below 1.8 is distress. It was built for manufacturers and isn't computed for banks and insurers.</p>
        <div class="rchart" style="margin-top:12px"></div>
      </div></div>`;
    const r = F.r || {}, ends = (F.a.end || []).map((e) => Date.parse(e));
    const rs = [["roic", "ROIC"], ["roe", "ROE"]].filter(([kk]) => (r[kk] || []).some((v) => v !== null)).map(([kk, nm], i) => ({ name: nm, t: ends, v: r[kk].map((v) => (N.isNum(v) && Math.abs(v) < 300 ? v : null)), color: C.SERIES[i] }));
    if (rs.length) {
      const rc = s.bd.querySelector(".rchart");
      rc.insertAdjacentHTML("beforebegin", '<div class="k" style="font-size:11px;color:var(--ink-muted);font-weight:600;text-transform:uppercase;letter-spacing:.05em;margin-top:14px">Returns on capital</div>');
      C.timeChart(rc, rs, { height: 170, zeroLine: true, yFmt: (v) => v.toFixed(0) + "%", tipFmt: (v) => v.toFixed(1) + "%", dateFmt: (t) => "FY " + new Date(t).getUTCFullYear() });
    }
  }

  // ------------------------------------------------------------------ ownership & analysts
  if (!isETF && I) {
    const s = section("ownership", "Ownership, short interest & analysts");
    const shortChg = N.isNum(I.sshort) && N.isNum(I.sshort_prev) && I.sshort_prev ? (I.sshort / I.sshort_prev - 1) * 100 : null;
    let html = `<div class="stats">${stat("Institutions", pctOrDash(I.inst))}${stat("Insiders", pctOrDash(I.insider))}${stat("Short % of float", pctOrDash(I.short))}
      ${stat("Days to cover", N.isNum(I.shortr) ? I.shortr.toFixed(1) : "—")}${stat("Short interest change", N.isNum(shortChg) ? N.fmtPct(shortChg, 1) : "—", "vs prior month")}
      ${stat("Analyst rating", I.rec ? N.esc(I.rec.replace("_", " ")) : "—", N.isNum(I.recm) ? I.recm.toFixed(1) + " (1 = strong buy, 5 = sell)" : "")}${stat("Analysts", I.nan || "—")}</div>`;
    if (N.isNum(I.tgt) && N.isNum(I.tgt_lo) && N.isNum(I.tgt_hi) && N.isNum(price)) {
      const lo = Math.min(I.tgt_lo, price) * 0.95, hi = Math.max(I.tgt_hi, price) * 1.05, X = (v) => ((v - lo) / (hi - lo)) * 100;
      html += `<div style="margin-top:16px;font-size:12.5px;color:var(--ink-sec)">12-month price targets: mean <b style="font-family:var(--mono);color:var(--ink)">$${N.fmtPrice(I.tgt)}</b> (${N.fmtPct((I.tgt / price - 1) * 100, 1)} from here)</div>
        <div class="tgt"><div class="line"></div><div class="rng" style="left:${X(I.tgt_lo)}%;width:${X(I.tgt_hi) - X(I.tgt_lo)}%"></div>
        <div class="mk" style="left:${X(price)}%;background:var(--ink)"></div><div class="lb" style="left:${X(price)}%;top:30px">now $${N.fmtPrice(price)}</div>
        <div class="mk" style="left:${X(I.tgt)}%;background:var(--up)"></div><div class="lb" style="left:${X(I.tgt)}%">mean</div>
        <div class="lb" style="left:${X(I.tgt_lo)}%;top:30px">low $${N.fmtPrice(I.tgt_lo)}</div><div class="lb" style="left:${X(I.tgt_hi)}%;top:30px">high $${N.fmtPrice(I.tgt_hi)}</div></div><div style="height:14px"></div>`;
    }
    html += `<div class="grid two" style="margin-top:14px"><div><h2 style="font-size:13.5px;margin:0 0 6px">Top institutional holders</h2><div class="hold"></div></div>
      <div><h2 style="font-size:13.5px;margin:0 0 6px">Recent insider transactions</h2><div class="ins" style="max-height:360px;overflow:auto"></div></div></div>`;
    s.bd.innerHTML = html;
    N.table(s.bd.querySelector(".hold"), [
      { key: "who", label: "Holder", cls: "l name", sort: "str", fmt: (v) => N.esc(v) },
      { key: "pct", label: "% held", fmt: (v) => pctOrDash(N.isNum(v) ? v * 100 : null, 2) },
      { key: "chg", label: "Change", fmt: (v) => (N.isNum(v) ? N.chgHTML(v * 100, 1) : "—"), cls: "hide-sm" },
      { key: "d", label: "Reported", cls: "muted hide-sm", sort: "str" },
    ], I.holders || [], { sortKey: "pct" });
    N.table(s.bd.querySelector(".ins"), [
      { key: "d", label: "Date", cls: "l muted", sort: "str" },
      { key: "who", label: "Insider", cls: "l name", sort: "str", fmt: (v, r) => `${N.esc(v)}<br><small style="color:var(--ink-muted)">${N.esc(r.pos || "")}</small>` },
      { key: "txt", label: "Transaction", cls: "l name", nosort: true, fmt: (v) => `<span style="white-space:normal;font-size:11.5px">${N.esc((v || "").replace(/ at price.*$/, "") || "—")}</span>` },
      { key: "val", label: "Value", fmt: (v) => (v ? N.fmtMoney(v) : "—") },
    ], I.insiders || [], { sortKey: "d" });
  }

  // ------------------------------------------------------------------ earnings
  if (!isETF && I && I.eps_hist && I.eps_hist.length) {
    const s = section("earnings", "Earnings history", `Reported EPS against the analyst consensus going into each report.${I.next_earn ? ` Next report: <b>${N.esc(I.next_earn)}</b>.` : ""}`);
    const hist = I.eps_hist.filter((e) => e.act !== null || e.est !== null).slice().reverse();
    const cb = document.createElement("div"); s.bd.appendChild(cb);
    C.columns(cb, hist.map((e) => (e.d || "").slice(2, 7)), [{ name: "Estimate", v: hist.map((e) => e.est), color: "var(--s2)" }, { name: "Reported", v: hist.map((e) => e.act), color: "var(--s1)" }], { fmt: (v) => "$" + v.toFixed(2), height: 200 });
    const beats = hist.filter((e) => N.isNum(e.sur)).slice(-8);
    if (beats.length) s.bd.insertAdjacentHTML("beforeend", `<p class="note">Beat estimates in ${beats.filter((e) => e.sur > 0).length} of the last ${beats.length} reports. Average surprise ${N.fmtPct(beats.reduce((a, e) => a + e.sur, 0) / beats.length, 1)}.</p>`);
  }

  // ------------------------------------------------------------------ peers
  if (S && S.peers && S.peers.length) {
    const s = section("peers", "Peers", `Companies in the same industry (${N.esc(row.ind || "")}), closest in market cap.`);
    const cols = S.cols, toObj = (a) => Object.fromEntries(cols.map((c, i) => [c, a[i]]));
    const rows = [Object.assign({}, row, { self: true }), ...S.peers.map(toObj)];
    N.table(s.bd, [
      { key: "s", label: "Ticker", cls: "l sym", sort: "str", fmt: (v, r) => (r.self ? `<b>${N.esc(v)}</b>` : N.symCell(v)) },
      { key: "n", label: "Company", cls: "l name", sort: "str", fmt: (v) => N.esc(v) },
      { key: "m", label: "Mkt cap", fmt: (v) => N.fmtMoney(v) },
      { key: "pe", label: "P/E", fmt: (v) => N.fmtX(v) },
      { key: "ps", label: "P/S", fmt: (v) => N.fmtX(v), cls: "hide-sm" },
      { key: "gm", label: "Gross mgn", fmt: (v) => pctOrDash(v), cls: "hide-sm" },
      { key: "roic", label: "ROIC", fmt: (v) => pctOrDash(v) },
      { key: "rev5", label: "Rev CAGR 5y", fmt: (v) => pctOrDash(v), cls: "hide-sm" },
      { key: "dy", label: "Yield", fmt: (v) => pctOrDash(v, 2), cls: "hide-sm" },
      { key: "y1", label: "1Y", fmt: (v) => N.fmtPct(v, 1), wash: 30 },
      { key: "moat", label: "Moat", fmt: (v) => (N.isNum(v) ? v : "—") },
    ], rows, { sortKey: "m" });
    const cmp = [sym, ...S.peers.slice(0, 3).map((p) => p[0])].join(",");
    s.bd.insertAdjacentHTML("beforeend", `<p class="note"><a href="compare.html?t=${encodeURIComponent(cmp)}">Compare ${N.esc(sym)} with its 3 closest peers →</a></p>`);
  }

  // ------------------------------------------------------------------ news
  {
    const s = section("news", "News", "Recent headlines from Yahoo Finance. Links open the publisher's page.");
    const items = (NW && NW.items) || [];
    if (items.length) {
      const ul = document.createElement("ul"); ul.className = "news";
      for (const it of items) {
        const li = document.createElement("li");
        const a = document.createElement("a"); a.href = it.u; a.target = "_blank"; a.rel = "noopener noreferrer"; a.textContent = it.t;
        const m = document.createElement("div"); m.className = "src"; m.textContent = it.d ? N.timeET(it.d) : "";
        li.append(a, m); ul.appendChild(li);
      }
      s.bd.appendChild(ul);
    } else {
      s.bd.innerHTML = `<p class="note">No stored headlines for this ticker (they're refreshed nightly for about the 1,200 largest companies). <a href="https://finance.yahoo.com/quote/${encodeURIComponent(sym.replace(".", "-"))}/news" target="_blank" rel="noopener">Open Yahoo Finance news for ${N.esc(sym)} →</a></p>`;
    }
  }

  // ------------------------------------------------------------------ about
  if (I) {
    const s = section("about", "About");
    const facts = [["Sector", sector], ["Industry", industry], ["Headquarters", [I.city, I.state, I.country].filter(Boolean).join(", ")],
      ["Employees", I.emp ? N.fmtNum(I.emp, 0) : null], ["Exchange", I.exch], ["Website", I.web ? `<a href="${N.esc(I.web)}" target="_blank" rel="noopener noreferrer">${N.esc(I.web.replace(/^https?:\/\//, ""))}</a>` : null],
      ["SEC filings", F && F.cik ? `<a href="https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${F.cik}&type=10-&dateb=&owner=include&count=40" target="_blank" rel="noopener">EDGAR →</a>` : null]]
      .filter(([, v]) => v);
    s.bd.innerHTML = `${I.about ? `<div class="about">${N.esc(I.about)}</div><button class="linkbtn" style="margin-top:6px">Show more</button>` : ""}
      <div class="stats" style="margin-top:14px">${facts.map(([kk, v]) => `<div><div class="k">${kk}</div><div class="v" style="font-family:var(--sans);font-size:13px">${kk === "Website" || kk === "SEC filings" ? v : N.esc(v)}</div></div>`).join("")}</div>
      <p class="note">Details refreshed ${N.esc(I.asof || "")}${F && F.asof ? `, financials refreshed ${N.esc(F.asof.slice(0, 10))}` : ""}.</p>`;
    const btn = s.bd.querySelector(".linkbtn");
    if (btn) btn.addEventListener("click", () => { const a = s.bd.querySelector(".about"); a.classList.toggle("open"); btn.textContent = a.classList.contains("open") ? "Show less" : "Show more"; });
  }

  // ------------------------------------------------------------------ section nav
  $("sec-nav").innerHTML = sections.map(([id, t]) => `<a href="#${id}">${N.esc(t.replace(/ &.*| \(.*/, "").replace("Quality", "Quality"))}</a>`).join("");
})();

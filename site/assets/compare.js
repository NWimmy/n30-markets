/* Compare page: compare.html?t=AAPL,MSFT,GOOGL (up to 4) */
(async function () {
  "use strict";
  const N = window.N30, C = window.N30C;
  N.topbar("compare.html");
  N.footer();
  const $ = (id) => document.getElementById(id);
  let syms = (N.qs("t") || "SPY,QQQ,IWM").split(",").map((s) => s.trim().toUpperCase().replace(/-/g, ".")).filter(Boolean).slice(0, 4);
  syms = [...new Set(syms)];

  function setURL() { history.replaceState(null, "", "?t=" + syms.join(",")); }
  function picker() {
    const p = $("picker");
    p.innerHTML = syms.map((s, i) => `<span class="tchip"><span class="key" style="border-color:${C.SERIES[i]}"></span><a class="sym" href="${N.tickerURL(s)}">${N.esc(s)}</a><button data-s="${N.esc(s)}" aria-label="Remove ${N.esc(s)}">×</button></span>`).join("") +
      (syms.length < 4 ? `<span class="add-wrap"><input placeholder="+ Add ticker" autocomplete="off" spellcheck="false"><div class="search-results"></div></span>` : "");
    p.querySelectorAll(".tchip button").forEach((b) => b.addEventListener("click", () => { syms = syms.filter((s) => s !== b.dataset.s); setURL(); go(); }));
    const inp = p.querySelector("input");
    if (!inp) return;
    const box = p.querySelector(".search-results");
    let items = [];
    const add = (s) => { s = s.toUpperCase(); if (s && !syms.includes(s) && syms.length < 4) { syms.push(s); setURL(); go(); } };
    inp.addEventListener("input", async () => {
      const u = await N.getUniverse().catch(() => []);
      items = N.searchUniverse(u, inp.value, 8);
      box.textContent = "";
      items.forEach((r) => {
        const a = document.createElement("a"); a.href = "#";
        const s = document.createElement("span"); s.className = "sym"; s.textContent = r.s;
        const n = document.createElement("span"); n.className = "nm"; n.textContent = r.n;
        a.append(s, n); a.addEventListener("click", (e) => { e.preventDefault(); add(r.s); });
        box.appendChild(a);
      });
      box.classList.toggle("open", items.length > 0);
    });
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") add(items[0] ? items[0].s : inp.value.trim()); });
  }

  const opt = (p) => p.catch(() => null);
  let range = "1Y";
  async function go() {
    picker();
    const out = $("out");
    if (!syms.length) { out.innerHTML = '<p class="empty">Add a ticker above to start.</p>'; return; }
    out.innerHTML = '<p class="loading">Loading…</p>';
    const data = await Promise.all(syms.map(async (s) => {
      const k = N.fkey(s);
      const sP = opt(N.data(`s/${k}.json`));
      const want = (key) => sP.then((S) => (!S || !S.has || S.has[key] ? opt(N.data(`${key}/${k}.json`)) : null));
      const [S, F, H, I, lq] = await Promise.all([sP, want("f"), opt(C.loadHistory(s)), want("i"), N.liveQuote(s)]);
      const q = lq && lq.q;
      return { s, S, F, H, I, q, row: (S && S.row) || {} };
    }));
    const quotes = { q: Object.fromEntries(data.filter((d) => d.q).map((d) => [d.s, d.q])) };
    out.innerHTML = "";

    // ---- indexed performance
    const card = document.createElement("div"); card.className = "card";
    card.innerHTML = `<div class="card-head"><div><h2>Price performance</h2><p class="card-sub">Each line starts at 0% at the beginning of the range. Price return only.</p></div><div class="seg"></div></div><div class="ch"></div>`;
    out.appendChild(card);
    const seg = card.querySelector(".seg");
    seg.innerHTML = ["1M", "3M", "6M", "YTD", "1Y", "2Y", "5Y", "10Y", "Max"].map((r) => `<button data-v="${r}" class="${r === range ? "on" : ""}">${r}</button>`).join("");
    const drawPerf = () => {
      const series = data.map((d, i) => {
        if (!d.H || !(d.H.daily.t.length || d.H.weekly.t.length)) return { name: d.s + " (no history)", t: [], v: [], color: C.SERIES[i] };
        const r = C.sliceRange(d.H, range);
        return { name: d.s, t: r.t, v: r.c, color: C.SERIES[i] };
      });
      // align starts so every line begins at the latest common start date
      const start = Math.max(...series.filter((s) => s.t.length).map((s) => s.t[0]));
      for (const s of series) {
        const i0 = s.t.findIndex((t) => t >= start);
        if (i0 < 0) { s.t = []; s.v = []; continue; }
        s.t = s.t.slice(i0); const base = s.v[i0]; s.v = s.v.slice(i0).map((v) => (v && base ? (v / base - 1) * 100 : null));
      }
      C.timeChart(card.querySelector(".ch"), series, { height: 340, zeroLine: true, yFmt: (v) => v.toFixed(0) + "%", tipFmt: (v) => N.fmtPct(v, 1) });
    };
    seg.addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b) return; range = b.dataset.v; seg.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b)); drawPerf(); });
    drawPerf();
    let rt; addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(drawPerf, 150); });

    // ---- side-by-side table
    const anyStock = data.some((d) => !(d.S && d.S.etf));
    const lastOf = (arr) => (arr || []).slice().reverse().find((x) => x !== null && x !== undefined);
    const groups = [
      ["Snapshot", [
        ["Price", (d) => (quotes && quotes.q[d.s] ? quotes.q[d.s][0] : d.row.p), "$p", null],
        ["Market cap / net assets", (d) => (d.S && d.S.etf ? d.row.aum : (quotes && quotes.q[d.s] && quotes.q[d.s][3] ? quotes.q[d.s][3] * 1e9 : d.row.m)), "$", null],
        ["Sector / category", (d) => (d.S && d.S.etf ? d.row.cat : d.row.sec), "txt", null],
      ]],
      ["Returns", [["1 month", (d) => d.row.m1, "%", 1], ["Year to date", (d) => d.row.ytd, "%", 1], ["1 year", (d) => d.row.y1, "%", 1], ["5 years", (d) => d.row.y5, "%", 1],
        ["Volatility (1y)", (d) => d.row.vol ?? (d.S && d.S.trail && d.S.trail.vol), "%", -1]]],
    ];
    if (anyStock) groups.push(
      ["Valuation", [["P/E (TTM)", (d) => d.row.pe, "x", -1], ["Forward P/E", (d) => d.row.fpe, "x", -1], ["Price / sales", (d) => d.row.ps, "x", -1],
        ["EV / EBITDA", (d) => d.row.evebitda, "x", -1], ["FCF yield", (d) => d.row.fcfy, "%", 1]]],
      ["Profitability", [["Gross margin", (d) => d.row.gm, "%", 1], ["Operating margin", (d) => d.row.om, "%", 1], ["Net margin", (d) => d.row.nm, "%", 1],
        ["Return on equity", (d) => d.row.roe, "%", 1], ["Return on invested capital", (d) => d.row.roic, "%", 1]]],
      ["Growth", [["Revenue (TTM)", (d) => d.F && d.F.ttm && d.F.ttm.rev, "$", 1], ["Revenue CAGR 3y", (d) => d.F && d.F.g && d.F.g.rev3, "%", 1],
        ["Revenue CAGR 5y", (d) => d.row.rev5, "%", 1], ["EPS CAGR 5y", (d) => d.row.eps5, "%", 1]]],
      ["Balance sheet", [["Debt / equity", (d) => d.row.de, "x", -1], ["Net debt / EBITDA", (d) => d.row.ndebitda, "x", -1], ["Current ratio", (d) => d.row.cr, "x", 1]]],
      ["Dividends", [["Yield", (d) => d.row.dy ?? (d.row.yld), "%", 1], ["Payout ratio", (d) => d.row.payout, "%", null], ["Years of increases", (d) => d.row.dstreak, "n", 1]]],
      ["Quality", [["Moat indicators (0–100)", (d) => d.row.moat, "n", 1], ["Piotroski F-score (0–9)", (d) => d.row.f, "n", 1], ["Altman Z-score", (d) => d.row.z, "n", 1],
        ["Beta", (d) => d.row.beta, "n", null], ["Short % of float", (d) => d.row.short, "%", null]]],
    );
    else groups.push(["Fund", [["Expense ratio", (d) => d.row.er, "%", -1], ["Yield", (d) => d.row.yld, "%", 1], ["Net assets", (d) => d.row.aum, "$", 1]]]);
    const fmt = (v, u) => {
      if (u === "txt") return N.esc(v || "—");
      if (!N.isNum(v)) return "—";
      if (u === "$") return N.fmtMoney(v); if (u === "$p") return "$" + N.fmtPrice(v);
      if (u === "%") return v.toFixed(u === "%" && Math.abs(v) < 10 ? 2 : 1) + "%"; if (u === "x") return v.toFixed(1) + "x";
      return Number.isInteger(v) ? String(v) : v.toFixed(2);
    };
    const tcard = document.createElement("div"); tcard.className = "card";
    tcard.innerHTML = `<h2>Side by side</h2><p class="card-sub">A dot marks the best value in each row where higher or lower is clearly better. That's one lens, not a verdict.</p>
      <div class="tbl-wrap"><table class="data"><thead><tr><th class="l"></th>${data.map((d, i) => `<th><span style="display:inline-block;width:12px;border-top:2px solid ${C.SERIES[i]};vertical-align:3px;margin-right:5px"></span>${N.esc(d.s)}</th>`).join("")}</tr></thead><tbody>
      ${groups.map(([g, lines]) => `<tr><td class="l" colspan="${data.length + 1}" style="font-family:var(--sans);font-weight:700;font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--ink-muted);padding-top:14px">${g}</td></tr>` +
        lines.map(([lab, get, u, better]) => {
          const vals = data.map((d) => { try { return get(d); } catch (e) { return null; } });
          const nums = vals.filter(N.isNum);
          const best = better && nums.length > 1 ? (better > 0 ? Math.max(...nums) : Math.min(...nums.filter((v) => !(u === "x" && v <= 0)))) : null;
          return `<tr><td class="l name">${lab}</td>${vals.map((v) => `<td class="${best !== null && v === best ? "best" : ""}">${fmt(v, u)}</td>`).join("")}</tr>`;
        }).join("")).join("")}
      </tbody></table></div>`;
    out.appendChild(tcard);

    // ---- revenue and margin history
    const withF = data.filter((d) => d.F && d.F.a && d.F.a.rev);
    if (withF.length) {
      const fc = document.createElement("div"); fc.className = "grid two";
      fc.innerHTML = `<div class="card"><h2>Revenue growth</h2><p class="card-sub">Annual revenue indexed to 100 in the first common fiscal year.</p><div class="c1"></div></div>
        <div class="card"><h2>Operating margin</h2><p class="card-sub">Operating income ÷ revenue, by fiscal year.</p><div class="c2"></div></div>`;
      out.appendChild(fc);
      const yrs = (d) => (d.F.a.end || d.F.a.y.map((y) => y + "-12-31")).map((e) => Date.parse(e));
      const first = Math.max(...withF.map((d) => d.F.a.y.find((y, i) => d.F.a.rev[i]) || 0));
      const s1 = withF.map((d) => {
        const i0 = d.F.a.y.findIndex((y) => y >= first), base = d.F.a.rev[i0];
        return { name: d.s, t: yrs(d).slice(i0), v: d.F.a.rev.slice(i0).map((v) => (v && base > 0 ? (v / base) * 100 : null)), color: C.SERIES[syms.indexOf(d.s)] };
      });
      const s2 = withF.map((d) => ({ name: d.s, t: yrs(d), v: d.F.r.om, color: C.SERIES[syms.indexOf(d.s)] }));
      const draw2 = () => {
        C.timeChart(fc.querySelector(".c1"), s1, { height: 240, baseline: 100, yFmt: (v) => v.toFixed(0), tipFmt: (v) => v.toFixed(0), dateFmt: (t) => "FY " + new Date(t).getUTCFullYear() });
        C.timeChart(fc.querySelector(".c2"), s2, { height: 240, zeroLine: true, yFmt: (v) => v.toFixed(0) + "%", tipFmt: (v) => v.toFixed(1) + "%", dateFmt: (t) => "FY " + new Date(t).getUTCFullYear() });
      };
      draw2();
      addEventListener("resize", () => setTimeout(draw2, 160));
    }
  }
  go();
})();

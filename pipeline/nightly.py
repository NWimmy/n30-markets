"""Nightly build (runs after the US close). Each step is isolated so one failing source
doesn't sink the rest; the published copy from the previous night is the starting cache.

  python nightly.py                     # full nightly
  python nightly.py --only macro,compose
  python nightly.py --hist-budget 500 --info-budget 600 --sec-budget 600   # (seconds / counts)
"""
from __future__ import annotations

import argparse
import bisect
import io
import statistics as st
import time
import traceback
from datetime import date, timedelta

import pandas as pd

import history
import refdata as R
import sec
import yinfo
from common import OUT_DATA, get, get_json, iso_now, log, today_et, num, read_json, rnd, safe_name, write_json

# ------------------------------------------------------------------ macro (FRED, keyless CSV)
FRED_CSV = "https://fred.stlouisfed.org/graph/fredgraph.csv?id={}&cosd={}"
MACRO = [
    # id, label, group, transform, units
    ("DFF", "Fed funds rate", "Rates", None, "%"),
    ("DGS3MO", "3-month Treasury", "Rates", None, "%"),
    ("DGS2", "2-year Treasury", "Rates", None, "%"),
    ("DGS10", "10-year Treasury", "Rates", None, "%"),
    ("DGS30", "30-year Treasury", "Rates", None, "%"),
    ("T10Y2Y", "10y minus 2y spread", "Rates", None, "pts"),
    ("T10Y3M", "10y minus 3m spread", "Rates", None, "pts"),
    ("MORTGAGE30US", "30-year mortgage rate", "Rates", None, "%"),
    ("DFII10", "10-year real yield (TIPS)", "Rates", None, "%"),
    ("CPIAUCSL", "CPI inflation", "Inflation", "yoy", "% y/y"),
    ("CPILFESL", "Core CPI inflation", "Inflation", "yoy", "% y/y"),
    ("PCEPILFE", "Core PCE inflation", "Inflation", "yoy", "% y/y"),
    ("T5YIE", "5-year breakeven inflation", "Inflation", None, "%"),
    ("PPIFIS", "Producer prices (final demand)", "Inflation", "yoy", "% y/y"),
    ("UNRATE", "Unemployment rate", "Labor", None, "%"),
    ("PAYEMS", "Nonfarm payrolls, monthly change", "Labor", "diff", "K jobs"),
    ("ICSA", "Initial jobless claims", "Labor", None, "claims"),
    ("CIVPART", "Labor force participation", "Labor", None, "%"),
    ("A191RL1Q225SBEA", "Real GDP growth (annualized)", "Growth", None, "% q/q ann."),
    ("INDPRO", "Industrial production", "Growth", "yoy", "% y/y"),
    ("RSAFS", "Retail sales", "Growth", "yoy", "% y/y"),
    ("UMCSENT", "Consumer sentiment (U. Michigan)", "Growth", None, "index"),
    ("HOUST", "Housing starts", "Growth", None, "K units ann."),
    ("CSUSHPINSA", "Home prices (Case-Shiller)", "Growth", "yoy", "% y/y"),
    ("M2SL", "M2 money supply", "Money & credit", "yoy", "% y/y"),
    ("WALCL", "Fed balance sheet", "Money & credit", None, "$M"),
    ("BAMLH0A0HYM2", "High-yield credit spread", "Money & credit", None, "pts"),
    ("NFCI", "Financial conditions (Chicago Fed)", "Money & credit", None, "index"),
    ("RECPROUSM156N", "Recession probability (smoothed)", "Recession", None, "%"),
    ("SAHMREALTIME", "Sahm rule indicator", "Recession", None, "pts"),
    ("USREC", "US recession (NBER)", "Recession", None, "flag"),
]
CURVE = [("DGS1MO", "1M"), ("DGS3MO", "3M"), ("DGS6MO", "6M"), ("DGS1", "1Y"), ("DGS2", "2Y"), ("DGS3", "3Y"),
         ("DGS5", "5Y"), ("DGS7", "7Y"), ("DGS10", "10Y"), ("DGS20", "20Y"), ("DGS30", "30Y")]


def fred(series_id, start="1990-01-01"):
    r = get(FRED_CSV.format(series_id, start), retries=3, timeout=60)
    df = pd.read_csv(io.StringIO(r.text))
    df.columns = ["date", "v"]
    df["v"] = pd.to_numeric(df["v"], errors="coerce")
    df = df.dropna()
    df["date"] = pd.to_datetime(df["date"])
    return df.set_index("date")["v"]


def build_macro():
    out = {"asof": iso_now(), "series": {}, "curve": {}}
    for sid, label, group, tf, units in MACRO:
        try:
            s = fred(sid)
        except Exception as e:
            log("FRED failed", sid, str(e)[:80]); continue
        freq = pd.infer_freq(s.index[-12:]) or ""
        if tf == "yoy":
            per = 12 if len(s) and (s.index[-1] - s.index[-13]).days > 300 else 4
            s = (s / s.shift(per) - 1) * 100
        elif tf == "diff":
            s = s.diff()
        s = s.dropna()
        daily = len(s) > 2 and (s.index[-1] - s.index[-2]).days <= 4
        if daily:  # keep long history weekly, last 2 years daily
            cut = s.index[-1] - pd.Timedelta(days=730)
            s = pd.concat([s[s.index < cut].resample("W-FRI").last().dropna(), s[s.index >= cut]])
        out["series"][sid] = {
            "n": label, "g": group, "u": units, "daily": daily,
            "t": [d.strftime("%Y-%m-%d") for d in s.index], "v": [rnd(float(x), 3) for x in s],
        }
    for sid, lab in CURVE:
        try:
            s = fred(sid, (today_et() - timedelta(days=800)).isoformat())
        except Exception:
            continue
        last = s.index[-1]
        pick = lambda days: float(s[s.index <= last - pd.Timedelta(days=days)].iloc[-1]) if (s.index <= last - pd.Timedelta(days=days)).any() else None
        out["curve"][lab] = {"now": rnd(float(s.iloc[-1]), 3), "d": last.strftime("%Y-%m-%d"),
                             "m1": rnd(pick(30), 3), "y1": rnd(pick(365), 3), "y2": rnd(pick(730), 3)}
    write_json(OUT_DATA / "macro.json", out)
    log(f"macro: {len(out['series'])} series, curve {len(out['curve'])} points")


# ------------------------------------------------------------------ earnings calendar (Nasdaq)
def build_earnings():
    rows, recent = [], []
    today = today_et()
    for off in range(-7, 15):
        d = today + timedelta(days=off)
        if d.weekday() >= 5:
            continue
        try:
            j = get_json(f"https://api.nasdaq.com/api/calendar/earnings?date={d.isoformat()}", retries=2)
            rs = (j.get("data") or {}).get("rows") or []
        except Exception:
            continue
        for r in rs:
            sym = R.from_nasdaq(r.get("symbol", ""))
            if off < 0:
                recent.append(sym)
                continue
            rows.append({"d": d.isoformat(), "s": sym, "n": r.get("name"), "t": r.get("time"),
                         "m": num(r.get("marketCap")), "eps": num(r.get("epsForecast")),
                         "q": r.get("fiscalQuarterEnding"), "k": num(r.get("noOfEsts"))})
        time.sleep(0.3)
    rows.sort(key=lambda r: (r["d"], -(r["m"] or 0)))
    write_json(OUT_DATA / "ref" / "earnings.json", {"asof": iso_now(), "rows": rows, "recent": recent})
    log(f"earnings: {len(rows)} upcoming, {len(recent)} reported in the last week")
    return recent


# ------------------------------------------------------------------ composition
YAHOO_TO_GICS = {
    "Technology": "Information Technology", "Healthcare": "Health Care", "Financial Services": "Financials",
    "Consumer Cyclical": "Consumer Discretionary", "Consumer Defensive": "Consumer Staples",
    "Basic Materials": "Materials", "Communication Services": "Communication Services", "Industrials": "Industrials",
    "Energy": "Energy", "Real Estate": "Real Estate", "Utilities": "Utilities",
}
NASDAQ_TO_GICS = {
    "Technology": "Information Technology", "Health Care": "Health Care", "Finance": "Financials",
    "Consumer Discretionary": "Consumer Discretionary", "Consumer Staples": "Consumer Staples",
    "Basic Materials": "Materials", "Telecommunications": "Communication Services", "Industrials": "Industrials",
    "Energy": "Energy", "Real Estate": "Real Estate", "Utilities": "Utilities",
}
FINANCIAL = {"Financials"}

# Reporting currencies of SEC filers we may not see in Yahoo's batch quote (it omits some).
COMMON_CURRENCIES = ["EUR", "JPY", "GBP", "CAD", "CHF", "TWD", "CNY", "HKD", "KRW", "INR", "BRL", "MXN", "DKK",
                     "SEK", "NOK", "AUD", "ZAR", "ILS", "SGD", "CLP", "COP", "ARS", "IDR", "PHP", "TRY"]

SCREEN_COLS = ["s", "n", "sec", "ind", "m", "p", "pe", "fpe", "peg", "ps", "pb", "evebitda", "fcfy", "dy", "payout",
               "dstreak", "revg", "rev5", "eps5", "gm", "om", "nm", "roe", "roic", "de", "ndebitda", "cr", "beta", "vol",
               "w1", "m1", "m3", "ytd", "y1", "y5", "off52", "rsi", "a200", "short", "inst", "tgtup", "recm", "f", "z",
               "moat", "ctry", "adv", "idx"]
# Columns the Screener's default ("Overview") view needs -- keep in step with COLSETS.Overview and
# CORE_KEYS in site/assets/screener.js.
SCREEN_CORE = ["s", "n", "sec", "ind", "m", "p", "pe", "dy", "y1", "moat", "idx"]


def div_streak(sym):
    ev = read_json(history.hdir(sym) / "ev.json")
    if not ev or not ev.get("div"):
        return None, None
    # Compare each calendar year's AVERAGE regular payment, not its total: a year with a 5th or a
    # missing payment (timing) otherwise looks like a raise followed by a cut. Payments far from the
    # year's median are dropped first -- specials, and Yahoo's occasional doubled or half-adjusted
    # entries (Coca-Cola 2001, P&G 1983), which used to cut 60-year streaks to 20-odd.
    pays = {}
    for t, amt in ev["div"]:
        if amt:
            pays.setdefault(t // 10000, []).append(amt)
    by = {}
    for y, v in pays.items():
        med = st.median(v)
        reg = [x for x in v if med / 1.5 < x < med * 1.5] or v
        by[y] = sum(reg) / len(reg)
    last_full = today_et().year - 1
    years = sorted(y for y in by if y <= last_full)
    if not years or years[-1] != last_full:
        return 0, by
    streak = 0
    for y in range(last_full, years[0], -1):
        if by.get(y - 1) and by.get(y, 0) > by[y - 1] * 1.001:
            streak += 1
        else:
            break
    return streak, by


def _fresh_valuation(i, fq, m):
    """Price-based fields from tonight's batch quote (fq), falling back to the stored per-company
    record (i). P/S and EV/EBITDA aren't in the batch quote, so the stored ratios are rescaled by
    the change in market cap (currency-neutral: works for foreign filers too)."""
    out = {k: (fq.get(k) if fq else i.get(k)) for k in ("pe", "fpe", "pb", "dy")}
    old_m = i.get("mcap")
    scale = m / old_m if m and old_m else None
    out["ps"] = rnd(i["ps"] * scale, 3) if i.get("ps") is not None and scale else i.get("ps")
    ev = i.get("ev")
    if i.get("evebitda") is not None and ev and m and old_m:
        new_ev = ev + (m - old_m)
        out["evebitda"] = rnd(i["evebitda"] * new_ev / ev, 3) if new_ev > 0 else None
    else:
        out["evebitda"] = i.get("evebitda")
    for k in ("pe", "fpe", "pb", "dy"):
        if out[k] is not None:
            out[k] = rnd(out[k], 3)
    return out


def _foreign_valuation(f, m, fx):
    """P/S, P/B, EV/EBITDA and FCF yield for a company that reports in another currency, from its SEC
    figures converted to dollars. Yahoo's versions divide the dollar market cap by revenue or book
    value in the local currency (Toyota's P/S came out 0.005)."""
    if not (f and m and fx):
        return {}
    ttm, a = f.get("ttm", {}), f.get("a", {})
    last = lambda arr: next((x for x in reversed(arr or []) if x is not None), None)
    out = {}
    if ttm.get("rev") and ttm["rev"] > 0:
        out["ps"] = rnd(m / (ttm["rev"] * fx), 3)
    if ttm.get("equity"):
        out["pb"] = rnd(m / (ttm["equity"] * fx), 3)
    oi, da = ttm.get("oi") if ttm.get("oi") is not None else last(a.get("oi")), last(a.get("da"))
    if oi is not None and da is not None and oi + da > 0:
        ev = m + ((ttm.get("debt") or 0) - (ttm.get("cash") or 0)) * fx
        out["evebitda"] = rnd(ev / ((oi + da) * fx), 3) if ev > 0 else None
    if ttm.get("fcf") is not None and last(a.get("capex")) is not None:  # fcf = ocf without capex otherwise
        out["fcfy"] = rnd(ttm["fcf"] * fx / m * 100, 2)
    return out


# Values outside these ranges come from a near-zero denominator (a company with almost no revenue,
# earnings or equity) or a data error, and would otherwise sort to the top of every Screener column.
SANE = {"pe": (0, 2000), "fpe": (-2000, 2000), "peg": (0, 50), "ps": (0, 500), "pb": (-500, 1000),
        "evebitda": (-500, 1000), "fcfy": (-200, 200), "dy": (0, 100), "payout": (0, 1000),
        "gm": (-500, 100), "om": (-1000, 100), "nm": (-1000, 200), "roe": (-1000, 1000),
        "roic": (-1000, 1000), "cr": (0, 100), "vol": (0, 500), "short": (0, 100), "inst": (0, 100.5),
        "tgtup": (-100, 1000), "z": (-50, 100)}


def _sane(row):
    for k, (lo, hi) in SANE.items():
        v = row.get(k)
        if v is not None and not (lo <= v <= hi):
            row[k] = None
    for k in ("pe", "fpe", "peg", "ps", "pb", "evebitda"):  # an exact 0 is a rounding artifact
        if row.get(k) == 0:
            row[k] = None
    return row


def _has(sym):
    """Which per-symbol files exist, so the ticker page only requests those (no 404s for an ETF's
    SEC financials, or news that was never fetched for a small cap)."""
    k = safe_name(sym)
    return {d: (OUT_DATA / d / f"{k}.json").exists() for d in ("i", "f", "n")}


def compose(stocks, etfs, yq=None, fx=None):
    yq, fx = yq or {}, fx or {"USD": 1.0}
    trail = (read_json(OUT_DATA / "ref" / "trail.json") or {}).get("t", {})
    gics = R.gics()
    rows, by_ind = [], {}
    commons = {s: q for s, q in stocks.items() if q["common"] and q["p"]}
    for s, q in commons.items():
        k = safe_name(s)
        i = read_json(OUT_DATA / "i" / f"{k}.json") or {}
        f = read_json(OUT_DATA / "f" / f"{k}.json") or {}
        t = trail.get(s, {})
        g = gics.get(s, {})
        p = q["p"]
        m = q["m"] or i.get("mcap")
        sector = g.get("sec") or YAHOO_TO_GICS.get(i.get("sector")) or NASDAQ_TO_GICS.get(q.get("sec"))
        industry = g.get("sub") or i.get("industry") or q.get("ind")
        ttm, rr, gg, sc = f.get("ttm", {}), f.get("r", {}), f.get("g", {}), f.get("sc", {})
        same_cur = (f.get("cur") in (None, "USD"))
        fcur = f.get("cur") or (yq.get(s) or {}).get("fcur") or "USD"
        fcfy = rnd(ttm["fcf"] / m * 100, 2) if same_cur and ttm.get("fcf") is not None and m else None
        z = sec.altman_z(f.get("a", {}), m, financial=sector in FINANCIAL) if f and same_cur else None
        streak, _ = div_streak(s)
        val = _fresh_valuation(i, yq.get(s), m)
        foreign = {}
        if fcur != "USD":
            # Yahoo's sales / book / EBITDA ratios mix currencies: recompute from SEC figures in dollars,
            # or drop them when there's no SEC record or exchange rate to do it with.
            foreign = _foreign_valuation(f, m, fx.get(fcur)) if not same_cur else {}
            for k in ("ps", "pb", "evebitda"):
                val[k] = foreign.get(k)
            if foreign.get("fcfy") is not None:
                fcfy = foreign["fcfy"]
        ret = lambda key: rnd((p / t[key] - 1) * 100, 2) if t.get(key) else None
        last = lambda arr: next((x for x in reversed(arr or []) if x is not None), None)
        row = {
            "s": s, "n": i.get("name") or g.get("n") or q["n"], "sec": sector, "ind": industry, "m": m, "p": p,
            "pe": val["pe"], "fpe": val["fpe"], "peg": i.get("peg") or (rnd(val["pe"] / gg["eps5"], 2) if val["pe"] and val["pe"] > 0 and (gg.get("eps5") or 0) > 0 else None), "ps": val["ps"], "pb": val["pb"],
            "evebitda": val["evebitda"], "fcfy": fcfy, "dy": val["dy"], "payout": i.get("payout"), "dstreak": streak,
            "revg": i.get("revg"), "rev5": gg.get("rev5"), "eps5": gg.get("eps5"),
            "gm": i.get("gm") if i.get("gm") is not None else last(rr.get("gm")),
            "om": i.get("om") if i.get("om") is not None else last(rr.get("om")),
            "nm": i.get("nm") if i.get("nm") is not None else last(rr.get("nm")),
            "roe": i.get("roe") if i.get("roe") is not None else last(rr.get("roe")),
            "roic": last(rr.get("roic")), "de": rnd(i["de"] / 100, 2) if i.get("de") is not None else last(rr.get("de")),
            "ndebitda": last(rr.get("nd_ebitda")), "cr": i.get("cr"),
            "beta": t.get("beta") if t.get("beta") is not None else i.get("beta"), "vol": t.get("vol"),
            "w1": ret("w1"), "m1": ret("m1"), "m3": ret("m3"), "ytd": ret("ytd"), "y1": ret("y1"), "y5": ret("y5"),
            "off52": rnd((p / t["hi52"] - 1) * 100, 1) if t.get("hi52") else None, "rsi": t.get("rsi"),
            "a200": (1 if p > t["ma200"] else 0) if t.get("ma200") else None,
            "short": i.get("short"), "inst": i.get("inst"),
            "tgtup": rnd((i["tgt"] / p - 1) * 100, 1) if i.get("tgt") and p else None, "recm": i.get("recm"),
            "f": (sc.get("f") or {}).get("score"), "z": (z or {}).get("score"), "moat": (sc.get("q") or {}).get("score"),
            "ctry": q.get("ctry") or i.get("country"), "adv": t.get("adv"), "idx": g.get("idx"),
        }
        rows.append(_sane(row))
        if industry:
            by_ind.setdefault(industry, []).append(row)

    # A second share class outside the S&P indexes (HEI.A, BF.A...) has no GICS entry of its own:
    # give it the sector and industry of its listed sibling.
    by_co = {}
    for r in rows:
        if r["sec"]:
            by_co.setdefault(R.company_key(commons[r["s"]]["n"]), r)
    for r in rows:
        sib = None if r["sec"] else by_co.get(R.company_key(commons[r["s"]]["n"]))
        if sib:
            r["sec"] = sib["sec"]
            if not r["ind"] and sib["ind"]:
                r["ind"] = sib["ind"]
                by_ind.setdefault(r["ind"], []).append(r)

    # per-ticker summary: screener row, Altman Z, dividend streak, sector percentiles and peers
    pct_keys = ["pe", "ps", "evebitda", "fcfy", "dy", "gm", "om", "nm", "roe", "roic", "rev5", "y1"]
    by_sec = {}
    for r in rows:
        by_sec.setdefault(r["sec"], []).append(r)
    stats = {}
    for sec_name, grp in by_sec.items():
        for k in pct_keys:
            vals = sorted(x[k] for x in grp if x[k] is not None)
            stats[(sec_name, k)] = (vals, rnd(st.median(vals), 2) if len(vals) >= 5 else None)
    for r in rows:
        peers = sorted((x for x in by_ind.get(r["ind"], []) if x["s"] != r["s"]),
                       key=lambda x: abs((x["m"] or 0) - (r["m"] or 0)))[:8]
        pcts, med = {}, {}
        for k in pct_keys:
            vals, md = stats.get((r["sec"], k), ([], None))
            med[k] = md
            if r[k] is not None and len(vals) >= 10:
                pcts[k] = round(bisect.bisect_left(vals, r[k]) / len(vals) * 100)
        write_json(OUT_DATA / "s" / f"{safe_name(r['s'])}.json", {
            "row": r, "peers": [[p_[c] for c in SCREEN_COLS] for p_ in peers], "cols": SCREEN_COLS,
            "pct": pcts, "secmed": med, "trail": trail.get(r["s"]), "has": _has(r["s"]),
        })
    write_json(OUT_DATA / "screener.json", {"asof": iso_now(), "cols": SCREEN_COLS,
                                            "rows": [[r[c] for c in SCREEN_COLS] for r in rows]})
    # Default Screener view only (~1/5 the size); the page fetches the full file on first filter,
    # column-set change, sort on another column or CSV download.
    write_json(OUT_DATA / "screener_core.json", {"asof": iso_now(), "cols": SCREEN_CORE,
                                                 "rows": [[r[c] for c in SCREEN_CORE] for r in rows]})
    log(f"compose: screener {len(rows)} rows")

    # ETFs
    ecols = ["s", "n", "p", "cat", "family", "aum", "er", "yld", "w1", "m1", "ytd", "y1", "y5", "vol", "adv"]
    erows = []
    for s, q in etfs.items():
        if s in stocks or not q["p"]:
            continue
        i = read_json(OUT_DATA / "i" / f"{safe_name(s)}.json") or {}
        t = trail.get(s, {})
        p = q["p"]
        ret = lambda key: rnd((p / t[key] - 1) * 100, 2) if t.get(key) else None
        e = {"s": s, "n": i.get("name") or q["n"], "p": p, "cat": i.get("cat"), "family": i.get("family"),
             "aum": i.get("aum"), "er": i.get("er"), "yld": i.get("yld"), "w1": ret("w1"), "m1": ret("m1"),
             "ytd": ret("ytd"), "y1": ret("y1") if t.get("y1") else q.get("r1y"), "y5": ret("y5"), "vol": t.get("vol"),
             "adv": t.get("adv")}
        erows.append([e[c] for c in ecols])
        write_json(OUT_DATA / "s" / f"{safe_name(s)}.json", {"row": e, "trail": t, "etf": True, "has": _has(s)})
    write_json(OUT_DATA / "etfs.json", {"asof": iso_now(), "cols": ecols, "rows": erows})
    log(f"compose: ETFs {len(erows)} rows")

    # search index: symbol, name, type, market cap (B) for ranking
    uni = [[r["s"], r["n"], "S", rnd((r["m"] or 0) / 1e9, 2)] for r in rows]
    uni += [[e[0], e[1], "E", rnd((e[5] or 0) / 1e9, 2)] for e in erows]
    uni.sort(key=lambda x: x[0])
    write_json(OUT_DATA / "ref" / "universe.json", {"asof": iso_now(), "u": uni})


# ------------------------------------------------------------------ main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", default="")
    ap.add_argument("--hist-full", type=int, default=800, help="symbols given a full-history refresh")
    ap.add_argument("--info-budget", type=int, default=2100, help="seconds for Yahoo details")
    ap.add_argument("--sec-budget", type=int, default=1500, help="seconds for SEC fundamentals")
    ap.add_argument("--sec-rotation", type=int, default=250, help="oldest SEC records re-checked regardless of filings")
    ap.add_argument("--sec-syms", default="", help="debug: run the SEC step for just these symbols")
    ap.add_argument("--news-top", type=int, default=1200, help="largest N stocks get fresh headlines")
    a = ap.parse_args()
    only = set(filter(None, a.only.split(",")))
    want = lambda step: not only or step in only

    t0 = time.time()
    stocks, etfs = R.nasdaq_stocks(), R.nasdaq_etfs()
    log(f"universe: {len(stocks)} stocks, {len(etfs)} ETFs")
    # Live prices AND valuation fields (P/E, forward P/E, P/B, dividend yield, market cap...) for every
    # symbol in ~13 batch requests. Nasdaq's prices are a day behind (see refdata.yahoo_quotes); the
    # valuation fields keep every stock's multiples fresh nightly, while the slow per-company
    # lookups (yinfo) only have to supply fundamentals, ownership and fund details.
    try:
        yq = R.yahoo_quotes(list(stocks) + [e for e in etfs if e not in stocks], extended=True)
    except Exception as e:
        log("Yahoo batch quotes failed:", e)
        yq = {}
    R.apply_live_quotes(stocks, etfs, live=yq)
    # Exchange rates for companies that report in another currency (foreign valuation ratios).
    try:
        fx = R.fx_to_usd({v.get("fcur") for v in yq.values()} | set(COMMON_CURRENCIES))
        log(f"fx: {len(fx) - 1} currencies")
    except Exception as e:
        log("fx rates failed:", e); fx = {"USD": 1.0}
    if want("gics"):
        meta = read_json(OUT_DATA / "ref" / "gics.json") or {}
        if not meta or meta.get("asof", "")[:10] <= (today_et() - timedelta(days=6)).isoformat():
            R.gics(refresh=True)
    recent = []
    steps = [
        ("earnings", lambda: recent.extend(build_earnings() or [])),
        ("macro", build_macro),
        ("history", lambda: history.run(stocks, etfs, full_budget=a.hist_full, live=yq)),
        # SEC (data.sec.gov) runs between the two Yahoo-heavy steps: right after the history step
        # Yahoo rate-limits hard, and the per-company lookups used to spend most of their budget
        # in one-minute pauses.
        ("sec", lambda: sec.run(sorted(((s, q["m"]) for s, q in stocks.items() if q["common"] and (q["m"] or 0) > 0),
                                       key=lambda x: -x[1]), recent, budget_s=a.sec_budget, rotation=a.sec_rotation,
                                only_syms=[x for x in a.sec_syms.split(",") if x] or None)),
        ("news", lambda: yinfo.news([s for s, _ in sorted(((s, q["m"] or 0) for s, q in stocks.items() if q["common"]),
                                                          key=lambda x: -x[1])[:a.news_top]])),
        ("info", lambda: yinfo.run(stocks, etfs, budget_s=a.info_budget, live=yq)),
        ("compose", lambda: compose(stocks, etfs, yq, fx)),
    ]
    status = {}
    for name, fn in steps:
        if not want(name):
            continue
        ts = time.time()
        try:
            fn(); status[name] = {"ok": True, "s": int(time.time() - ts)}
        except Exception as e:
            traceback.print_exc()
            status[name] = {"ok": False, "s": int(time.time() - ts), "err": str(e)[:300]}
    prev = read_json(OUT_DATA / "ref" / "status.json") or {}
    # hy: the latest year with daily price files (from the S&P 500's history). Pages load d{hy-2..hy}
    # instead of guessing from the calendar, so New Year's Day doesn't request files that don't exist.
    years = [int(p.stem[1:]) for p in (OUT_DATA / "h" / safe_name("^GSPC")).glob("d*.json") if p.stem[1:].isdigit()]
    prev.update({"asof": iso_now(), "last_run": status, "minutes": round((time.time() - t0) / 60, 1),
                 "hy": max(years) if years else None})
    write_json(OUT_DATA / "ref" / "status.json", prev, compact=False)
    log(f"nightly done in {(time.time() - t0) / 60:.1f} min: {status}")


if __name__ == "__main__":
    main()

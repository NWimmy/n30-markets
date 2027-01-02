"""Intraday market snapshot: runs every ~15 minutes during US trading hours.

Writes OUT_LIVE/snapshot.json (the Markets home page) and OUT_LIVE/quotes.json (a compact
latest-price table for every listed US stock and ETF, used by the ticker / screener / compare
pages to show fresher prices than the nightly files).

Yahoo is only used for the ~40 market tiles Nasdaq doesn't cover; everything else comes from
Nasdaq's two whole-market screener calls, which keeps this well inside Yahoo's rate limits.
"""
from __future__ import annotations

import sys
import warnings
from collections import defaultdict

import pandas as pd
import yfinance as yf

import refdata as R
from common import OUT_DATA, OUT_LIVE, iso_now, log, now_et, read_json, rnd, write_json

warnings.filterwarnings("ignore")

MIN_CAP_ALL = 300e6      # "all stocks" movers floor (filters out shells / penny names)
MIN_CAP_LARGE = 2e9      # "large & mid caps" movers floor
MIN_PRICE = 1.0


def tiles():
    syms = [t[0] for t in R.TILES]
    meta = {t[0]: t for t in R.TILES}
    daily = yf.download(syms, period="1y", interval="1d", progress=False, threads=True, auto_adjust=False)
    intra = yf.download(syms, period="5d", interval="15m", progress=False, threads=True, auto_adjust=False)
    out = []
    for s in syms:
        try:
            c = daily["Close"][s].dropna()
        except KeyError:
            continue
        if len(c) < 2:
            continue
        last, prev = float(c.iloc[-1]), float(c.iloc[-2])
        spark, sdate = [], None
        try:
            ic = intra["Close"][s].dropna()
            if len(ic):
                sdate = ic.index[-1].date()
                day = ic[[d.date() == sdate for d in ic.index]]
                spark = [rnd(v, 4) for v in day.tolist()]
                last = float(day.iloc[-1])
                # If the newest intraday session is newer than the daily table's last bar, the
                # daily "prev" is actually the previous session already.
                if c.index[-1].date() < sdate:
                    prev = float(c.iloc[-1])
        except KeyError:
            pass
        ytd_base = c[c.index.year < c.index[-1].year]  # latest session's year (see refs_from_closes)
        _, label, group, kind = meta[s]
        ref = lambda n: float(c.iloc[-1 - n]) if len(c) > n else None
        out.append({
            "s": s, "n": label, "g": group, "k": kind, "p": rnd(last, 4), "pv": rnd(prev, 4),
            "pc": rnd((last / prev - 1) * 100, 2) if prev else None,
            "r1m": rnd((last / ref(21) - 1) * 100, 2) if ref(21) else None,
            "rytd": rnd((last / float(ytd_base.iloc[-1]) - 1) * 100, 2) if len(ytd_base) else None,
            "r1y": rnd((last / float(c.iloc[0]) - 1) * 100, 2) if len(c) > 200 else None,
            "spark": spark, "sd": sdate.isoformat() if sdate else None,
        })
    return out


def trailing_refs(symbols):
    """Reference closes for trailing returns. Prefer the nightly table; fall back to Yahoo
    for any curated ETF the nightly hasn't covered yet (first run / bootstrap)."""
    base = (read_json(OUT_DATA / "ref" / "trail.json") or {}).get("t", {})
    missing = [s for s in symbols if s not in base]
    if missing:
        log(f"bootstrapping trailing refs for {len(missing)} symbols from Yahoo")
        d = yf.download([R.to_yahoo(s) for s in missing], period="13mo", interval="1d",
                        progress=False, threads=True, auto_adjust=False)
        for s in missing:
            try:
                c = d["Close"][R.to_yahoo(s)].dropna()
            except KeyError:
                continue
            if len(c) < 30:
                continue
            base[s] = refs_from_closes(c)
    return base


def refs_from_closes(c: pd.Series):
    """Reference closes keyed by horizon, as of the last completed session in `c`."""
    yr = c.index[-1].year
    prior = c[c.index.year < yr]
    def back(n):
        return rnd(float(c.iloc[-1 - n]), 4) if len(c) > n else None
    return {
        "d": c.index[-1].date().isoformat(), "c": rnd(float(c.iloc[-1]), 4),
        "w1": back(5), "m1": back(21), "m3": back(63), "m6": back(126), "y1": back(252),
        "ytd": rnd(float(prior.iloc[-1]), 4) if len(prior) else None,
        "ma50": rnd(float(c.tail(50).mean()), 4) if len(c) >= 50 else None,
        "ma200": rnd(float(c.tail(200).mean()), 4) if len(c) >= 200 else None,
        "hi52": rnd(float(c.tail(252).max()), 4), "lo52": rnd(float(c.tail(252).min()), 4),
    }


def live_returns(price, pc, ref):
    """Trailing returns using the live price. `ref` closes are as of the last completed session;
    if today's session is in progress the live price already contains today's move."""
    if not ref or price is None:
        return {}
    out = {}
    for k in ("w1", "m1", "m3", "ytd", "y1"):
        b = ref.get(k)
        out[k] = rnd((price / b - 1) * 100, 2) if b else None
    return out


def etf_rows(group, etfs, refs, with_parent=False):
    rows = []
    for item in group:
        sym, name = item[0], item[1]
        q = etfs.get(sym)
        if not q:
            continue
        row = {"s": sym, "n": name, "p": q["p"], "pc": q["pc"], **live_returns(q["p"], q["pc"], refs.get(sym))}
        if with_parent:
            row["sec"] = item[2]
        rows.append(row)
    return rows


def ensure_ref():
    """In CI the intraday job runs in a different repo from the nightly one: pull the nightly
    reference files (trailing returns, GICS map) from the published n30-markets site."""
    import os
    from common import get
    base = os.environ.get("N30_DATA_URL")
    if not base:
        return
    for name in ("trail.json", "gics.json"):
        try:
            r = get(base.rstrip("/") + "/ref/" + name, retries=2, timeout=60)
            (OUT_DATA / "ref").mkdir(parents=True, exist_ok=True)
            (OUT_DATA / "ref" / name).write_bytes(r.content)
        except Exception as e:
            log("could not fetch nightly ref", name, e)


SESSION_DONE = False  # set when the day's session is over (final snapshot out, or no session today)


def build(final_check=True):
    global SESSION_DONE
    ensure_ref()
    info = R.market_info()
    indicator = info.get("marketIndicator", "")
    trade_date = (info.get("trade_Date") or "")[:10]
    is_open = indicator == "Market Open"
    prev = read_json(OUT_LIVE / "snapshot.json") or {}
    if final_check and not is_open and prev.get("final") and prev.get("trade_date") == trade_date:
        log(f"market {indicator!r}; final snapshot for {trade_date} already published -> skip")
        SESSION_DONE = indicator != "Pre Market"
        return False
    if final_check and indicator == "Pre Market" and prev.get("final"):
        log("pre-market: keeping the previous session's final snapshot -> skip")
        return False

    log("fetching Nasdaq screeners")
    stocks = R.nasdaq_stocks()
    etfs = R.nasdaq_etfs()
    # Live prices from Yahoo (Nasdaq's screener is a day behind -- see refdata.yahoo_quotes).
    # A symbol Yahoo doesn't return keeps Nasdaq's value; if Yahoo fails outright, skip publishing
    # rather than put stale prices up under a fresh timestamp.
    n_live = R.apply_live_quotes(stocks, etfs)
    if n_live < 0.5 * len(stocks):
        log(f"only {n_live} live quotes -> not publishing a snapshot with stale prices")
        return False
    log(f"  {len(stocks)} stocks, {len(etfs)} ETFs")
    gics = R.gics()
    refs = trailing_refs(R.curated_etfs())
    full_refs = (read_json(OUT_DATA / "ref" / "trail.json") or {}).get("t", {})

    log("fetching market tiles")
    tile_rows = tiles()

    # ---- breadth across common stocks with a real market cap
    commons = {s: q for s, q in stocks.items() if q["common"] and q["p"] and q["p"] >= MIN_PRICE
               and (q["m"] or 0) >= MIN_CAP_ALL and q["pc"] is not None}
    adv = sum(1 for q in commons.values() if q["pc"] > 0)
    dec = sum(1 for q in commons.values() if q["pc"] < 0)
    upv = sum(q["v"] or 0 for q in commons.values() if q["pc"] > 0)
    dnv = sum(q["v"] or 0 for q in commons.values() if q["pc"] < 0)
    above50 = above200 = n_ma50 = n_ma200 = new_hi = new_lo = 0
    for s, q in commons.items():
        r = full_refs.get(s)
        if not r:
            continue
        if r.get("ma50"):
            n_ma50 += 1; above50 += q["p"] > r["ma50"]
        if r.get("ma200"):
            n_ma200 += 1; above200 += q["p"] > r["ma200"]
        if r.get("hi52") and q["p"] >= r["hi52"]:
            new_hi += 1
        if r.get("lo52") and q["p"] <= r["lo52"]:
            new_lo += 1
    breadth = {
        "n": len(commons), "adv": adv, "dec": dec, "unch": len(commons) - adv - dec,
        "upv": upv, "dnv": dnv,
        "pct50": rnd(above50 / n_ma50 * 100, 1) if n_ma50 > 500 else None,
        "pct200": rnd(above200 / n_ma200 * 100, 1) if n_ma200 > 500 else None,
        "hi": new_hi if n_ma50 > 500 else None, "lo": new_lo if n_ma50 > 500 else None,
    }

    # ---- movers
    def mover(s, q):
        return {"s": s, "n": q["n"], "p": q["p"], "pc": q["pc"], "v": q["v"], "m": q["m"]}
    large = [(s, q) for s, q in commons.items() if (q["m"] or 0) >= MIN_CAP_LARGE]
    by_pc = sorted(large, key=lambda x: x[1]["pc"])
    by_pc_all = sorted(commons.items(), key=lambda x: x[1]["pc"])
    active = sorted(commons.items(), key=lambda x: -(x[1]["v"] or 0) * (x[1]["p"] or 0))
    movers = {
        "gain": [mover(*x) for x in by_pc[::-1][:15]],
        "lose": [mover(*x) for x in by_pc[:15]],
        "gain_all": [mover(*x) for x in by_pc_all[::-1][:15]],
        "lose_all": [mover(*x) for x in by_pc_all[:15]],
        "active": [mover(*x) for x in active[:15]],
    }

    # ---- S&P 500 heatmap (GICS sector -> stocks) and S&P 1500 sub-industry moves
    # Companies with several share classes in the index (GOOGL/GOOG, FOXA/FOX, NWSA/NWS...) get one
    # tile: the quote feed reports the WHOLE company's market cap on every class, so separate tiles
    # would draw the company twice its size and double-weight it in sector/industry averages.
    # The class with the larger cap leads; the others ride along as [[sym, pc], ...].
    classes = defaultdict(list)
    for s, g in gics.items():
        q = stocks.get(s)
        if q and q["pc"] is not None and q["m"]:
            classes[(g["sec"], R.company_key(q.get("n") or s))].append(s)
    alt = {}  # lead symbol -> other classes; non-lead classes map to None (skipped)
    for syms in classes.values():
        if len(syms) > 1:
            syms.sort(key=lambda x: -stocks[x]["m"])
            alt[syms[0]] = [[x, stocks[x]["pc"]] for x in syms[1:]]
            for x in syms[1:]:
                alt[x] = None
    heat = defaultdict(list)
    sub = defaultdict(lambda: [0.0, 0.0, 0, None])  # cap*pc, cap, n, sector
    for s, g in gics.items():
        q = stocks.get(s)
        if not q or q["pc"] is None or not q["m"] or (s in alt and alt[s] is None):
            continue
        if g["idx"] == "sp500":
            heat[g["sec"]].append([s, round(q["m"] / 1e9, 1), q["pc"]] + ([alt[s]] if alt.get(s) else []))
        a = sub[g["sub"]]
        a[0] += q["m"] * q["pc"]; a[1] += q["m"]; a[2] += 1; a[3] = g["sec"]
    heatmap = [{"sec": k, "etf": R.GICS_TO_ETF.get(k), "stocks": sorted(v, key=lambda r: -r[1])}
               for k, v in heat.items()]
    heatmap.sort(key=lambda x: -sum(r[1] for r in x["stocks"]))
    sub_rows = [{"n": k, "sec": v[3], "pc": rnd(v[0] / v[1], 2), "k": v[2]} for k, v in sub.items()
                if v[1] > 0 and v[2] >= 3]
    sub_rows.sort(key=lambda r: -r["pc"])

    snap = {
        "asof": iso_now(), "trade_date": trade_date, "status": indicator,
        # Final = closing prices that won't change again today. Not in the first 10 minutes after the
        # 4pm close (the closing auction can still be settling), but yes on holidays/weekends,
        # where the data is simply the last session's close.
        "final": (not is_open) and indicator in ("After Hours", "Market Closed")
                 and not (indicator == "After Hours" and now_et().hour == 16 and now_et().minute < 10),
        "tiles": tile_rows,
        "sectors": etf_rows(R.SECTOR_ETFS, etfs, refs),
        "industries": etf_rows(R.INDUSTRY_ETFS, etfs, refs, with_parent=True),
        "styles": etf_rows(R.STYLE_ETFS, etfs, refs),
        "assets": etf_rows(R.ASSET_ETFS, etfs, refs),
        "countries": etf_rows(R.COUNTRY_ETFS, etfs, refs),
        "breadth": breadth, "movers": movers, "heatmap": heatmap, "subind": sub_rows,
    }
    write_json(OUT_LIVE / "snapshot.json", snap)
    SESSION_DONE = snap["final"]

    # ---- compact quotes table for every symbol: [price, pct change, volume, market cap(B)]
    q = {s: [v["p"], v["pc"], v["v"], rnd((v["m"] or 0) / 1e9, 3) or None] for s, v in stocks.items() if v["p"]}
    for s, v in etfs.items():
        if v["p"] and s not in q:
            q[s] = [v["p"], v["pc"], None, None]
    write_json(OUT_LIVE / "quotes.json", {"asof": snap["asof"], "status": indicator, "q": q})
    # The Screener needs only stocks and the ETF page only ETFs: each gets its own file (about half
    # the full table each).
    hdr = {"asof": snap["asof"], "status": indicator}
    # Screener rows are common stocks; it uses price, % change and market cap (volume left null).
    write_json(OUT_LIVE / "quotes_stk.json", {**hdr, "q": {s: [q[s][0], q[s][1], None, q[s][3]]
                                                          for s, v in stocks.items() if s in q and v.get("common")}})
    write_json(OUT_LIVE / "quotes_etf.json", {**hdr, "q": {s: q[s][:2] for s in etfs if s in q}})
    # Small per-letter shards (~500 symbols, ~6 KB gzipped) for pages that need one or a few quotes
    # (ticker, compare) instead of the full ~160 KB table. Key: first letter, "0" for anything else.
    shards = {}
    for sym, row in q.items():
        c = sym[:1].upper()
        shards.setdefault(c if "A" <= c <= "Z" else "0", {})[sym] = row
    for c, part in shards.items():
        write_json(OUT_LIVE / "q" / f"{c}.json", {"asof": snap["asof"], "status": indicator, "q": part})

    # ---- market headlines
    try:
        import yinfo
        items = yinfo.market_news()
        if items:
            write_json(OUT_LIVE / "news.json", {"asof": snap["asof"], "market": items})
    except Exception as e:
        log("market news failed:", e)

    # ---- universe list (also written nightly with more fields; this keeps search working day 1)
    if not (OUT_DATA / "ref" / "universe.json").exists():
        write_universe(stocks, etfs, gics)
    log(f"snapshot written: {len(tile_rows)} tiles, {len(q)} quotes, status={indicator!r}")
    return True


def write_universe(stocks, etfs, gics):
    """Search index: [symbol, name, type] where type is S (stock) or E (ETF)."""
    rows = [[s, (gics.get(s) or {}).get("n") or v["n"], "S"] for s, v in stocks.items() if v["common"]]
    rows += [[s, v["n"], "E"] for s, v in etfs.items() if s not in stocks]
    rows.sort(key=lambda r: r[0])
    write_json(OUT_DATA / "ref" / "universe.json", {"asof": iso_now(), "u": rows})


if __name__ == "__main__":
    force = "--force" in sys.argv
    changed = build(final_check=not force)
    # Tell CI whether there is anything to publish.
    (OUT_LIVE.parent / ".snapshot_changed").write_text("1" if changed else "0")
    # Tell the all-session loop in CI whether it can stop (see intraday.yml).
    (OUT_LIVE.parent / ".session_done").write_text("1" if SESSION_DONE else "0")

"""Yahoo company / fund details, refreshed on a time-boxed rotation.

i/<key>.json: profile, valuation, margins, dividends, ownership, short interest, analyst targets,
insider transactions, top institutional holders, EPS history (stocks) or fund facts and holdings (ETFs).
All percentages are stored as percent (Yahoo mixes fractions and percents; normalised here).
n/<key>.json: recent headlines (Yahoo Finance RSS).
"""
from __future__ import annotations

import logging
import time
import warnings
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timezone
from email.utils import parsedate_to_datetime

import yfinance as yf

import refdata as R
from common import OUT_DATA, clean, get, iso_now, log, today_et, num, read_json, rnd, safe_name, write_json

warnings.filterwarnings("ignore")
logging.getLogger("yfinance").setLevel(logging.CRITICAL)


def pct(x, frac=True):
    """Fraction -> percent (frac=True) or pass-through percent."""
    v = num(x)
    if v is None:
        return None
    return rnd(v * 100 if frac else v, 2)


def ts_date(x):
    v = num(x)
    if not v:
        return None
    try:
        return datetime.fromtimestamp(v, tz=timezone.utc).date().isoformat()
    except (OverflowError, OSError, ValueError):
        return None


def _records(df, n, cols):
    if df is None or not hasattr(df, "head") or df.empty:
        return []
    out = []
    for idx, r in df.head(n).iterrows():
        row = {}
        for src, dst in cols.items():
            v = idx if src == "__index__" else r.get(src)
            if hasattr(v, "date"):
                v = v.date().isoformat()
            row[dst] = clean(v.item() if hasattr(v, "item") else v)
        out.append(row)
    return out


def fetch_one(sym, is_etf):
    t = yf.Ticker(R.to_yahoo(sym))
    i = t.info or {}
    if len(i) < 5:
        return None
    g = i.get
    rec = {
        "asof": today_et().isoformat(), "s": sym, "qt": g("quoteType"),
        "name": g("longName") or g("shortName"), "about": g("longBusinessSummary"),
        "sector": g("sector"), "industry": g("industry"), "web": g("website"),
        "emp": g("fullTimeEmployees"), "city": g("city"), "state": g("state"), "country": g("country"),
        "exch": g("fullExchangeName") or g("exchange"), "currency": g("financialCurrency") or g("currency"),
        "mcap": g("marketCap"), "ev": g("enterpriseValue"), "shares": g("sharesOutstanding"), "float": g("floatShares"),
        "pe": num(g("trailingPE")), "fpe": num(g("forwardPE")), "peg": num(g("trailingPegRatio")),
        "ps": num(g("priceToSalesTrailing12Months")), "pb": num(g("priceToBook")),
        "evrev": num(g("enterpriseToRevenue")), "evebitda": num(g("enterpriseToEbitda")),
        "eps": num(g("trailingEps")), "feps": num(g("forwardEps")), "bvps": num(g("bookValue")),
        "gm": pct(g("grossMargins")), "om": pct(g("operatingMargins")), "nm": pct(g("profitMargins")),
        "roe": pct(g("returnOnEquity")), "roa": pct(g("returnOnAssets")),
        "revg": pct(g("revenueGrowth")), "epsg": pct(g("earningsGrowth")),
        "rev": g("totalRevenue"), "ebitda": g("ebitda"), "fcf": g("freeCashflow"), "ocf": g("operatingCashflow"),
        "cash": g("totalCash"), "debt": g("totalDebt"), "de": num(g("debtToEquity")),
        "cr": num(g("currentRatio")), "qr": num(g("quickRatio")),
        "dps": num(g("dividendRate")), "dy": pct(g("dividendYield"), frac=False),
        "payout": pct(g("payoutRatio")), "dy5": pct(g("fiveYearAvgDividendYield"), frac=False),
        "exdiv": ts_date(g("exDividendDate")),
        "insider": pct(g("heldPercentInsiders")), "inst": pct(g("heldPercentInstitutions")),
        "short": pct(g("shortPercentOfFloat")), "shortr": num(g("shortRatio")),
        "sshort": g("sharesShort"), "sshort_prev": g("sharesShortPriorMonth"),
        "tgt": num(g("targetMeanPrice")), "tgt_hi": num(g("targetHighPrice")), "tgt_lo": num(g("targetLowPrice")),
        "rec": g("recommendationKey"), "recm": num(g("recommendationMean")), "nan": g("numberOfAnalystOpinions"),
        "beta": num(g("beta")), "next_earn": ts_date(g("earningsTimestampStart") or g("earningsTimestamp")),
    }
    if is_etf or g("quoteType") == "ETF":
        rec.update({
            "family": g("fundFamily"), "cat": g("category"), "aum": g("totalAssets"),
            "er": num(g("netExpenseRatio")), "yld": pct(g("yield")), "ytd": num(g("ytdReturn")),
            "r3y": pct(g("threeYearAverageReturn")), "r5y": pct(g("fiveYearAverageReturn")),
            "incept": ts_date(g("fundInceptionDate")),
        })
        try:
            fd = t.funds_data
            rec["holdings"] = [[str(idx), str(r.get("Name") or ""), rnd(float(r.get("Holding Percent") or 0) * 100, 2)]
                               for idx, r in fd.top_holdings.head(25).iterrows()]
            rec["sectors_w"] = {k: rnd(v * 100, 1) for k, v in (fd.sector_weightings or {}).items()}
            rec["assets_w"] = {k: rnd(v * 100, 1) for k, v in (fd.asset_classes or {}).items()}
        except Exception:
            pass
    else:
        try:
            rec["insiders"] = _records(t.insider_transactions, 25, {"Start Date": "d", "Insider": "who", "Position": "pos",
                                                                  "Text": "txt", "Shares": "sh", "Value": "val"})
        except Exception:
            pass
        try:
            rec["holders"] = _records(t.institutional_holders, 10, {"Holder": "who", "pctHeld": "pct", "Shares": "sh",
                                                                  "pctChange": "chg", "Date Reported": "d"})
        except Exception:
            pass
        try:
            rec["eps_hist"] = _records(t.earnings_dates, 16, {"__index__": "d", "EPS Estimate": "est",
                                                             "Reported EPS": "act", "Surprise(%)": "sur"})
        except Exception:
            pass
    return clean(rec)


def run(stocks, etfs, *, budget_s=1800, workers=3):
    """Refresh the stalest symbols until the time budget runs out. Large caps refresh more often."""
    state_path = OUT_DATA / "ref" / "info_state.json"
    state = (read_json(state_path) or {}).get("s", {})
    cand = {s: ("S", q["m"] or 0) for s, q in stocks.items() if q["common"] and (q["m"] or 0) >= 50e6}
    for s in etfs:
        if s not in cand:
            cand[s] = ("E", 0)
    today = today_et()

    def priority(s):
        last = state.get(s)
        age = (today - date.fromisoformat(last)).days if last else 9999
        typ, cap = cand[s]
        # large caps want fresher data: treat a 1-day-old $200B name like a 4-day-old small cap
        weight = 4 if cap >= 50e9 else 2 if cap >= 5e9 else 1
        return -(age * weight + cap / 1e15)
    queue = sorted(cand, key=priority)
    queue = [s for s in queue if state.get(s) != today.isoformat()]
    log(f"info: {len(cand)} candidates, {len(queue)} due; budget {budget_s}s")
    t0 = time.time(); done = fails = 0

    def work(s):
        try:
            return s, fetch_one(s, cand[s][0] == "E")
        except Exception as e:
            return s, e

    tries = {}
    with ThreadPoolExecutor(workers) as ex:
        i = 0
        while i < len(queue):
            if time.time() - t0 > budget_s:
                break
            batch = queue[i:i + workers * 4]; i += len(batch)
            limited = False
            for s, rec in ex.map(work, batch):
                if isinstance(rec, dict):
                    write_json(OUT_DATA / "i" / f"{safe_name(s)}.json", rec)
                    state[s] = today.isoformat(); done += 1
                else:
                    fails += 1
                    limited |= isinstance(rec, Exception) and "Rate" in str(rec)
                    tries[s] = tries.get(s, 0) + 1
                    if tries[s] < 3:  # retry soon, so a rate-limit burst doesn't skip the largest names
                        queue.insert(min(i + workers * 8, len(queue)), s)
            if limited:
                log("info: rate limited, pausing 60s"); time.sleep(60)
            if done and done % 500 < workers * 4:
                log(f"  info: {done} done, {fails} failed, {int(time.time() - t0)}s")
    write_json(state_path, {"asof": iso_now(), "s": state})
    log(f"info: refreshed {done}, failed {fails}")


# ------------------------------------------------------------------ news
RSS = "https://feeds.finance.yahoo.com/rss/2.0/headline?s={}&region=US&lang=en-US"


def rss(sym, n=12):
    r = get(RSS.format(R.to_yahoo(sym)), retries=2, timeout=20)
    root = ET.fromstring(r.content)
    out = []
    for it in root.iter("item"):
        title = (it.findtext("title") or "").strip()
        link = (it.findtext("link") or "").strip()
        if not title or not link.startswith("http"):
            continue
        d = it.findtext("pubDate")
        try:
            d = parsedate_to_datetime(d).astimezone(timezone.utc).replace(microsecond=0).isoformat() if d else None
        except (TypeError, ValueError):
            d = None
        out.append({"t": title, "u": link, "d": d, "src": None})
        if len(out) >= n:
            break
    return out


def news(symbols, workers=6):
    def work(s):
        try:
            return s, rss(s)
        except Exception:
            return s, None
    ok = 0
    with ThreadPoolExecutor(workers) as ex:
        for s, items in ex.map(work, symbols):
            if items:
                write_json(OUT_DATA / "n" / f"{safe_name(s)}.json", {"asof": iso_now(), "items": items}); ok += 1
    log(f"news: {ok}/{len(symbols)} symbols")


def market_news():
    items, seen = [], set()
    for s in ("^GSPC", "^IXIC", "^DJI", "SPY"):
        try:
            for it in rss(s, 20):
                if it["u"] not in seen:
                    seen.add(it["u"]); items.append(it)
        except Exception:
            pass
    items.sort(key=lambda x: x["d"] or "", reverse=True)
    return items[:25]

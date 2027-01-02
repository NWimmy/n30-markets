"""Price history for every covered symbol, plus trailing-return / technical reference values.

Storage, per symbol (key = common.safe_name):
  h/<key>/d<YEAR>.json   daily close + volume for the current and previous 2 calendar years
  h/<key>/w.json         weekly closes for the full history (for 5Y / 10Y / Max charts)
  h/<key>/ev.json        dividends and splits
Only the current-year daily file changes on a normal night, which keeps the published
repo's nightly churn small.

Each night:
  1. a short (1 month) Yahoo download for every symbol is merged into its daily file;
     a mismatch on overlapping dates means a split / restatement -> schedule a full refresh
  2. a rotating batch of symbols gets a full-history refresh (new symbols first)
  3. reference values (returns, moving averages, 52-week range, volatility, beta, drawdown)
     are written to ref/trail.json for the intraday snapshot, screener and ticker pages
Closes are split-adjusted but not dividend-adjusted (Yahoo "Close", auto_adjust=False).
"""
from __future__ import annotations

import logging
import math
import time
import warnings
from datetime import date, datetime
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
import yfinance as yf

import refdata as R
from common import OUT_DATA, iso_now, log, today_et, read_json, rnd, safe_name, write_json

warnings.filterwarnings("ignore")
logging.getLogger("yfinance").setLevel(logging.CRITICAL)

ET = ZoneInfo("America/New_York")
DAILY_YEARS = 3
CHUNK = 100
PAUSE = 2.0


def hdir(sym):
    return OUT_DATA / "h" / safe_name(sym)


def ymd(ts) -> int:
    return ts.year * 10000 + ts.month * 100 + ts.day


def pr(x):
    if x is None or (isinstance(x, float) and (math.isnan(x) or math.isinf(x))):
        return None
    a = abs(x)
    return round(float(x), 2 if a >= 10 else 3 if a >= 1 else 4)


# ------------------------------------------------------------------ download helpers
def _download(syms, **kw):
    """Throttled chunked yf.download. Yields (canonical symbol, DataFrame with Close/Volume/...)."""
    for i in range(0, len(syms), CHUNK):
        chunk = syms[i:i + CHUNK]
        ymap = {R.to_yahoo(s): s for s in chunk}
        try:
            d = yf.download(list(ymap), progress=False, threads=True, auto_adjust=False,
                            group_by="ticker", interval="1d", **kw)
        except Exception as e:
            log("download chunk failed:", str(e)[:120])
            time.sleep(PAUSE * 5)
            continue
        for ys, s in ymap.items():
            try:
                df = d[ys] if len(ymap) > 1 else d
                df = df.dropna(subset=["Close"])
            except (KeyError, TypeError):
                continue
            if len(df):
                yield s, df
        if (i // CHUNK) % 10 == 9:
            log(f"  history: {i + len(chunk)}/{len(syms)}")
        time.sleep(PAUSE)


# ------------------------------------------------------------------ file io
def load_daily(sym):
    """All stored daily rows as a pandas Series of close and volume, indexed by date."""
    rows_t, rows_c, rows_v = [], [], []
    yr = today_et().year
    for y in range(yr - DAILY_YEARS, yr + 1):
        j = read_json(hdir(sym) / f"d{y}.json")
        if j:
            rows_t += j["t"]; rows_c += j["c"]; rows_v += j["v"]
    if not rows_t:
        return None
    idx = pd.to_datetime([str(t) for t in rows_t], format="%Y%m%d")
    return pd.DataFrame({"c": rows_c, "v": rows_v}, index=idx)


def save_daily(sym, df: pd.DataFrame, years=None):
    """df indexed by Timestamp with columns c, v. Writes one file per calendar year.
    The window is anchored on the year of the LATEST close, not today's date: between New Year's Day
    and the first session of the year there is no new-year data yet, and anchoring on the calendar
    would prune the file the 2-year daily chart still needs."""
    yr = df.index[-1].year if len(df) else today_et().year
    keep = range(yr - DAILY_YEARS + 1, yr + 1)
    for y in (years or keep):
        part = df[df.index.year == y]
        if not len(part):
            continue
        write_json(hdir(sym) / f"d{y}.json", {
            "t": [ymd(t) for t in part.index], "c": [pr(x) for x in part["c"]],
            "v": [int(x) if x == x and x is not None else None for x in part["v"]],
        })
    # drop files that fell out of the window
    for p in hdir(sym).glob("d*.json"):
        try:
            if int(p.stem[1:]) < yr - DAILY_YEARS + 1:
                p.unlink()
        except ValueError:
            pass


def save_full(sym, df):
    """Full-history refresh: daily files, weekly file, events."""
    df = df[~df.index.duplicated(keep="last")].sort_index()
    daily = pd.DataFrame({"c": df["Close"].astype(float), "v": df["Volume"].fillna(0).astype(float)})
    save_daily(sym, daily)
    wk = df["Close"].resample("W-FRI").last().dropna()
    write_json(hdir(sym) / "w.json", {"t": [ymd(t) for t in wk.index], "c": [pr(x) for x in wk]})
    if sym.startswith("^"):  # indexes: a short weekly file for pages that only need 10 years
        wr = wk[wk.index >= wk.index[-1] - pd.Timedelta(days=11 * 366)] if len(wk) else wk
        write_json(hdir(sym) / "w_recent.json", {"t": [ymd(t) for t in wr.index], "c": [pr(x) for x in wr]})
    ev = {"div": [], "spl": []}
    if "Dividends" in df:
        d = df["Dividends"][df["Dividends"] > 0]
        ev["div"] = [[ymd(t), rnd(float(x), 4)] for t, x in d.items()]
    if "Stock Splits" in df:
        s = df["Stock Splits"][df["Stock Splits"] > 0]
        ev["spl"] = [[ymd(t), rnd(float(x), 4)] for t, x in s.items()]
    write_json(hdir(sym) / "ev.json", ev)
    return daily


# ------------------------------------------------------------------ main steps
def universe_for_history(stocks, etfs):
    """Common stocks with a real market cap plus every ETF Nasdaq lists."""
    syms = [s for s, q in stocks.items() if q["common"] and q["p"] and (q["m"] or 0) >= 10e6]
    syms += [s for s in etfs if s not in stocks and etfs[s]["p"]]
    syms += [t[0] for t in R.TILES if t[0].startswith("^")][:5]  # US indexes for beta / charts
    return list(dict.fromkeys(syms))


def _session_dates():
    """Trading dates from the S&P 500's stored daily history (refreshed first every night)."""
    d = load_daily("^GSPC")
    return [] if d is None else [t.date() for t in d.index]


def append_closes(syms, state, live):
    """Append tonight's close from the batch quotes (`live`, already fetched for the whole market)
    to each symbol's stored history: no per-symbol download. Returns the symbols that still need
    one -- a gap of more than one session, or no usable quote.

    A split shows up as Yahoo's previous close (already split-adjusted) disagreeing with our stored
    close for that day; the symbol is then flagged for a full refresh."""
    sessions = _session_dates()
    if len(sessions) < 2:
        return list(syms)
    today, prev = sessions[-1], sessions[-2]
    need, n = [], 0
    for s in syms:
        q = live.get(s) or {}
        st_ = state.get(s) or {}
        last = st_.get("last")
        if not q.get("p") or not q.get("qts") or not last or q.get("mstate") in ("REGULAR", "PRE"):
            need.append(s); continue
        qd = datetime.fromtimestamp(q["qts"], tz=ET).date()
        last_d = date.fromisoformat(last)
        if qd <= last_d:  # nothing new (no trade since, or already stored)
            continue
        if qd != today or last_d != prev:
            need.append(s); continue
        old = load_daily(s)
        if old is None or not len(old):
            need.append(s); continue
        stored_prev = float(old["c"].iloc[-1])
        if q.get("pv") and stored_prev and abs(stored_prev / q["pv"] - 1) > 0.02:
            st_["redo"] = True  # split or correction: full refresh next night (tonight's row still added)
        row = pd.DataFrame({"c": [float(q["p"])], "v": [float(q.get("v") or 0)]}, index=pd.to_datetime([qd]))
        save_daily(s, pd.concat([old, row]), years=[qd.year])
        st_["last"] = qd.isoformat(); n += 1
    log(f"history: appended tonight's close for {n} symbols from batch quotes; {len(need)} need a download")
    return need


def run(stocks, etfs, *, full_budget=800, quick=True, live=None):
    state_path = OUT_DATA / "ref" / "hist_state.json"
    state = (read_json(state_path) or {}).get("s", {})
    syms = universe_for_history(stocks, etfs)
    caps = {s: (stocks.get(s) or {}).get("m") or 0 for s in syms}
    today = today_et().isoformat()

    # 1) full refresh queue: never-fetched first (largest caps first), then split suspects, then oldest
    never = sorted([s for s in syms if s not in state], key=lambda s: (not s.startswith("^"), -caps[s]))
    suspects = [s for s in syms if state.get(s, {}).get("redo")]
    oldest = sorted([s for s in syms if s in state and not state[s].get("redo")], key=lambda s: state[s].get("full", ""))
    indexes = [s for s in syms if s.startswith("^")]  # tiny and used everywhere: refresh every night
    # never-fetched symbols always go (first night = full backfill); the budget limits re-refreshes
    queue = list(dict.fromkeys(indexes + never + (suspects + oldest)[:full_budget]))
    log(f"history: {len(syms)} symbols; full refresh {len(queue)} ({len(never)} new, {len(suspects)} suspects)")
    got = 0
    for s, df in _download(queue, period="max", actions=True):
        save_full(s, df)
        state[s] = {"full": today, "last": df.index[-1].date().isoformat(), "first": df.index[0].date().isoformat()}
        got += 1
    log(f"history: full refresh wrote {got}")

    # 2) quick update for everyone else that already has history: tonight's close from the batch
    #    quotes; a short download only where that can't work (missed nights, no quote)
    if quick:
        rest = [s for s in syms if s in state and s not in set(queue)]
        if live:
            rest = append_closes(rest, state, live)
        n_upd = 0
        for s, df in _download(rest, period="1mo"):
            old = load_daily(s)
            new = pd.DataFrame({"c": df["Close"].astype(float), "v": df["Volume"].fillna(0).astype(float)})
            if old is not None and len(old):
                ov = old.index.intersection(new.index)
                if len(ov):
                    a, b = old.loc[ov, "c"].astype(float), new.loc[ov, "c"]
                    if ((a / b - 1).abs() > 0.02).any():
                        state[s]["redo"] = True  # split / restatement: full refresh next night
                merged = pd.concat([old[~old.index.isin(new.index)], new]).sort_index()
            else:
                merged = new
            years = sorted(set(new.index.year))
            save_daily(s, merged, years=years)
            state[s]["last"] = new.index[-1].date().isoformat()
            n_upd += 1
        log(f"history: quick-updated {n_upd}")

    write_json(state_path, {"asof": iso_now(), "s": state})
    build_trail(syms)


def build_trail(syms):
    """Reference closes and technicals for every symbol with stored history."""
    spx = load_daily("^GSPC")
    spx_r = spx["c"].pct_change() if spx is not None else None
    out = {}
    for s in syms:
        d = load_daily(s)
        if d is None or len(d) < 5:
            continue
        c = d["c"].astype(float)
        last = float(c.iloc[-1])
        yr = c.index[-1].year
        prior = c[c.index.year < yr]

        def back(n):
            return pr(float(c.iloc[-1 - n])) if len(c) > n else None
        r = c.pct_change().dropna()
        r1y = r.tail(252)
        t = {
            "d": c.index[-1].date().isoformat(), "c": pr(last),
            "w1": back(5), "m1": back(21), "m3": back(63), "m6": back(126), "y1": back(252), "y2": back(504),
            "ytd": pr(float(prior.iloc[-1])) if len(prior) else None,
            "ma50": pr(float(c.tail(50).mean())) if len(c) >= 50 else None,
            "ma200": pr(float(c.tail(200).mean())) if len(c) >= 200 else None,
            "hi52": pr(float(c.tail(252).max())), "lo52": pr(float(c.tail(252).min())),
            "vol": rnd(float(r1y.std() * math.sqrt(252) * 100), 1) if len(r1y) > 60 else None,
            "adv": int(float((d["v"].tail(30) * c.tail(30)).mean())) if len(d) >= 30 else None,
            "rsi": rsi(c),
        }
        if spx_r is not None and len(r1y) > 120:
            j = pd.concat([r1y, spx_r], axis=1, join="inner").dropna().tail(252)
            if len(j) > 120 and j.iloc[:, 1].var() > 0:
                t["beta"] = rnd(float(j.iloc[:, 0].cov(j.iloc[:, 1]) / j.iloc[:, 1].var()), 2)
        w = read_json(hdir(s) / "w.json")
        if w and len(w["c"]) > 60:
            wc = pd.Series([x for x in w["c"] if x], dtype=float)
            t5 = wc.tail(260)
            t["mdd5"] = rnd(float((t5 / t5.cummax() - 1).min() * 100), 1)
            t["y5"] = pr(float(wc.iloc[-261])) if len(wc) > 261 else None
            t["y10"] = pr(float(wc.iloc[-521])) if len(wc) > 521 else None
        out[s] = t
    write_json(OUT_DATA / "ref" / "trail.json", {"asof": iso_now(), "t": out})
    log(f"trail refs written for {len(out)} symbols")
    return out


def rsi(c: pd.Series, n=14):
    if len(c) < n + 1:
        return None
    d = c.diff().dropna()
    up = d.clip(lower=0).ewm(alpha=1 / n, adjust=False).mean()
    dn = (-d.clip(upper=0)).ewm(alpha=1 / n, adjust=False).mean()
    if dn.iloc[-1] == 0:
        return 100.0
    return rnd(float(100 - 100 / (1 + up.iloc[-1] / dn.iloc[-1])), 1)

"""Reference data: universe lists, GICS classification, curated ETF / market-tile groups."""
from __future__ import annotations

import re
import time
import io

import pandas as pd

from common import OUT_DATA, get, get_json, iso_now, log, num, read_json, rnd, write_json

NASDAQ_STOCKS = "https://api.nasdaq.com/api/screener/stocks?tableonly=true&download=true"
NASDAQ_ETFS = "https://api.nasdaq.com/api/screener/etf?tableonly=true&download=true"
MARKET_INFO = "https://api.nasdaq.com/api/market-info"

# ---------------------------------------------------------------- symbol conventions
# Canonical symbol on the site = dot form (BRK.B). Nasdaq uses BRK/B, Yahoo uses BRK-B.

def from_nasdaq(s: str) -> str:
    return s.strip().upper().replace("/", ".")


def to_yahoo(s: str) -> str:
    return s.replace(".", "-") if not s.startswith("^") and "=" not in s else s


def from_yahoo(s: str) -> str:
    return s.replace("-", ".") if not s.startswith("^") and "=" not in s and not s.endswith("-USD") else s


# ---------------------------------------------------------------- curated groups
# Market tiles: things Nasdaq's stock/ETF screeners don't cover (indexes, futures, FX, crypto).
TILES = [
    # (yahoo symbol, label, group, kind)
    ("^GSPC", "S&P 500", "US", "index"),
    ("^IXIC", "Nasdaq", "US", "index"),
    ("^DJI", "Dow Jones", "US", "index"),
    ("^RUT", "Russell 2000", "US", "index"),
    ("^VIX", "VIX", "US", "index"),
    ("ES=F", "S&P futures", "Futures", "index"),
    ("NQ=F", "Nasdaq futures", "Futures", "index"),
    ("YM=F", "Dow futures", "Futures", "index"),
    ("^IRX", "13-week T-bill", "Rates", "rate"),
    ("^FVX", "5-year Treasury", "Rates", "rate"),
    ("^TNX", "10-year Treasury", "Rates", "rate"),
    ("^TYX", "30-year Treasury", "Rates", "rate"),
    ("DX-Y.NYB", "US dollar index", "Currencies", "index"),
    ("EURUSD=X", "EUR / USD", "Currencies", "fx"),
    ("JPY=X", "USD / JPY", "Currencies", "fx"),
    ("GBPUSD=X", "GBP / USD", "Currencies", "fx"),
    ("CNY=X", "USD / CNY", "Currencies", "fx"),
    ("CL=F", "WTI crude", "Commodities", "price"),
    ("BZ=F", "Brent crude", "Commodities", "price"),
    ("NG=F", "Natural gas", "Commodities", "price"),
    ("GC=F", "Gold", "Commodities", "price"),
    ("SI=F", "Silver", "Commodities", "price"),
    ("HG=F", "Copper", "Commodities", "price"),
    ("ZC=F", "Corn", "Commodities", "price"),
    ("BTC-USD", "Bitcoin", "Crypto", "price"),
    ("ETH-USD", "Ethereum", "Crypto", "price"),
    ("SOL-USD", "Solana", "Crypto", "price"),
    ("^GSPTSE", "Canada TSX", "Global", "index"),
    ("^BVSP", "Brazil Bovespa", "Global", "index"),
    ("^FTSE", "UK FTSE 100", "Global", "index"),
    ("^GDAXI", "Germany DAX", "Global", "index"),
    ("^FCHI", "France CAC 40", "Global", "index"),
    ("^STOXX50E", "Euro Stoxx 50", "Global", "index"),
    ("^N225", "Japan Nikkei 225", "Global", "index"),
    ("^HSI", "Hong Kong Hang Seng", "Global", "index"),
    ("000001.SS", "Shanghai Composite", "Global", "index"),
    ("^KS11", "Korea KOSPI", "Global", "index"),
    ("^BSESN", "India Sensex", "Global", "index"),
    ("^AXJO", "Australia ASX 200", "Global", "index"),
]

SECTOR_ETFS = [
    ("XLK", "Technology"), ("XLC", "Communication Services"), ("XLY", "Consumer Discretionary"),
    ("XLF", "Financials"), ("XLV", "Health Care"), ("XLI", "Industrials"), ("XLP", "Consumer Staples"),
    ("XLE", "Energy"), ("XLB", "Materials"), ("XLU", "Utilities"), ("XLRE", "Real Estate"),
]
# GICS sector name -> SPDR proxy (heatmap and ticker pages link sectors to these)
GICS_TO_ETF = {
    "Information Technology": "XLK", "Communication Services": "XLC", "Consumer Discretionary": "XLY",
    "Financials": "XLF", "Health Care": "XLV", "Industrials": "XLI", "Consumer Staples": "XLP",
    "Energy": "XLE", "Materials": "XLB", "Utilities": "XLU", "Real Estate": "XLRE",
}

INDUSTRY_ETFS = [
    ("SMH", "Semiconductors", "Technology"), ("IGV", "Software", "Technology"),
    ("CIBR", "Cybersecurity", "Technology"), ("FDN", "Internet", "Technology"),
    ("BOTZ", "Robotics & AI", "Technology"), ("SOCL", "Social media", "Communication Services"),
    ("XTL", "Telecom", "Communication Services"), ("PEJ", "Leisure & entertainment", "Consumer Discretionary"),
    ("XRT", "Retail", "Consumer Discretionary"), ("IBUY", "Online retail", "Consumer Discretionary"),
    ("ITB", "Homebuilders", "Consumer Discretionary"), ("CARZ", "Autos", "Consumer Discretionary"),
    ("KBE", "Banks", "Financials"), ("KRE", "Regional banks", "Financials"),
    ("IAI", "Brokers & exchanges", "Financials"), ("KIE", "Insurance", "Financials"),
    ("BLOK", "Blockchain", "Financials"), ("XBI", "Biotech", "Health Care"),
    ("PPH", "Pharma", "Health Care"), ("IHI", "Medical devices", "Health Care"),
    ("IHF", "Health care providers", "Health Care"), ("ITA", "Aerospace & defense", "Industrials"),
    ("JETS", "Airlines", "Industrials"), ("IYT", "Transportation", "Industrials"),
    ("PAVE", "Infrastructure", "Industrials"), ("PBJ", "Food & beverage", "Consumer Staples"),
    ("XOP", "Oil & gas E&P", "Energy"), ("OIH", "Oil services", "Energy"),
    ("AMLP", "Pipelines (MLPs)", "Energy"), ("URA", "Uranium", "Energy"),
    ("TAN", "Solar", "Energy"), ("ICLN", "Clean energy", "Utilities"),
    ("XME", "Metals & mining", "Materials"), ("GDX", "Gold miners", "Materials"),
    ("COPX", "Copper miners", "Materials"), ("LIT", "Lithium & batteries", "Materials"),
    ("MOO", "Agribusiness", "Materials"), ("VNQ", "REITs", "Real Estate"),
]

STYLE_ETFS = [
    ("SPY", "S&P 500"), ("RSP", "S&P 500 equal weight"), ("QQQ", "Nasdaq-100"), ("DIA", "Dow 30"),
    ("MDY", "S&P mid cap 400"), ("IJR", "S&P small cap 600"), ("IWM", "Russell 2000"),
    ("IWF", "Large growth"), ("IWD", "Large value"), ("MTUM", "Momentum"), ("QUAL", "Quality"),
    ("USMV", "Low volatility"), ("SCHD", "Dividend payers"), ("VIG", "Dividend growers"),
]

ASSET_ETFS = [
    ("SHY", "1-3y Treasuries"), ("IEF", "7-10y Treasuries"), ("TLT", "20y+ Treasuries"),
    ("TIP", "TIPS"), ("LQD", "Investment-grade corporates"), ("HYG", "High-yield corporates"),
    ("EMB", "Emerging-market bonds"), ("GLD", "Gold"), ("SLV", "Silver"), ("USO", "Oil"),
    ("DBC", "Broad commodities"), ("UUP", "US dollar"), ("IBIT", "Bitcoin"),
]

COUNTRY_ETFS = [
    ("EFA", "Developed ex-US"), ("EEM", "Emerging markets"), ("VGK", "Europe"), ("EWU", "United Kingdom"),
    ("EWG", "Germany"), ("EWJ", "Japan"), ("MCHI", "China"), ("EWT", "Taiwan"), ("EWY", "South Korea"),
    ("INDA", "India"), ("EWZ", "Brazil"), ("EWC", "Canada"), ("EWW", "Mexico"), ("EWA", "Australia"),
]


def curated_etfs():
    out = [s for s, _ in SECTOR_ETFS] + [s for s, _, _ in INDUSTRY_ETFS] + [s for s, _ in STYLE_ETFS]
    out += [s for s, _ in ASSET_ETFS] + [s for s, _ in COUNTRY_ETFS]
    return list(dict.fromkeys(out))


# ---------------------------------------------------------------- Nasdaq screeners
_EXCLUDE_WORDS = (" warrant", " unit", " right", "preferred", " notes ", " notes due", " debenture",
                  "depositary shares, each representing a 1/", " subordinated", "%")


def is_common(name: str, sym: str) -> bool:
    n = " " + (name or "").lower() + " "
    if any(w in n for w in _EXCLUDE_WORDS):
        return False
    if "^" in sym or "." in sym and sym.split(".")[-1] not in ("A", "B", "C"):
        return False
    return True


def nasdaq_stocks():
    rows = get_json(NASDAQ_STOCKS)["data"]["rows"]
    out = {}
    for r in rows:
        sym = from_nasdaq(r["symbol"])
        if not sym:
            continue
        out[sym] = {
            "n": (r.get("name") or "").replace(" Common Stock", "").replace(" Class A Ordinary Shares", " Class A").strip(),
            "p": num(r.get("lastsale")), "c": num(r.get("netchange")), "pc": num(r.get("pctchange")),
            "v": num(r.get("volume")), "m": num(r.get("marketCap")) or None,
            "ctry": r.get("country") or None, "ipo": r.get("ipoyear") or None,
            "ind": r.get("industry") or None, "sec": r.get("sector") or None,
            "common": is_common(r.get("name", ""), sym),
        }
    return out


def nasdaq_etfs():
    j = get_json(NASDAQ_ETFS)["data"]
    rows = j.get("rows") or j["data"]["rows"]
    out = {}
    for r in rows:
        sym = from_nasdaq(r["symbol"])
        out[sym] = {
            "n": (r.get("companyName") or "").strip(), "p": num(r.get("lastSalePrice")),
            "c": num(r.get("netChange")), "pc": rnd(num(r.get("percentageChange")), 3),
            "r1y": num(r.get("oneYearPercentage")),
        }
    return out


def market_info():
    try:
        return get_json(MARKET_INFO)["data"]
    except Exception as e:
        log("market-info failed:", e)
        return {}


# ---------------------------------------------------------------- GICS via Wikipedia
WIKI = {
    "sp500": "https://en.wikipedia.org/wiki/List_of_S%26P_500_companies",
    "sp400": "https://en.wikipedia.org/wiki/List_of_S%26P_400_companies",
    "sp600": "https://en.wikipedia.org/wiki/List_of_S%26P_600_companies",
}


def fetch_gics():
    """S&P 1500 constituents with GICS sector / sub-industry and index membership."""
    out = {}
    for idx, url in WIKI.items():
        try:
            t = pd.read_html(io.StringIO(get(url).text))[0]
        except Exception as e:
            log("GICS fetch failed for", idx, e)
            continue
        cols = {c.lower(): c for c in t.columns}
        sym_c = cols.get("symbol") or cols.get("ticker symbol") or list(t.columns)[0]
        name_c = cols.get("security") or cols.get("company")
        for _, r in t.iterrows():
            sym = str(r[sym_c]).strip().upper().replace("/", ".")
            out[sym] = {
                "idx": idx, "n": str(r[name_c]) if name_c else None,
                "sec": str(r.get(cols.get("gics sector", ""), "")) or None,
                "sub": str(r.get(cols.get("gics sub-industry", ""), "")) or None,
                "hq": str(r.get(cols.get("headquarters location", ""), "")) or None,
            }
    return out


def gics(refresh=False):
    path = OUT_DATA / "ref" / "gics.json"
    cached = read_json(path)
    if cached and not refresh:
        return cached["c"]
    data = fetch_gics()
    if len(data) > 1000:
        write_json(path, {"asof": iso_now(), "c": data})
        return data
    return cached["c"] if cached else data


# ---------------------------------------------------------------- live quotes (Yahoo batch)
# Nasdaq's screener API only refreshes overnight -- all day it returns the PREVIOUS session's
# close (found 2026-12-31: NVDA 136.67 = Dec 30's close while it traded at 134.85). So the
# snapshot keeps Nasdaq for the universe/sector/market-cap metadata but takes prices from Yahoo's
# v7 batch quote endpoint: ~1,000 symbols per request, ~13 requests for the whole market.
_BASIC_FIELDS = "regularMarketPrice,regularMarketChangePercent,regularMarketVolume,marketCap"
# Valuation fields the nightly build refreshes for every stock (instead of waiting for each
# company's slow per-ticker lookup to come round in the rotation). dividendYield is a percent.
_EXTENDED_FIELDS = {
    "trailingPE": "pe", "forwardPE": "fpe", "priceToBook": "pb", "epsTrailingTwelveMonths": "eps",
    "epsForward": "feps", "bookValue": "bvps", "dividendRate": "dps", "dividendYield": "dy",
    "sharesOutstanding": "shares", "earningsTimestampStart": "next_earn_ts",
    "financialCurrency": "fcur",  # currency the company reports in (USD for most; JPY for Toyota...)
    # for appending tonight's close to the stored history without re-downloading it
    "regularMarketTime": "qts", "regularMarketPreviousClose": "pv", "marketState": "mstate",
    "netAssets": "aum",  # ETFs
}


def company_key(name: str) -> str:
    """Company name without its share-class suffix: 'Alphabet Inc. Class C Capital Stock' -> 'alphabet inc.'"""
    return re.sub(r"[\s,]+(Class|Series)\s+[A-Z]\b.*$", "", name or "", flags=re.I).strip().lower()


def fx_to_usd(currencies):
    """{currency: USD per unit} from Yahoo (e.g. JPY -> 0.0062). USD -> 1."""
    cs = sorted({c for c in currencies if c and c != "USD" and re.fullmatch(r"[A-Z]{3}", c)})
    out = {"USD": 1.0}
    if cs:
        q = yahoo_quotes([f"{c}USD=X" for c in cs])
        out.update({c: q[f"{c}USD=X"]["p"] for c in cs if q.get(f"{c}USD=X", {}).get("p")})
    return out


def yahoo_quotes(symbols, chunk=1000, extended=False):
    """{canonical symbol: {p, pc, v, m[, pe, fpe, pb, eps, feps, bvps, dps, dy, shares, next_earn_ts]}}
    for every symbol Yahoo knows. Missing symbols are omitted."""
    from common import session
    s = session()
    s.get("https://fc.yahoo.com", timeout=20)  # sets the consent cookie the crumb needs
    crumb = s.get("https://query1.finance.yahoo.com/v1/test/getcrumb", timeout=20).text.strip()
    if not crumb or len(crumb) > 40 or "<" in crumb:
        raise RuntimeError("Yahoo crumb unavailable")
    ysyms = [to_yahoo(x) for x in symbols]
    out = {}
    for i in range(0, len(ysyms), chunk):
        part = ysyms[i:i + chunk]
        for attempt in range(3):
            r = s.get("https://query1.finance.yahoo.com/v7/finance/quote", timeout=30, params={
                "symbols": ",".join(part), "crumb": crumb,
                "fields": _BASIC_FIELDS + ("," + ",".join(_EXTENDED_FIELDS) if extended else "")})
            if r.status_code == 200:
                break
            time.sleep(3 * (attempt + 1))
        else:
            continue
        for q in r.json().get("quoteResponse", {}).get("result", []):
            p = q.get("regularMarketPrice")
            if not p:
                continue
            rec = {"p": p, "pc": q.get("regularMarketChangePercent"),
                   "v": q.get("regularMarketVolume"), "m": q.get("marketCap")}
            if extended:
                rec.update({short: q.get(name) for name, short in _EXTENDED_FIELDS.items()})
            out[from_yahoo(q["symbol"])] = rec
        time.sleep(0.5)
    return out


def apply_live_quotes(stocks, etfs, live=None):
    """Overwrite price / % change / volume / market cap in the Nasdaq tables (in place) with Yahoo's
    live quotes (fetched here unless `live` is passed in). Symbols Yahoo doesn't return keep Nasdaq's
    values. Returns how many were updated (0 if Yahoo failed -- callers decide whether stale prices
    are acceptable)."""
    if live is None:
        try:
            live = yahoo_quotes(list(stocks) + [e for e in etfs if e not in stocks])
        except Exception as e:
            log("Yahoo quotes failed:", e)
            return 0
    for table in (stocks, etfs):
        for sym, v in table.items():
            lq = live.get(sym)
            if not lq:
                continue
            if lq.get("m"):
                v["m"] = lq["m"]
            elif v.get("m") and v.get("p"):
                v["m"] = v["m"] * lq["p"] / v["p"]  # keep market cap in step with the live price
            v["p"] = lq["p"]
            if lq.get("pc") is not None:
                v["pc"] = rnd(lq["pc"], 3)
            if lq.get("v") is not None:
                v["v"] = lq["v"]
    log(f"  live prices for {len(live)} symbols (Yahoo)")
    return len(live)

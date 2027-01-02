"""SEC EDGAR fundamentals (XBRL company facts) -> f/<key>.json, refreshed on a rotation.

Uses SEC "frames" to get one canonical value per calendar period:
  CY2024     12-month duration (annual flows)
  CY2024Q3   3-month duration (quarterly flows; a missing Q4 is derived as FY - Q1 - Q2 - Q3)
  CY2024Q3I  instant (balance sheet at quarter end)
Then derives margins, returns on capital, growth, Piotroski F-score, Altman Z-score and the
numbers-only "moat indicators" scorecard described on the methodology page.
"""
from __future__ import annotations

import statistics as st
import time
from datetime import date, timedelta

from common import OUT_DATA, SEC_UA, clean, get, get_json, iso_now, log, today_et, read_json, rnd, safe_name, write_json

HEAD = {"User-Agent": SEC_UA, "Accept-Encoding": "gzip, deflate"}
TICKERS_URL = "https://www.sec.gov/files/company_tickers.json"
FACTS_URL = "https://data.sec.gov/api/xbrl/companyfacts/CIK{:010d}.json"

YEARS = 15
QUARTERS = 12

# concept fallbacks, first match with data wins (us-gaap, then ifrs-full)
FLOW = {
    "rev": ["Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax",
            "RevenueFromContractWithCustomerIncludingAssessedTax", "SalesRevenueNet", "RevenuesNetOfInterestExpense",
            "Revenue", "RevenueFromContractsWithCustomers"],
    "cogs": ["CostOfRevenue", "CostOfGoodsAndServicesSold", "CostOfGoodsSold", "CostOfSales"],
    "gp": ["GrossProfit"],
    "oi": ["OperatingIncomeLoss", "ProfitLossFromOperatingActivities"],
    "ni": ["NetIncomeLoss", "ProfitLossAttributableToOwnersOfParent", "ProfitLoss"],
    "pretax": ["IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest",
               "IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments",
               "ProfitLossBeforeTax"],
    "tax": ["IncomeTaxExpenseBenefit", "IncomeTaxExpenseContinuingOperations"],
    "int": ["InterestExpense", "InterestExpenseNonoperating", "InterestExpenseDebt", "FinanceCosts"],
    "ocf": ["NetCashProvidedByUsedInOperatingActivities", "CashFlowsFromUsedInOperatingActivities"],
    "capex": ["PaymentsToAcquirePropertyPlantAndEquipment", "PaymentsToAcquireProductiveAssets",
              "PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities"],
    "da": ["DepreciationDepletionAndAmortization", "DepreciationAndAmortization",
           "DepreciationAmortizationAndAccretionNet", "Depreciation", "DepreciationAndAmortisationExpense"],
    "rnd": ["ResearchAndDevelopmentExpense", "ResearchAndDevelopmentExpenseExcludingAcquiredInProcessCost"],
    "sbc": ["ShareBasedCompensation", "AllocatedShareBasedCompensationExpense"],
    "divpaid": ["PaymentsOfDividends", "PaymentsOfDividendsCommonStock", "DividendsPaidClassifiedAsFinancingActivities"],
    "buyback": ["PaymentsForRepurchaseOfCommonStock", "PaymentsForRepurchaseOfEquity"],
    "dilshares": ["WeightedAverageNumberOfDilutedSharesOutstanding"],
}
PER_SHARE = {"eps": ["EarningsPerShareDiluted", "EarningsPerShareBasicAndDiluted", "EarningsPerShareBasic",
                     "DilutedEarningsLossPerShare"],
             "dps": ["CommonStockDividendsPerShareDeclared", "CommonStockDividendsPerShareCashPaid"]}
INSTANT = {
    "assets": ["Assets"], "ca": ["AssetsCurrent", "CurrentAssets"], "liab": ["Liabilities"],
    "cl": ["LiabilitiesCurrent", "CurrentLiabilities"],
    "equity": ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest",
               "EquityAttributableToOwnersOfParent", "Equity"],
    "cash": ["CashAndCashEquivalentsAtCarryingValue", "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents",
             "Cash", "CashAndCashEquivalents"],
    "sti": ["ShortTermInvestments", "MarketableSecuritiesCurrent", "AvailableForSaleSecuritiesDebtSecuritiesCurrent"],
    "ltd": ["LongTermDebtNoncurrent", "LongTermDebt", "LongTermDebtAndCapitalLeaseObligations", "NoncurrentBorrowings"],
    "std": ["LongTermDebtCurrent", "DebtCurrent", "ShortTermBorrowings", "CurrentBorrowings"],
    "re": ["RetainedEarningsAccumulatedDeficit", "RetainedEarnings"],
    "ppe": ["PropertyPlantAndEquipmentNet", "PropertyPlantAndEquipment"],
    "gw": ["Goodwill"],
}
SHARES_DEI = ["EntityCommonStockSharesOutstanding"]

# Companies that moved to a new SEC registrant (usually a new holding company) in 2026: SEC's ticker
# list points at the new CIK, whose filings start with the move, so the history is merged in from
# the predecessor. The nightly log lists companies that produce no data ("no usable data for").
PREDECESSOR_CIKS = {
    "XOM": [34088],     # Exxon Mobil Corp -> new holding company (CIK 2115436)
    "SYY": [96021],     # Sysco Corp -> new holding company (CIK 2134688)
    "BN": [1001085],    # Brookfield Corp -> new registrant (CIK 2161815)
}


def merge_facts(new, old):
    """Add the predecessor's XBRL rows (`old`) under the successor's (`new`), in place. Where both
    report the same period, extraction keeps the latest filing, i.e. the successor's."""
    for tax, concepts in old.items():
        dst = new.setdefault(tax, {})
        for name, c in concepts.items():
            units = dst.setdefault(name, {"units": {}}).setdefault("units", {})
            for u, rows in c.get("units", {}).items():
                units[u] = rows + units.get(u, [])
    return new



def cik_map():
    path = OUT_DATA / "ref" / "sec_tickers.json"
    cached = read_json(path)
    if cached and cached.get("d") == today_et().isoformat():
        return cached["m"]
    try:
        j = get_json(TICKERS_URL, headers=HEAD)
        m = {}
        for v in j.values():
            m.setdefault(v["ticker"].upper().replace("-", "."), int(v["cik_str"]))
        write_json(path, {"d": today_et().isoformat(), "m": m})
        return m
    except Exception as e:
        log("SEC ticker map failed:", e)
        return cached["m"] if cached else {}


def _concept_rows(facts, names, kind):
    """Merge every fallback concept's rows (priority order) for one metric.
    kind: 'usd' (currency amounts), 'ps' (per share), 'sh' (share counts)."""
    out, cur = [], None
    for pri, n in enumerate(names):
        for tax in ("us-gaap", "ifrs-full"):
            c = facts.get(tax, {}).get(n)
            if not c:
                continue
            for u, rows in c.get("units", {}).items():
                ok = (kind == "sh" and u == "shares") or (kind == "ps" and "/shares" in u) or \
                     (kind == "usd" and "/" not in u and u not in ("shares", "pure"))
                if not ok:
                    continue
                if kind == "usd":
                    if cur is None:
                        cur = u
                    if u != cur:
                        continue
                for r in rows:
                    out.append((pri, r))
    return out, cur


def _days(a, b):
    return (date.fromisoformat(b) - date.fromisoformat(a)).days


def _durations(rows):
    """-> (annual {end: val}, quarterly {end: val}) choosing, per end date, the highest-priority
    concept and then the latest filing."""
    ann, qtr = {}, {}
    for pri, r in rows:
        st_, en = r.get("start"), r.get("end")
        if not st_ or not en:
            continue
        d = _days(st_, en)
        tgt = ann if 340 <= d <= 380 else qtr if 75 <= d <= 120 else None
        if tgt is None:
            continue
        rank = (-pri, r.get("filed", ""))
        if en not in tgt or rank > tgt[en][1]:
            tgt[en] = (r["val"], rank, st_)
    return ann, qtr


def _instants(rows):
    out = {}
    for pri, r in rows:
        en = r.get("end")
        if not en or r.get("start"):
            continue
        rank = (-pri, r.get("filed", ""))
        if en not in out or rank > out[en][1]:
            out[en] = (r["val"], rank)
    return {k: v[0] for k, v in out.items()}, {k: v[1][1] for k, v in out.items()}


def fy_label(end):
    y, m = int(end[:4]), int(end[5:7])
    return y - 1 if m <= 1 else y


def extract(facts):
    """-> annual {metric: {fy_end: val}}, quarterly {metric: {q_end: val}}, instants, currency."""
    A, Q, I = {}, {}, {}
    FD = {}  # (kind, metric) -> {end: filed date}, for split adjustment
    cur = None
    for k, names in FLOW.items():
        rows, u = _concept_rows(facts, names, "sh" if k == "dilshares" else "usd")
        if not rows:
            continue
        if k == "rev":
            cur = u
        ann, qtr = _durations(rows)
        a = {e: v[0] for e, v in ann.items()}
        q = {e: v[0] for e, v in qtr.items()}
        FD[("A", k)] = {e: v[1][1] for e, v in ann.items()}
        FD[("Q", k)] = {e: v[1][1] for e, v in qtr.items()}
        if k != "dilshares":
            # derive the fiscal Q4 (reported only in the 10-K) = FY - three earlier quarters
            for e, (fy, _, st_) in ann.items():
                if e in q:
                    continue
                inside = sorted(x for x in q if st_ < x < e)
                if len(inside) == 3:
                    q[e] = fy - sum(q[x] for x in inside)
        A[k], Q[k] = a, q
    for k, names in PER_SHARE.items():
        rows, _ = _concept_rows(facts, names, "ps")
        if rows:
            ann, qtr = _durations(rows)
            A[k] = {e: v[0] for e, v in ann.items()}
            Q[k] = {e: v[0] for e, v in qtr.items()}
            FD[("A", k)] = {e: v[1][1] for e, v in ann.items()}
            FD[("Q", k)] = {e: v[1][1] for e, v in qtr.items()}
    for k, names in INSTANT.items():
        rows, _ = _concept_rows(facts, names, "usd")
        if rows:
            I[k], _ = _instants(rows)
    rows = facts.get("dei", {}).get("EntityCommonStockSharesOutstanding", {}).get("units", {}).get("shares")
    if rows:
        I["shares"], FD[("I", "shares")] = _instants([(0, {k: v for k, v in r.items() if k != "start"}) for r in rows])
    return A, Q, I, cur, FD


def _near(d, end, tol=45):
    """Value in instant dict d nearest to `end` (within tol days)."""
    best = None
    for k, v in d.items():
        gap = abs(_days(k, end))
        if gap <= tol and (best is None or gap < best[0]):
            best = (gap, v)
    return best[1] if best else None


def split_adjust(A, Q, I, FD, splits):
    """SEC values are as reported; prices are split-adjusted. A value filed before a split is
    restated by that split (later filings that already restate history are left alone).
    splits: [[yyyymmdd, ratio], ...] from the price history."""
    if not splits:
        return
    sp = [(f"{t // 10000:04d}-{t // 100 % 100:02d}-{t % 100:02d}", r) for t, r in splits if r and r > 0 and r != 1]

    def factor(filed):
        f = 1.0
        for d, r in sp:
            if filed and d > filed:
                f *= r
        return f
    for kind, D in (("A", A), ("Q", Q)):
        for k in ("eps", "dps"):
            if k in D:
                fd = FD.get((kind, k), {})
                D[k] = {e: v / factor(fd.get(e)) for e, v in D[k].items()}
        if "dilshares" in D:
            fd = FD.get((kind, "dilshares"), {})
            D["dilshares"] = {e: v * factor(fd.get(e)) for e, v in D["dilshares"].items()}
    if "shares" in I:
        fd = FD.get(("I", "shares"), {})
        I["shares"] = {e: v * factor(fd.get(e)) for e, v in I["shares"].items()}


def build(facts, cik, splits=None):
    A, Q, I, cur, FD = extract(facts)
    if "rev" not in A and "ni" not in A:
        return None
    split_adjust(A, Q, I, FD, splits)
    this_year = today_et().year
    ends = {}
    for k in ("rev", "ni", "ocf", "oi"):
        for e in A.get(k, {}):
            ends.setdefault(fy_label(e), set()).add(e)
    # one fiscal-year end per label (the latest, in case of a fiscal-year change)
    fy = {y: max(es) for y, es in ends.items() if y >= this_year - YEARS}
    years = sorted(fy)[-YEARS:]
    if not years:
        return None
    fy_ends = [fy[y] for y in years]
    a = {"y": years, "end": fy_ends}
    for k in list(FLOW) + list(PER_SHARE):
        if k in A:
            a[k] = [A[k].get(e) for e in fy_ends]
    for k in list(INSTANT) + ["shares"]:
        if k in I:
            a[k] = [_near(I[k], e, 10 if k != "shares" else 120) for e in fy_ends]
    if "rev" in a and "cogs" in a:
        gp = a.get("gp", [None] * len(years))
        a["gp"] = [g if g is not None else (r - c if r is not None and c is not None else None)
                   for g, r, c in zip(gp, a["rev"], a["cogs"])]
    if "ocf" in a and "capex" in a:
        a["fcf"] = [o - (c or 0) if o is not None else None for o, c in zip(a["ocf"], a["capex"])]
    n = len(years)
    a["debt"] = [sum(x for x in (l, s_) if x is not None) if (l is not None or s_ is not None) else None
                 for l, s_ in zip(a.get("ltd", [None] * n), a.get("std", [None] * n))]

    # quarterly: last N quarter-end dates that have revenue or NI
    qends = sorted({e for kk in ("rev", "ni") for e in Q.get(kk, {})})[-QUARTERS:]
    q = {"end": qends, "p": [_qlabel(e) for e in qends]}
    for k in ("rev", "gp", "oi", "ni", "eps", "ocf", "capex", "cogs", "dilshares"):
        if k in Q:
            q[k] = [Q[k].get(e) for e in qends]
    if "rev" in q and "cogs" in q:
        gp = q.get("gp", [None] * len(qends))
        q["gp"] = [g if g is not None else (r - c if r is not None and c is not None else None)
                   for g, r, c in zip(gp, q["rev"], q["cogs"])]
    if "ocf" in q and "capex" in q:
        q["fcf"] = [o - (c or 0) if o is not None else None for o, c in zip(q["ocf"], q["capex"])]
    q.pop("cogs", None)

    # TTM: four consecutive quarters for flows; otherwise the latest fiscal year
    ttm = {}
    last4 = qends[-4:]
    consec = len(last4) == 4 and all(60 <= _days(x, y) <= 130 for x, y in zip(last4, last4[1:]))
    fresher = consec and (not fy_ends or last4[-1] > fy_ends[-1])
    for k in ("rev", "gp", "oi", "ni", "ocf", "capex", "fcf", "eps"):
        vals = q.get(k, [])[-4:]
        if fresher and len(vals) == 4 and all(v is not None for v in vals):
            ttm[k] = sum(vals)
        elif k in a and a[k][-1] is not None:
            ttm[k] = a[k][-1]
    for k in list(INSTANT) + ["shares"]:
        d = I.get(k, {})
        if d:
            ttm[k] = d[max(d)]
    ttm["debt"] = (ttm.get("ltd") or 0) + (ttm.get("std") or 0) if ("ltd" in ttm or "std" in ttm) else None
    ttm["asof"] = last4[-1] if fresher else (fy_ends[-1] if fy_ends else None)

    ratios = derive_ratios(a)
    scores = {"f": piotroski(a), "q": moat_scorecard(a, ratios)}
    growth = derive_growth(a)
    return clean({"asof": iso_now(), "cik": cik, "cur": cur, "a": a, "q": q, "ttm": ttm, "r": ratios,
                  "g": growth, "sc": scores})


def _qlabel(end):
    """Calendar quarter of a period end; 52/53-week years ending in the first days of a month
    count toward the previous month."""
    d = date.fromisoformat(end) - timedelta(days=7)
    return f"{d.year}Q{(d.month - 1) // 3 + 1}"


def _consecutive(keys):
    for (y1, q1), (y2, q2) in zip(keys, keys[1:]):
        if (y2 * 4 + q2) - (y1 * 4 + q1) != 1:
            return False
    return True


def _div(a, b):
    if a is None or b in (None, 0):
        return None
    return a / b


def derive_ratios(a):
    n = len(a["y"])
    get = lambda k: a.get(k, [None] * n)
    rev, gp, oi, ni, ocf, fcf, capex = get("rev"), get("gp"), get("oi"), get("ni"), get("ocf"), get("fcf"), get("capex")
    eq, assets, cash, debt, tax, pretax, da, intr = get("equity"), get("assets"), get("cash"), get("debt"), get("tax"), get("pretax"), get("da"), get("int")
    r = {k: [] for k in ("gm", "om", "nm", "fcfm", "roe", "roa", "roic", "capex_rev", "fcf_ni", "de", "nd_ebitda", "icov")}
    for i in range(n):
        p = lambda arr: arr[i - 1] if i > 0 else None
        avg = lambda arr: ((arr[i] + p(arr)) / 2) if arr[i] is not None and p(arr) is not None else arr[i]
        r["gm"].append(_pc(_div(gp[i], rev[i])))
        r["om"].append(_pc(_div(oi[i], rev[i])))
        r["nm"].append(_pc(_div(ni[i], rev[i])))
        r["fcfm"].append(_pc(_div(fcf[i], rev[i])))
        e = avg(eq)
        r["roe"].append(_pc(_div(ni[i], e)) if e and e > 0 else None)
        r["roa"].append(_pc(_div(ni[i], avg(assets))))
        t = _div(tax[i], pretax[i])
        t = 0.21 if t is None or t < 0 or t > 0.5 else t
        ic = None
        if eq[i] is not None:
            ic = eq[i] + (debt[i] or 0) - (cash[i] or 0)
        r["roic"].append(_pc(_div(oi[i] * (1 - t), ic)) if oi[i] is not None and ic and ic > 0 else None)
        r["capex_rev"].append(_pc(_div(capex[i], rev[i])))
        r["fcf_ni"].append(rnd(_div(fcf[i], ni[i]), 2) if ni[i] and ni[i] > 0 else None)
        r["de"].append(rnd(_div(debt[i], eq[i]), 2) if eq[i] and eq[i] > 0 else None)
        ebitda = (oi[i] + (da[i] or 0)) if oi[i] is not None else None
        nd = (debt[i] or 0) - (cash[i] or 0) if debt[i] is not None or cash[i] is not None else None
        r["nd_ebitda"].append(rnd(_div(nd, ebitda), 2) if ebitda and ebitda > 0 and nd is not None else None)
        r["icov"].append(rnd(_div(oi[i], intr[i]), 1) if intr[i] and intr[i] > 0 and oi[i] is not None else None)
    return r


def _pc(x):
    return rnd(x * 100, 1) if x is not None else None


def cagr(arr, years):
    vals = [v for v in arr]
    if len(vals) <= years:
        return None
    a, b = vals[-1 - years], vals[-1]
    if a is None or b is None or a <= 0 or b <= 0:
        return None
    return rnd(((b / a) ** (1 / years) - 1) * 100, 1)


def derive_growth(a):
    g = {}
    for k in ("rev", "ni", "eps", "fcf", "dps"):
        if k in a:
            for yrs in (1, 3, 5, 10):
                g[f"{k}{yrs}"] = cagr(a[k], yrs)
    sh = a.get("dilshares") or a.get("shares")
    if sh:
        g["sh5"] = rnd((sh[-1] / sh[-6] - 1) * 100, 1) if len(sh) > 5 and sh[-1] and sh[-6] else None
        g["sh1"] = rnd((sh[-1] / sh[-2] - 1) * 100, 1) if len(sh) > 1 and sh[-1] and sh[-2] else None
    return g


def piotroski(a):
    """Classic 9-point F-score from the two most recent fiscal years."""
    if len(a["y"]) < 2:
        return None
    v = lambda k, i: (a.get(k) or [None] * len(a["y"]))[i]
    ni, ni0 = v("ni", -1), v("ni", -2)
    ta, ta0 = v("assets", -1), v("assets", -2)
    ocf = v("ocf", -1)
    if None in (ni, ta, ta0, ocf) or not ta or not ta0:
        return None
    parts = {}
    roa, roa0 = ni / ta, (ni0 / ta0 if ni0 is not None else None)
    parts["Positive net income"] = ni > 0
    parts["Positive operating cash flow"] = ocf > 0
    parts["Return on assets improved"] = roa0 is not None and roa > roa0
    parts["Cash flow exceeds net income"] = ocf > ni
    ltd, ltd0 = v("ltd", -1) or 0, v("ltd", -2) or 0
    parts["Long-term debt ratio fell"] = (ltd / ta) <= (ltd0 / ta0)
    ca, cl, ca0, cl0 = v("ca", -1), v("cl", -1), v("ca", -2), v("cl", -2)
    parts["Current ratio improved"] = bool(ca and cl and ca0 and cl0 and ca / cl > ca0 / cl0)
    sh, sh0 = (v("dilshares", -1) or v("shares", -1)), (v("dilshares", -2) or v("shares", -2))
    parts["No new shares issued"] = bool(sh and sh0 and sh <= sh0 * 1.005)
    gp, gp0, rev, rev0 = v("gp", -1), v("gp", -2), v("rev", -1), v("rev", -2)
    parts["Gross margin improved"] = bool(gp is not None and gp0 is not None and rev and rev0 and gp / rev > gp0 / rev0)
    parts["Asset turnover improved"] = bool(rev and rev0 and rev / ta > rev0 / ta0)
    return {"score": sum(parts.values()), "parts": parts, "year": a["y"][-1]}


def altman_z(a, mcap, financial=False):
    """Original Altman Z (public manufacturers). Not meaningful for banks / insurers."""
    if financial or not mcap:
        return None
    v = lambda k: (a.get(k) or [None])[-1]
    ta, tl, ca, cl, re_, oi, rev = v("assets"), v("liab"), v("ca"), v("cl"), v("re"), v("oi"), v("rev")
    if not ta or not tl or None in (ca, cl, oi, rev):
        return None
    z = 1.2 * (ca - cl) / ta + 1.4 * (re_ or 0) / ta + 3.3 * oi / ta + 0.6 * mcap / tl + 1.0 * rev / ta
    zone = "safe" if z > 2.99 else "grey" if z >= 1.81 else "distress"
    return {"score": rnd(z, 2), "zone": zone}


def _vals(arr, n=10):
    return [x for x in (arr or [])[-n:] if x is not None]


def moat_scorecard(a, r):
    """Nine quantitative signs of a durable competitive advantage, each scored 0-2 (max 18).
    It's numbers only and backward-looking: high, steady returns on capital and margins are
    what a moat tends to produce, not proof that one exists."""
    roic = _vals(r["roic"]); gm = _vals(r["gm"]); fcfm = _vals(r["fcfm"])
    ret_name = "Return on invested capital"
    if len(roic) < 4 and len(_vals(r["roe"])) >= 4:
        roic, ret_name = _vals(r["roe"]), "Return on equity"  # banks / insurers: no operating income line
    rev = _vals(a.get("rev")); capr = _vals(r["capex_rev"]); fcfni = _vals(r["fcf_ni"])
    if len(rev) < 5 or len(roic) < 4:
        return {"score": None, "why": "Needs at least 5 years of reported financials."}
    parts = []

    def add(name, pts, detail):
        parts.append({"n": name, "p": pts, "d": detail})
    med = st.median
    m = med(roic)
    add(ret_name, 2 if m >= 15 else 1 if m >= 10 else 0, f"median {m:.1f}% over {len(roic)} yrs")
    share = sum(x >= 10 for x in roic) / len(roic)
    add(("ROIC" if ret_name.endswith("capital") else "ROE") + " consistency", 2 if share >= 0.8 else 1 if share >= 0.6 else 0, f"{share * 100:.0f}% of years at 10%+")
    if len(gm) >= 4:
        mg = med(gm)
        add("Gross margin level", 2 if mg >= 40 else 1 if mg >= 25 else 0, f"median {mg:.1f}%")
        sd = st.pstdev(gm)
        add("Gross margin stability", 2 if sd <= 3 else 1 if sd <= 6 else 0, f"std. dev. {sd:.1f} pts")
    else:
        add("Gross margin level", 0, "not reported"); add("Gross margin stability", 0, "not reported")
    yrs = min(5, len(rev) - 1)
    c = ((rev[-1] / rev[-1 - yrs]) ** (1 / yrs) - 1) * 100 if rev[-1 - yrs] > 0 and rev[-1] > 0 else None
    downs = sum(1 for x, y in zip(rev[-6:], rev[-5:]) if y < x)
    add("Revenue growth durability", 2 if c is not None and c >= 8 and downs <= 1 else 1 if c is not None and c >= 3 else 0,
        f"{yrs}-yr CAGR {c:.1f}%, {downs} down yr(s)" if c is not None else "n/a")
    if fcfm:
        pos = sum(x > 0 for x in fcfm) / len(fcfm)
        conv = med(fcfni) if fcfni else None
        pts = 2 if (conv is not None and conv >= 0.9 and med(fcfm) >= 10) else 1 if pos >= 0.8 else 0
        add("Free cash flow conversion", pts, f"median FCF margin {med(fcfm):.1f}%" + (f", FCF/NI {conv:.2f}" if conv is not None else ""))
    else:
        add("Free cash flow conversion", 0, "not reported")
    if capr:
        mc = med(capr)
        add("Low capital intensity", 2 if mc <= 5 else 1 if mc <= 10 else 0, f"capex {mc:.1f}% of revenue")
    else:
        add("Low capital intensity", 0, "not reported")
    nd = _vals(r["nd_ebitda"], 1)
    debt, cash = (a.get("debt") or [None])[-1], (a.get("cash") or [None])[-1]
    if debt is not None and cash is not None and cash >= debt:
        add("Balance sheet strength", 2, "net cash")
    elif nd:
        add("Balance sheet strength", 2 if nd[-1] <= 1 else 1 if nd[-1] <= 3 else 0, f"net debt / EBITDA {nd[-1]:.1f}x")
    else:
        add("Balance sheet strength", 0, "n/a")
    sh = [x for x in _vals(a.get("dilshares") or a.get("shares"), 6) if x]  # a 0 is a filing error
    if len(sh) >= 4:
        ch = (sh[-1] / sh[0] - 1) * 100
        add("Share count discipline", 2 if ch <= 0 else 1 if ch <= 5 else 0, f"{ch:+.1f}% over {len(sh) - 1} yrs")
    else:
        add("Share count discipline", 0, "n/a")
    total = sum(p["p"] for p in parts)
    score = round(total / (2 * len(parts)) * 100)
    label = "Strong" if score >= 75 else "Moderate" if score >= 50 else "Weak"
    return {"score": score, "label": label, "pts": total, "max": 2 * len(parts), "parts": parts}


# Filings that change a company's XBRL financial data (companyfacts).
FINANCIAL_FORMS = {"10-K", "10-Q", "20-F", "40-F", "10-KT", "10-QT", "10-K/A", "10-Q/A", "20-F/A", "40-F/A", "6-K"}
INDEX_URL = "https://www.sec.gov/Archives/edgar/daily-index/{y}/QTR{q}/master.{d}.idx"


def recent_filers(since, until):
    """{cik: latest filing date} for financial filings between `since` (exclusive) and `until`
    (inclusive), from EDGAR's daily master index: one small file per business day, instead of
    re-downloading every company's full financial record every night."""
    out, d, days = {}, since + timedelta(days=1), 0
    while d <= until:
        if d.weekday() < 5:
            try:
                txt = get(INDEX_URL.format(y=d.year, q=(d.month - 1) // 3 + 1, d=d.strftime("%Y%m%d")),
                          headers=HEAD, retries=1, timeout=30).text
                days += 1
                for line in txt.splitlines():
                    parts = line.split("|")
                    if len(parts) == 5 and parts[0].isdigit() and parts[2] in FINANCIAL_FORMS:
                        out[int(parts[0])] = max(out.get(int(parts[0]), ""), d.isoformat())
            except Exception as e:  # holidays have no index (SEC answers 403 or 404)
                if "404" not in str(e) and "403" not in str(e):
                    log(f"sec: index {d} failed: {str(e)[:80]}")
            time.sleep(0.15)
        d += timedelta(days=1)
    log(f"sec: daily index {since + timedelta(days=1)}..{until}: {days} days, {len(out)} companies filed")
    return out


def _why_empty(facts):
    """One-line explanation of why build() produced nothing, for the log."""
    A, _, _, cur, _ = extract(facts)
    taxes = {t: len(v) for t, v in facts.items()}
    last = {k: max(A[k]) for k in ("rev", "ni") if A.get(k)}
    out = f"taxonomies={taxes} cur={cur} annual={sorted(A)[:12]} latest={last}"
    for tax, cs in facts.items():  # a peek at the raw rows
        if tax == "dei":
            continue
        name = "Revenues" if "Revenues" in cs else "NetIncomeLoss" if "NetIncomeLoss" in cs else next(iter(cs), None)
        if name:
            units = cs[name].get("units", {})
            u = next(iter(units), None)
            rows = units.get(u, []) if u else []
            out += f" | {tax}: concepts={list(cs)[:8]} {name}[{u}] n={len(rows)} last3={rows[-3:]}"
    return out


def run(symbols_by_cap, recent_reporters=(), *, budget_s=1500, rps=8, only_syms=None, rotation=250):
    """symbols_by_cap: list of (symbol, market cap) for common stocks. only_syms: debug a few symbols."""
    if "@" not in SEC_UA:
        log("sec: SEC_USER_AGENT (with a contact email) not set -> skipping SEC fundamentals")
        return
    m = cik_map()
    if not m:
        return
    state_path = OUT_DATA / "ref" / "sec_state.json"
    saved = read_json(state_path) or {}
    state = saved.get("s", {})
    today = today_et()
    cands = [(s, cap) for s, cap in symbols_by_cap if s in m]
    cap_of = dict(cands)

    # Refresh only what can have changed: companies that filed a 10-K/10-Q/20-F/... since the last
    # run (EDGAR daily index), companies never fetched, plus a small rotation of the oldest records
    # as a safety net (~3 weeks for the whole market; the Saturday run's bigger budget does more).
    idx_through = date.fromisoformat(saved["idx"]) if saved.get("idx") else today - timedelta(days=3)
    filed = recent_filers(idx_through, today)
    fresh = [s for s, _ in cands if m[s] in filed and (state.get(s) or "") <= filed[m[s]]]
    never = [s for s, _ in cands if s not in state]
    oldest = sorted((s for s, _ in cands if s in state), key=lambda s: (state[s], -(cap_of[s] or 0)))
    by_cap = lambda xs: sorted(xs, key=lambda s: -(cap_of[s] or 0))
    queue = list(dict.fromkeys(by_cap(fresh) + by_cap(never) + oldest[:rotation]))
    queue = [s for s in queue if state.get(s) != today.isoformat()]
    log(f"sec: {len(fresh)} filed since {idx_through}, {len(never)} never fetched, rotation {rotation}")
    if only_syms:
        queue = [s for s in only_syms if s in m]
        log(f"sec: debug run for {queue} (unmapped: {[s for s in only_syms if s not in m]})")
    empty, failed = [], []
    log(f"sec: {len(cands)} mapped, {len(queue)} due; budget {budget_s}s")
    t0 = time.time(); done = fails = 0
    for s in queue:
        if time.time() - t0 > budget_s:
            break
        ts = time.time()
        try:
            facts = get_json(FACTS_URL.format(m[s]), headers=HEAD, retries=2, timeout=60).get("facts", {})
            for old_cik in PREDECESSOR_CIKS.get(s, []):
                if old_cik != m[s]:
                    time.sleep(1 / rps)
                    merge_facts(facts, get_json(FACTS_URL.format(old_cik), headers=HEAD, retries=2, timeout=60).get("facts", {}))
            ev = read_json(OUT_DATA / "h" / safe_name(s) / "ev.json") or {}
            rec = build(facts, m[s], ev.get("spl"))
            if rec:
                write_json(OUT_DATA / "f" / f"{safe_name(s)}.json", rec)
            else:
                empty.append(s)
                if only_syms or len(empty) <= 15:
                    log(f"sec: {s} produced no file: {_why_empty(facts)}")
            state[s] = today.isoformat(); done += 1
        except Exception as e:
            if "404" in str(e):  # no XBRL data at all (many closed-end funds): don't retry nightly
                state[s] = today.isoformat()
            fails += 1; failed.append(s)
            if only_syms or len(failed) <= 15:
                log(f"sec: {s} failed: {str(e)[:160]}")
                if only_syms:
                    import traceback; traceback.print_exc()
            if "429" in str(e) or ("403" in str(e) and "companyfacts" in str(e)):
                log("sec: blocked/throttled, stopping:", str(e)[:100]); break
        time.sleep(max(0, 1 / rps - (time.time() - ts)))
        if done and done % 250 == 0:
            log(f"  sec: {done} done, {fails} failed, {int(time.time() - t0)}s")
    # the index is "done through today" only if the queue finished; otherwise re-read it next time
    finished = not only_syms and time.time() - t0 <= budget_s
    write_json(state_path, {"asof": iso_now(), "s": state,
                            "idx": today.isoformat() if finished else saved.get("idx")})
    log(f"sec: refreshed {done}, failed {fails}; no usable data for {len(empty)}: {empty[:40]}")

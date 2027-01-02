"""Shared helpers for the N30 Markets data pipeline.

Output layout (all JSON, served statically by GitHub Pages):
  OUT_LIVE/   small files rewritten every intraday run (published to the n30-live Pages site)
  OUT_DATA/   large nightly files: per-ticker pages, history, fundamentals (n30-markets site)

Both directories double as the pipeline's cache: CI checks out the currently published copy
first, so a run only needs to refresh what changed.
"""
from __future__ import annotations

import json
import math
import os
import time
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from curl_cffi import requests as creq

ROOT = Path(__file__).resolve().parent.parent
OUT_LIVE = Path(os.environ.get("N30_OUT_LIVE", ROOT / "out" / "live"))
OUT_DATA = Path(os.environ.get("N30_OUT_DATA", ROOT / "out" / "data"))
ET = ZoneInfo("America/New_York")

# SEC asks automated clients to identify themselves with a contact address. Kept out of the
# public code on purpose: set SEC_USER_AGENT (a GitHub Actions secret in CI).
SEC_UA = os.environ.get("SEC_USER_AGENT") or ""

_session = None


def session():
    """Browser-impersonating session (Nasdaq's API stalls plain python-requests clients)."""
    global _session
    if _session is None:
        _session = creq.Session(impersonate="chrome")
    return _session


def get(url, *, retries=3, timeout=45, headers=None, backoff=4.0):
    last = None
    for i in range(retries):
        try:
            r = session().get(url, timeout=timeout, headers=headers)
            if r.status_code == 200:
                return r
            last = RuntimeError(f"HTTP {r.status_code} for {url}")
            if r.status_code in (403, 404):
                break
        except Exception as e:  # network hiccup
            last = e
        time.sleep(backoff * (i + 1))
    raise last


def get_json(url, **kw):
    return get(url, **kw).json()


def now_et():
    return datetime.now(timezone.utc).astimezone(ET)


def today_et():
    """The date in New York. The runners' clock is UTC, which rolls over at 7-8pm ET -- before the
    nightly build usually starts -- so date.today() there is already "tomorrow"."""
    return now_et().date()


def iso_now():
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def num(x, default=None):
    """Parse '$1,234.5', '-0.27%', 'N/A', '' -> float or default."""
    if x is None:
        return default
    if isinstance(x, (int, float)):
        return default if (isinstance(x, float) and (math.isnan(x) or math.isinf(x))) else float(x)
    s = str(x).strip().replace("$", "").replace(",", "").replace("%", "")
    if s in ("", "N/A", "NA", "--", "None", "nan"):
        return default
    try:
        v = float(s)
        return default if math.isnan(v) or math.isinf(v) else v
    except ValueError:
        return default


def rnd(x, n=2):
    if x is None:
        return None
    try:
        if math.isnan(x) or math.isinf(x):
            return None
    except TypeError:
        return None
    return round(float(x), n)


def write_json(path: Path, obj, *, compact=True):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        if compact:
            json.dump(obj, f, separators=(",", ":"), ensure_ascii=False, allow_nan=False, default=_default)
        else:
            json.dump(obj, f, indent=1, ensure_ascii=False, allow_nan=False, default=_default)
    os.replace(tmp, path)


def _default(o):
    if hasattr(o, "isoformat"):
        return o.isoformat()
    if hasattr(o, "item"):
        return o.item()
    raise TypeError(type(o))


def read_json(path: Path, default=None):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def clean(obj):
    """Recursively replace NaN/inf with None so json.dump(allow_nan=False) never fails."""
    if isinstance(obj, dict):
        return {k: clean(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [clean(v) for v in obj]
    if isinstance(obj, float) and (math.isnan(obj) or math.isinf(obj)):
        return None
    if hasattr(obj, "item") and not isinstance(obj, (str, bytes)):
        try:
            return clean(obj.item())
        except Exception:
            return obj
    return obj


_RESERVED = {"CON", "PRN", "AUX", "NUL"} | {f"COM{i}" for i in range(10)} | {f"LPT{i}" for i in range(10)}


def safe_name(sym: str) -> str:
    """Ticker -> filename-safe key (BRK/B, BRK.B, ^GSPC, ES=F all map cleanly). Windows device
    names (CON, PRN, AUX, NUL, COM1...) get a trailing underscore: opening "CON.json" on
    Windows reads from the console and hangs. Mirrored by fkey() in site/assets/app.js."""
    k = sym.replace("/", ".").replace("^", "_").replace("=", "-").upper()
    return k + "_" if k.split(".")[0] in _RESERVED else k


def log(*a):
    print(f"[{now_et():%H:%M:%S}]", *a, flush=True)

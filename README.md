# N30 Markets

The markets section of [N30](https://nwimmy.github.io/n30/): a market overview that refreshes about every
15 minutes during trading hours, deep-dive pages for every US-listed stock and ETF, a screener,
a compare tool, an ETF explorer, a macro dashboard and a methodology page. It runs entirely on free
public data, free GitHub Actions and GitHub Pages.

Not investment advice.

## Layout

| Path | What |
|---|---|
| `site/` | The static front end (HTML/CSS/vanilla JS, no build step). Deployed to `NWimmy/n30` under `markets/` → `https://nwimmy.github.io/n30/markets/` |
| `pipeline/snapshot.py` | Intraday snapshot (Nasdaq whole-market screeners + Yahoo for indexes/futures/FX/crypto) → `n30-live` |
| `pipeline/nightly.py` | Nightly build: price history, Yahoo details, SEC fundamentals, scores, macro, earnings, screener tables → `n30-markets` `gh-pages` |
| `pipeline/history.py` / `yinfo.py` / `sec.py` / `refdata.py` | The individual data sources |
| `.github/workflows/nightly.yml` | Nightly + Saturday catch-up job (this repo) |
| `live-repo/.github/workflows/intraday.yml` | The 15-minute job; lives in the separate `NWimmy/n30-live` repo |
| `dev_serve.py` | Local preview that mirrors the Pages URL layout |

All three sites share the `nwimmy.github.io` origin, so the pages fetch `/n30-live/…` and `/n30-markets/…` directly.

## Run locally

```
pip install -r requirements.txt
cd pipeline
python snapshot.py --force                 # intraday snapshot -> out/live
python nightly.py --hist-full 300 --info-budget 120 --sec-budget 120   # small nightly -> out/data
cd .. && python dev_serve.py               # http://localhost:8030/n30/markets/
```

Set `SEC_USER_AGENT` (for example `"N30 Markets contact@example.com"`) before running the SEC step. SEC asks
automated clients to identify themselves. In CI it's the `SEC_USER_AGENT` repository secret.

## Data refresh

- **Intraday** (about every 15 min, weekdays during market hours): quotes for ~12.7k symbols, tiles, heatmap, breadth, movers, headlines.
- **Nightly**: one month of history for every symbol, plus a rotating full-history rebuild (catches splits); Yahoo details and SEC
  fundamentals on time-boxed rotations (large caps and fresh reporters first); macro (FRED); earnings calendar; screener / ETF tables.
- **Saturday**: the same with larger budgets, to work through the rotation backlog.

Ticker file names go through `common.safe_name` / `fkey()` in `site/assets/app.js`. Windows device names (CON, PRN, AUX, NUL,
COM1…, LPT1…) get a trailing underscore, because opening `CON.json` on Windows hangs.

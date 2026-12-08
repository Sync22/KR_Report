# Market Data Runbook

## Current Operating Source

The active market-data path is one Toss OpenAPI capture at `20:05` KST on each Korean business day, after the Toss KR calendar's integrated after-market closes at `20:00`. The stored `baseline_time=20:00` denotes that market-close boundary; the actual request time remains in each row's fetched/observed timestamp. The capture stores the bounded web-view values: KOSPI/KOSDAQ level and change, market-level individual/foreigner/institution flow, and named turnover Top20 split into stocks and ETFs. It also refreshes the full KR listing cache from fixed `KOSPI`, `KOSDAQ`, and `KR_ETC` `stocks/all` calls; stored search reads this cache without calling Toss. To calculate next-day close reassessment, it requests available quote and flow references for every valid daily-summary candidate in batches of at most two symbols; the public priority projection remains Top2.

- `StockMonitor-TossCloseSnapshot` runs the close capture through `toss-market-context-capture`.
- KRX Open API and KRX Data Marketplace tasks are removed from normal scheduler registration.
- Existing KRX rows remain intact for historical analysis and old report windows; they are not a live fallback for the web-view.
- The Toss snapshot is a stored close reference, not an intraday quote or execution signal.

The capture event is `completed` only when all required domains are present: exactly 20 unique ranked turnover symbols with amounts, usable stock/ETF classification for each ranked symbol, both KOSPI/KOSDAQ index values and changes, six market-flow groups (three investor types for each market), a complete stock-universe response, and stored close quote plus foreigner/institution flow for every valid daily-summary candidate. Otherwise the event is `partial` or `empty` and names missing domains. Incomplete stock-universe responses do not replace the last complete cache. Unclassified symbols are not persisted as stocks by default, and operator health flags partial/failed capture events. Snapshot-date lookup uses ranked capture rows, so candidate-only quote rows cannot advance the market snapshot date.

The GET-only market view carries the capture status and missing domains into its stored context/freshness fields. A same-date partial capture is labeled `partial`, not `exact`; a failed attempt with no saved rows is exposed separately from the last stored snapshot date. An absent event after the scheduled window warns in operator health when the Toss task is registered and healthy and the Korean business date is not suppressed.

### Read scheduler and capture status separately

Use the Windows task result to check process execution and the latest `toss-market-context` / `capture` operation event to check data coverage. A scheduler result of `0` can accompany a guarded skip, `completed`, `partial`, or `empty`. A scheduled exception records `failed` when the event write is possible. Operator status flags `partial` and `empty` for attention even when the task ran successfully. The stock search shows the retained listing date; a fresh market snapshot can still use an earlier complete listing cache.

The event detail includes `stock_universe_diagnostics` for KOSPI, KOSDAQ, and KR_ETC with a status, response row count when known, and numeric HTTP status when known. Statuses are `SUCCESS`, `EMPTY`, `HTTP_ERROR`, `AUTH_ERROR`, `RATE_LIMITED`, `NETWORK_ERROR`, `VALIDATION_ERROR`, `PARSE_ERROR`, and `UNKNOWN_ERROR`. `NOT_ATTEMPTED` identifies markets after a request failure halted the existing sequence. Counts observed before that failure are retained. An empty KR_ETC response is allowed when KOSPI and KOSDAQ are complete. A partial listing does not replace the earlier cache.

`get_stock_universe().available` describes the request sequence. It may be `true` when a returned listing has `VALIDATION_ERROR`. Before writing the cache, the capture CLI requires a returned count for all three markets, nonempty KOSPI and KOSDAQ results, a nonempty combined listing, and valid fields on every row. It reports `coverage.stock_universe.complete` only when those checks pass and the write count matches.

The diagnostic stores no response bodies or credential values and uses the existing event detail field. It applies to future captures after deployment. The provider cause of the recorded November 9–24 incidents remains unknown.

### Pace Toss listing requests

KOSPI, KOSDAQ, and KR_ETC use the same `STOCK_ALL` group. Toss documents a maximum of one request per second per client and API group. The November 25 capture recorded KOSPI success with 2,494 rows, KOSDAQ HTTP 429, and KR_ETC not attempted. The previous code sent the next request as soon as the prior response returned. This supports the missing interval as a cause of that 429. The logs do not identify other callers sharing the client's quota. [Toss rate-limit overview](https://openapi.tossinvest.com/openapi-docs/overview.md)

One provider instance now waits at least 1.1 seconds from completion of each `STOCK_ALL` attempt to the next send, measured with a monotonic clock. The existing one-time 401 recovery follows the same interval. The wait can increase based on an advertised TPS (`X-RateLimit-Limit`) or, with zero tokens remaining, the refill estimate (`X-RateLimit-Reset` in seconds), each with a 0.1-second margin. Missing or invalid headers leave the fixed floor in place. If a server hint extends the cooldown beyond the configured request timeout, the next send stops safely. On HTTP 429, the current capture retains its partial diagnostics and stops without a retry or token reissue. A valid `Retry-After` or refill estimate from the 429 can only delay a later call on that same provider instance. [Toss header semantics](https://openapi.tossinvest.com/openapi-docs/overview.md)

Three successful requests typically add 2.2 seconds of waiting to the capture. This pacing is confined to one provider instance. A separate process using the same Toss client can still consume the server-side quota. Cache completeness and replacement rules are unchanged.

## KR Calendar Cross-Check

Use the operator command when checking a proposed observation schedule or test window. It reads the Toss KR calendar, compares explicit dates with local weekday/holiday rules, and never changes either source of scheduling authority:

```powershell
python -m stock_monitor toss-market-calendar-check --date 2026-10-01 --date 2026-10-02 --json
python -m stock_monitor toss-market-calendar-check --date 2026-10-01 --date 2026-10-02 --live --confirm-token-reissue --json
```

Plan mode makes no network request. Live mode reports each match, mismatch, or unverified date; any mismatch or unknown result exits nonzero. The command performs no DB write and adds no scheduled task. The existing 20:05 capture requires the stock-universe cache schema to be current before its next scheduled run.

## Parked Proposal: KOSPI/KOSDAQ Rapid-Move Telegram Alert

This older idea is outside the active TODO2 queue. Its API availability and trigger thresholds are not currently verified or approved. Reopen it as a separate planning task and check current Toss documentation before implementation.
## Historical KRX Data and Recovery

Existing KRX Open API and Data Marketplace rows remain available for historical analysis. Their refresh tasks have been removed from normal scheduling; KRX data must not fill missing current Toss values.

| Data | Historical use | Current boundary |
| --- | --- | --- |
| KRX Open API daily stock/ETF/index rows | Review past dates and existing reports. | No normal refresh schedule or current web-view fallback. |
| KRX Data Marketplace `[12008]` / `[12009]` / `[12010]` rows | Review previously stored samples and historical flow. | No normal scheduled ingest; do not treat old `[12009]` catch-up instructions as active. |
| Naver taxonomy and operator category snapshots | Explain the source and date of historical category labels. | Keep separate from Toss market references and do not copy today’s labels backward. |

A new KRX repair/import is a separate, bounded operation that needs explicit scope. Before any approved write, inspect the current CLI help, run `db-verify`, take a backup, review a date-limited dry run, and verify the stored result. Do not register or revive a KRX scheduler task from this historical record.

Detailed May 2026 capture, backfill, login, schema, and sample-validation notes were superseded by the current Toss baseline. Historical execution evidence remains in [history.md](history.md); the current market contract is this page’s [Current Operating Source](#current-operating-source), and scheduler timings are in [mini-pc-runbook.md](mini-pc-runbook.md).

### Main after-market provisional snapshot
`StockMonitor-PreliminaryMarketClose` runs on trading days at 16:05 KST and checks for missing fields only at 17:05, 18:05, and 19:05. The 16:05 slot is skipped on known delayed-close days. It uses only KOSPI and KOSDAQ daily index candles and Toss KOSPI market foreign flow, records the source flow time separately from retrieval, and writes the date-tagged `data/main-preliminary-close.json` atomically. Do not register live on a test machine or run the wrapper to validate without explicit provider/operations approval. Operator pause and calendar guards apply. It does not replace or write the usual 20:05 archive, and neither scheduler sends Telegram as part of this provisional capture.

Public Main reads the saved file without making new after-hours upstream requests. On today's Main each value uses exact-date stored data first, then same-day provisional, then an explicitly dated historical reference or a missing state. A late or partial 20:05 capture does not erase other provisional values. The short day wrap separates market facts from up to two already-vetted agenda headlines from the morning briefing for that session; no headlines are invented or presented as a cause. No NXT quote, stock-specific flow, or trading advice is added.

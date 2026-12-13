# Surface Guide

Public-safe web-view, operator admin surface, rotation overlay, and realtime-first information architecture.

## Included sections
- Surface Contract
- Admin GUI Plan
- Rotation Overlay Plan
- Realtime-First Pruning Plan
- Web-View Main Layout First Pass

<!-- Merged from: docs/codex/surface-guide.md -->
## Surface Contract

## Purpose

This document fixes the product boundary between the operator control surface, the shared read-only information surface, and the future private review surface.

The decision is:

- `admin-gui` is the local operator operations console.
- `web-view` is a separate read-only user page.
- `operator-review` is a standalone private review surface for selected-date candidate evidence.
- They may share SQLite, repository queries, and summary logic.
- They must not share HTTP control endpoints or raw operator status payloads.

This is a permission and API boundary, not just a visual layout boundary.

## Surface Split

| Surface | Audience | Purpose | Network boundary | HTTP methods | Capability |
| --- | --- | --- | --- | --- | --- |
| `admin-gui` | Operator only | Run operations status, local controls, recovery, settings, and audit | Loopback/local by default | `GET` + guarded `POST` | Scheduler, no-run dates, worker/status, recovery controls, safe settings, admin audit |
| `web-view` | Trusted friends or external read-only viewers | Consume public-safe stored-data projections | Loopback by default; shared read-only only through reviewed tunnel/access path | `GET` for data; existing access-gate `POST /auth/login` and `GET /auth/logout` only | Archive, daily summaries, dated categories, ETF/flow references, market mood, on-demand Top2 chart/indicator context, public-safe candidate/news summaries |
| Next.js preview | Local-only preview of the future friend-facing read-only viewer, plus an isolated Chart Lab test tab | Public-safe archive, daily, Main Top2, watch-candidate, market/flow/ETF, category/rotation, observation/review, intraday history, stock-search, stock-detail, and local Chart Lab | Loopback only; not externally shared | Public routes are `GET` only; Chart Lab has same-origin loopback monitor controls. No access-code or login/logout routes. | Public stored projections use read-only Node SQLite services. Chart Lab monitor state uses a separate per-user JSON file. |
| `operator-review` | Operator only | Selected-date Main candidate and stored-evidence review | Loopback only; use the address printed by its CLI | `GET` only | Main cohort review, source/freshness/missing labels, local chart handoff |

## Non-Negotiable Rules

- Do not add a read-only mode to `admin-gui` as the shared user page.
- Do not expose `admin-gui` to friends or external users.
- Do not add Telegram commands that open, bind, or expose `admin-gui` as a remote control surface.
- Do not proxy or reuse `admin-gui` `/api/status` as the `web-view` API.
- Do not hide buttons in the UI while leaving the same control APIs reachable.
- `web-view` data routes are GET-only. Preserve the existing `GET /auth/login`, `POST /auth/login`, and `GET /auth/logout` access-gate paths; they only serve the gate or manage its session cookie. Rendering or interacting with the page must not fetch news and write observation rows.
- `web-view` must be implemented with a separate handler/router and a separate read-only DTO contract.
- Shared DB/repository code is allowed. Shared HTTP control handlers are not allowed.
- Broker or execution API work, including all Toss Securities OpenAPI capabilities outside the approved bounded projections, must not be connected to `admin-gui`, unapproved production DB writes, broker secrets, or order routing. Account, asset, order, broad polling, and execution capabilities remain separate lab/hold lanes.
- The existing Toss Top2 routes remain limited to server-derived Top2 prices/flow/history and fixed latest-date market context. The separate local Chart Lab follows [its own contract](data-governance.md#chart-lab-local-test-surface): bounded fixed-host chart reads, strategy/pattern review, and user-started local monitoring. It never writes the operating SQLite DB, runs from Task Scheduler/Telegram, changes candidate order, or reaches account/order APIs. Its experimental fields do not enter public web-view DTOs.
- Stored web-view market, ETF, and flow sections use the bounded Toss `20:00` close snapshot. Existing KRX rows remain historical drilldown data and are not a current market fallback.
- User resolution (2026-10-09, clarified 2026-10-10): the blanket public restriction on chart-derived trading conditions is replaced by the narrow selected-date Main Top2 projection below. A price threshold alone does not confirm a condition; all user-defined indicator/volume confirmations must align. This transparent rule is not a numeric score or an empirically validated error-reduction claim, and it does not authorize generic recommendations, execution, or other strategy behavior.
- External sharing candidates are limited to Tailscale for owner-only remote operation and Cloudflare Tunnel for a future friend-facing read-only `web-view` URL.
- Direct router port forwarding is not a preferred exposure model for this project.
- Browser-assisted source validation that depends on login state should use the connected Chrome extension session first. The Codex in-app browser is acceptable for local UI checks, but it must not be treated as equivalent to the operator's authenticated Chrome session.

## Operator Admin Surface

`admin-gui` may show and control:

- business-day status and explain-date results
- operator pause/no-run date state
- scheduler task state and classification
- run-now for allowed tasks
- scheduler enable/disable controls
- Telegram command worker heartbeat
- health status and failing checks
- DB freshness and operational logs
- recent deliveries and recent operation events
- pending intraday batches
- local-only safe settings and admin audit logs

`admin-gui` may include guarded write operations because it is an operator console.

`admin-gui` should not become the review workbench for raw judgment layers. News intelligence review rows, candidate linkage evaluation internals, sentiment scores, raw `stock_impact`, operator recommendation-support labels, and other decision-support payloads belong in `operator-review` if they need a private UI. The admin console may link to a future `operator-review` surface or show coarse operational readiness, but it should not host the review body.

`admin-gui` should also avoid read-only daily briefing and market-info duplication. Market mood, recent reports, sector/theme rollups, KRX market reference tables, ETF reference rows, stored news evidence badges, and candidate evidence rows are not admin screen body content. They belong in `web-view` when public-safe or `operator-review` when raw/private.

## Operator Review Surface

`operator-review` is a separate local review panel for the selected-date Main cohort. Start it with `python -m stock_monitor operator-review` and open the loopback address printed by the CLI. Use `--port` when another local service owns the default port. The panel and its `/api/operator-review?date=YYYY-MM-DD` endpoint use their own GET-only handler and DTO.

Phase 1 contract:

- Candidate membership and order come from the same selected-date candidate-evidence builder as Main; this panel adds no ranking logic.
- The date picker defaults to the latest stored report date. The operator can select a historical date.
- Candidate evidence shows its source, reference date, same-date/missing freshness, why-notable labels, evidence layers, and gaps. Toss same-day investor flow is labeled provisional.
- News is summarized with collection state and evidence counts. Raw news bodies, headlines, HTML, secrets, scores, and recommendation fields are not exposed.
- The response excludes post-date reaction/progress rows. Missing selected-date values stay missing instead of falling back to another source or date.
- SQLite opens through a read-only URI with query-only mode. The command does not initialize or migrate the database, write rows, contact Telegram, or change scheduler state. The page and the existing stored-data route make no external requests.
- Each candidate may link to the operator-configured local Stock-Newbby page at `{LOCAL_NEWBBY_BASE_URL}/chart-first.html?symbol=<six-digit-code>&asOf=<business-date>`.

The panel remains separate from both control and public surfaces. Its routes are absent from `admin-gui`, public `web-view`, and Cloudflare. Its chart links remain operator-clicked. The public Main has the separate, user-triggered indicator exception below.

### Report and investor rankings

The panel **리포트 × 투자자 수급 교차 확인** shows the selected report date, source timestamp and state for each investor, and up to ten matched candidates in stored order. It distinguishes no candidates, no intersection, date mismatch, missing data, and provider errors. See [the comparison contract](data-governance.md#operator-review-investor-rankings).

The lookup is disabled by default. On a development PC, use `python -m stock_monitor operator-review --live --confirm-token-reissue` with a live-enabled local `.env.toss-openapi` and a Toss client whose token can be reissued without affecting the operating PC. Reusing a client that is active on another host can revoke that host's token. Server startup, opening the page, changing dates, and refreshing the page make no Toss call.

The button sends a same-origin GET to `/api/operator-review/investor-rankings?date=YYYY-MM-DD`. The handler requires a direct local client, the bound `127.0.0.1` host and port, same-origin browser metadata, and the action header. It rejects forwarded requests and direct navigation without that header. Keep the listener off public reverse proxies. This boundary trusts local programs on the development PC.

The first eligible click can issue one token per process and read the fixed ranking endpoint. The token is held only in memory. Expiry and HTTP 401 stop use of that token. A 429 pauses further calls for the provider's `Retry-After` or a 30-second fallback. An explicit click after that delay can retry an issuance rejected with 429. An ambiguous issuance failure requires a new session. One lookup may be in flight per process. The panel makes no automatic retry or background refresh.

## DESK A/B Paper Ledger

Run `python -m stock_monitor paper-ledger-view` and open the loopback URL printed by the command. Use `--port` if another local listener owns the default port. When a forward producer has published an export, pass its local path with `--ledger <path-to-export.json>`. Refresh to read its newest saved version. Without a path, the page shows the unconfigured state and can still select any date from 2026-12-14 through 12-31. Keep the export outside the checkout. The command does not load the runtime `.env` or open a Stock Monitor database. It reuses the Python GET response helper on a dedicated loopback listener. There is no route on the public or admin listeners.

December A/B Paper keeps two independent 10,000,000 KRW accounts separate. A uses `quality20-v1` (KOSPI and KOSDAQ turnover top 10, 20-session risk-adjusted momentum, 10-session exit, 2 slots) and reviews new entries each verified session. B uses `weekly-rev5-v1` (KOSPI turnover top 20, 5-session reversal, 5-session exit, 4 slots) and reviews new entries on the week's first actual session. The existing 231-session backtest rules are unchanged. Backtests and afternoon trials remain outside the `FORWARD_PAPER` projection.

The existing `/paper?date=2026-12-14` URL opens the selected-date view by default. For all stored December activity use `scope=month`. Add `strategy=A` or `strategy=B` and an exact V1 order status such as `status=PARTIAL`. The controls also accept `all` for either filter. These filters apply to the trade table. The selected date still controls the account summary, chart marker, session and daily evidence. A trade's date links to its strategy day, which shows the account and day IDs, calendar and decision-basis references, freeze time, and producer reconciliation time and references. Each trade shows its own ID, signal time, and available KRX opening evidence. The monthly view lists calendar and ledger status for December 14–31 even when the filtered table is empty. A completed review with no orders, a missing day, a missing source, and an unresolved order have separate states. The trade table reports counts only when a valid forward export is available.

### Forward export v1

The DESK local runner publishes complete UTF-8 JSON snapshots from verified local inputs. The viewer opens one snapshot per request and treats a missing or invalid export as unavailable. Each identity is stable across repeated publication. A newer snapshot may replace an unresolved outcome for an existing order when official evidence arrives. The producer owns immutable pre-open persistence, trust in the KRX calendar and receipts, and order/reconciliation idempotency. A timestamp field in an export alone cannot establish when it was persisted.

```powershell
python scripts/lab/run_paper_forward_ab.py freeze --input 'D:\paper\preopen.json' --archive 'D:\paper\krx' --ledger 'D:\paper\forward.json'
python scripts/lab/run_paper_forward_ab.py settle --input 'D:\paper\after-close.json' --archive 'D:\paper\krx' --ledger 'D:\paper\forward.json'
python -m stock_monitor paper-ledger-view --port 8768 --ledger 'D:\paper\forward.json'
```

Use an operator-verified input JSON with `schema_version: 1`, `mode: "FORWARD_PAPER"`, `date`, and `calendar` (`from`, `through`, `reference`, `sessions` with ordered ISO `date`, `open_at`, `close_at`, and `closed_dates` containing ISO closure dates). Cover every date in that calendar range and include the 21 preceding trading sessions. The `markets` map uses `KOSPI` and `KOSDAQ` entries with `basis: "raw_krx"`, `session: "krx_regular"`, `coverage: "market_wide"`, `final: true`, `reference`, and `archive_sha256`. The hash is for the saved `stock-<market>-daily_<date>.json.gz`, with the prior session used to freeze and the current session used to settle. The earlier 20 files are read from the same archive. Explicit `eligibility` rows (`status: "CLEAR"` or `"BLOCKED"`, `reference`) carry the corporate-action and trading-status review by stock code. A documented `halts` row (`market`, `date`, `reference`) can confirm no fill while retaining an unpriced holding. The commands use the machine clock and saved evidence, with no provider credentials or scheduled tasks. The frozen strict opening-price model does not size a partial fill from KRX price alone. Start from [the path-only settings template](../scripts/lab/paper_forward_settings.example.json), fill in the full verified calendar and source approvals locally, and keep state, archive and KRX configuration paths outside the repository. The template contains no account data, credential or personal path.

| Record | Required fields and meaning |
| --- | --- |
| Root | `schema_version: 1`, `mode: "FORWARD_PAPER"`, `capital_model: "independent"`, `accounts` with A and B objects (`id`, `initial_cash_krw`), `calendar_through`, `sessions`, `days`. Account IDs must be distinct. `calendar_through` is the last date of complete verified calendar coverage starting 2026-12-14, or `null` before a calendar is available. |
| Session | One row per verified open date within that coverage. Store `date`, `open_at`, `close_at`, `calendar_ref`, `first_session_of_week`. Omit official closure dates from `sessions`. A source failure on an open date does not remove its session or move the weekly first-session flag. |
| Strategy day | Unique `id` and `(date, strategy)`, `version`, `entry_review`, `entry_reason`, `holdings_review`, `holdings_reason`, `frozen_at`, `basis`, `reconciliation`, `balance`, `trades`. Reviews use `REVIEWED` or `INPUT_MISSING`. B also requires `NOT_SCHEDULED` for entry on other sessions. `frozen_at` must precede the known open on the same day for reviewed actions. |
| Basis | `date`, `source: "KRX"`, `refs` (official source identifiers, such as market receipts with hashes), `bar_count`. A reviewed entry requires at least 21 valid continuous bars and the prior KRX session, starting with the December 11 baseline. The producer verifies the bars and their provenance. `null` is allowed when no review completed. |
| Reconciliation | `status` (`PENDING`, `SOURCE_MISSING`, `RECONCILED`), `at`, `source_refs`, `reason`. `RECONCILED` requires official source refs, an after-close timestamp and a `balance`. `PENDING` and `SOURCE_MISSING` require a `null` balance. Missing official evidence for an already-frozen order remains pending until resolution. |
| Balance | `cash_krw` and `positions`. Each position stores `stock_code`, `stock_name`, `quantity`, `cost_basis_krw` (total remaining acquisition cost including booked costs), `close_price_krw`, `close_observed_at`, `close_source_ref`. `positions: []` means no open position. With a missing official mark, set all three close fields to `null`. Holds continue to occupy a slot. |
| Trade | Stable unique `id`, `stock_code`, `stock_name`, `side` (`ENTRY`/`EXIT`), `signal_at`, `reason`, `intended_quantity`, `intended_amount_krw`, `observed_price_krw`, `observed_at`, `observed_source_ref`, `fill_price_krw`, `fill_quantity`, `status`, `cost_krw`, `slippage_krw`, `realized_pnl_krw`. Official KRX open observation and model fill are distinct fields. `observed_at` is the time the official observation was acquired and can be later than the session. |

Use ISO `YYYY-MM-DD` dates, offset-aware ISO timestamps, integer KRW and integer share quantities, and `null` for unavailable or inapplicable fields. Order states are `FILLED`, `PARTIAL`, `UNFILLED`, `CANCELED`, `PENDING`, `SIGNAL_ONLY`. Publish one current row per order, with booked fill totals for that order. Positive fills require an official opening reference, price, quantity and cost. A final `UNFILLED` requires completed reconciliation, an official opening reference and acquisition time, with null price allowed for a documented halt. Non-fill rows have null fill, cost, slippage and realized-P&L fields. EXIT fills include net realized P&L after booked costs. `slippage_krw` is optional evidence and is not charged separately by the viewer. A late official observation can resolve a timely frozen decision.

The comparison chart runs from December 14 through the last elapsed verified session. A gap represents absent judgment, unreconciled evidence or missing marks and breaks the line. Cash plus marked positions gives equity, and marked positions minus remaining acquisition cost gives unrealized P&L. Counts and realized P&L sum the recorded fills through the selected date and can be incomplete. Return compares the displayed equity with starting cash. MDD uses starting cash as the first high-water mark and needs complete calendar and valuation coverage. On verified closure dates the cards use the prior scheduled session's saved balance, labeled with its own date. A missing trading-day balance has no fallback.

### Saved ledger arithmetic

The independent check uses the initial cash and empty opening positions for the first verified session. Later daily checks use the immediately preceding verified session's saved closing balance. Each check requires the current day's completed scheduled reviews and saved reconciled balance. Only booked `FILLED` and `PARTIAL` quantities, model prices, and booked costs enter the arithmetic. Cash rolls forward as opening cash plus gross exits minus gross entries and booked costs. Holdings roll forward per symbol as opening quantity plus entries minus exits. With no exit in a symbol, remaining cost basis equals opening basis plus gross entries and their booked costs. When there are exits, net sale proceeds less acquisition cost released by the balance movement gives that symbol's implied net realized P&L. The remaining acquisition cost comes from the saved positions. V1 records no allocation of cost basis to individual exit lots or separate non-trade adjustments, so results measure consistency of the amounts recorded in V1.

When all ending positions have closes, the equity check compares closing cash plus marked positions with opening cash plus opening acquisition cost, net realized P&L, and ending unrealized P&L. Both sides use the same saved marks. A missing mark blocks the equity check while leaving cash, quantities, and cost-basis and realized-P&L checks available. The viewer displays any differences separately from the producer's after-close reconciliation status. It consumes the saved values and references without fetching new prices or replaying decisions.

The monthly check covers elapsed sessions up to December 31, independent of the selected date and trade filters. It requires verified calendar coverage through the cutoff and consecutive usable daily records from inception. It compares starting cash and all recorded settlement activity to the last scheduled session's closing balance and shows daily differences even when the endpoint totals agree. If an earlier mark is absent, the month-end equity check can still use complete marks on its own balance date. Earlier marks remain necessary for complete MDD coverage. Missing reviews, balances, or calendar evidence are displayed as unavailable instead of producing zero totals.

### December 14 observation prerequisites

The December 11 evening receipts showed HTTP 200 with zero rows. On December 13 DESK archived the official December 11 KOSPI and KOSDAQ responses with 934 and 1,836 rows respectively. Both 21-session windows passed the source check. The next morning still requires live, dated eligibility evidence and a durable freeze before the verified opening time. Keep synthetic V1 fixtures isolated from the default listener.

The DESK December schedule uses 08:45 and 15:45 KST on the twelve configured sessions from December 14 through 30. Verify both the persisted next execution times and every occurrence converted to KST. Keep the separate APR collector paused. The runner uses this checkout's source and a dedicated state directory outside the repository. The eligibility step records dated KIND evidence before the open. An unresolved check remains missing, and a blocked candidate cannot enter the eligible pool.

### DESK next-session cycle

The existing APR job calls the same KOSPI daily POST route and retains a single selected row. Its saved output cannot substitute for the A/B market roster. The A/B cycle blocks a new KOSPI capture while that job is active or its ownership is unverified. A complete already saved KOSPI archive can be reused without a call. Review endpoint approval for the existing key and record each approved market reference in `market_approvals`. Keep daily eligibility and halt evidence under `evidence/<session-date>.json` in the cycle state directory. Leave an unknown proof absent. The state and archive use a separate DESK path from the APR job and runtime database.

```powershell
$settings = 'C:\paper-private\settings.json'
$python = 'C:\path\to\python.exe'
& scripts/lab/run_paper_forward_desk.ps1 status -SettingsPath $settings -PythonPath $python
& scripts/lab/run_paper_forward_desk.ps1 morning -SettingsPath $settings -PythonPath $python -Collect
& scripts/lab/run_paper_forward_desk.ps1 after-close -SettingsPath $settings -PythonPath $python
& scripts/lab/run_paper_forward_desk.ps1 final-settle -SettingsPath $settings -PythonPath $python -Collect
```

`status` makes no requests and leaves files unchanged. The wrapper requires explicit settings and Python paths. `-Collect` opts into morning capture or final settlement; `after-close` cannot collect. Early morning dispatch waits until 08:45 KST. Early after-close dispatch waits until 15:45 KST and the verified session close. Final settlement waits until 08:45 KST. The engine enforces the verified opening cutoff. The cycle reuses the 20 archived sessions, requests the previous verified date at most once per approved market and run day, and settles saved decisions before freezing the current day. Final January settlement requires extending the verified calendar through that session. The existing automations still use the separately configured execution worktree; this integration does not retarget or duplicate them.

For the December 11 source files only, run the following from the approved DESK execution checkout with the configured Python and settings paths. This explicit action retrieves each missing market at most once per actual KST day, reuses stored data and never runs a strategy, settlement or decision replay. December 14 is reserved for the normal morning invocation. If a source is still absent after a failed attempt, retain the receipt and use a subsequent authorized day to recover the missing archive. Verify its market, date, receipt times, roster and digest before reuse. A missed decision stays missing.

```powershell
& $python -X utf8 -B scripts/lab/run_paper_1214.py recover-basis --settings $settings --collect
```

The independent DESK Windows tasks run `scripts/lab/paper_watchdog.py` at 09:05 and 16:00 KST under the signed-in operator. They pass `--settings`, `--telegram-env` and `--send`. Keep `STOCK_MONITOR_TELEGRAM_BOT_TOKEN` and `STOCK_MONITOR_TELEGRAM_CHAT_ID` in the operator's private `telegram.env` beside the settings. Only an alert can trigger delivery. Check the dated records under `paper-watchdog/` for missing credentials or ambiguous sends. Waiting for official closing prices is expected. A partial or missing review retains the affected arm's status on repeat.

The December 11 evening receipts are kept separately from the December 14 morning attempt keyed by actual run day, market, and basis date. KRX public service documentation confirms historical daily coverage for both endpoints. The retained receipts and public documentation do not establish a publication cutoff or a reason for the December 11 empty response. The cycle leaves missing prices pending at the end of the session and accepts an official delayed archive for an already frozen decision. A missing session produces a gap in the ledger, with no retroactive freeze.

## Main Top2 Technical Indicator Block

The Main priority card provides an explicit chart/indicator check button, a 50/100/200-trading-day range selector (200 by default), and a supplementary-series selector (RSI 14 initially). Loading the page or changing the selected date does not fetch candles.

The public GET route /api/priority-indicators?date=YYYY-MM-DD derives at most the selected-date Main Top2 on the server; callers cannot choose symbols. In the Main browser, only the button triggers this GET; direct GET clients may also request the route. The chart displays candles, SMA 20/60/120/200, volume, and one selected supplementary series.

Each result labels the requested date, actual bar date, Toss source/fetch time, and candle-finality/pagination state. Missing and provider-error states remain visible. This read-only projection does not change candidate order, write Stock Monitor data, or invoke the scheduler, Telegram, or a Stock-Newbby server.

The exact source/classification fallback, pagination, calculation set, schemaVersion 1 allowlist, condition formulas and states, provenance, and safety contract live in [Data governance](data-governance.md#main-top2-technical-indicator-projection). Local credential and provider setup notes live in [Toss OpenAPI Lab](toss-openapi-lab.md#promoted-main-top2-technical-indicators-2026-10-08).

## Shared User Surface

`web-view` should show refined information only:

- recent business-date archive
- daily report overview
- top-level task split: `메인` for today's priority, `관찰` for candidate evidence, and `종목` for selected-stock detail; market and category/ETF references are nested panels, not top-level tabs
- intraday overlap checks stay in the `메인` priority flow while the `관찰` tab remains the full candidate-evidence surface; do not duplicate the top-2 priority cards as a separate watch-tab preface
- stock-level daily summary rows
- stock-level report detail
- sector rollup with dated snapshot policy
- theme rollup with dated snapshot policy
- market mood
- intraday batch history
- selected-date historical KRX reference cards and stored Toss market/ETF/flow panels
- later source-backed flow reference views
- stored-sample investor-flow trend views
- stored ETF trend views
- stored news-observation summary labels, archive counts, candidate badges, and stock-detail news context when they are public-safe and score-free
- bounded read-only Toss Top2 current-price/same-day provisional investor-volume reference and selected-date daily candles; the market-context GET also returns Top20/overlap, but the current panel renders indices and aggregate flow only

`web-view` should not show raw operational internals unless they are intentionally converted into simple public freshness labels.

The Next.js web-view under `web/` now serves on `127.0.0.1:8780` in place of the Python-rendered public surface. It renders the same `메인`, `관찰`, and `종목` panels and switches their visibility in place while updating browser history. Its shared daily page builds the daily, candidate, stock-summary, and selected-stock DTOs inside one read-only SQLite transaction and passes them to all three panels, so a Python commit cannot split those panels across database snapshots. Tab changes do not make another page request or repeat those reads. It keeps one validated selected stock and the Stock-panel `include_single`/`limit` state across tabs, drops the route-specific `q` parameter, and preserves stock codes when navigating from stock detail. The shared header also provides a modal month calendar backed by the public archive DTO and stored-stock autocomplete backed by the GET-only stock-search route. The Chart Lab tab is only rendered for loopback hosts; external hosts cannot load its page or monitor controls. The selected-date overview keeps saved market and flow context collapsed with source, date, missing-data, and freshness labels; Next Main leaves that historical context and the industry/ETF panel off its first-read surface.

The shared page must preserve the user journey across those tabs. A selected observation candidate may carry its public-safe observation state, report reason, direct/supporting news summary, intraday-reference label, Toss current-price label, and Toss 20:00 baseline into stock detail. The selected Stock panel keeps the full saved target journey/progress, volume and investor-flow history, related category/ETF context, and saved-news digest available inline in a collapsed disclosure; a separate full-detail route remains available. Both paths validate the six-digit stock code against stored rows and retain source/reference dates and missing notices. Detail may link onward to stored `시장` and `순환매` context. These links remain navigation over existing read-only data; they do not create a live fetch, DB write, Telegram action, scheduler action, order route, or public trading instruction.

Python `GET /v2` is a separate preview screen with a date rail, stored flow summary, observation candidates, evidence layers, and selected-stock detail. Next now renders this screen at `/v2` from its read-only archive, daily, candidate, ETF, and stock-detail services; the selected date and stock are carried in the URL. The Next `/` entry remains the latest Main view, matching Python `/`. V2 remains a public review surface, not an `admin-gui` or `operator-review` route, and its initial render performs no live provider request.

Allowed examples:

- `최근 갱신: 26.05.07 16:30 KST`
- `데이터 기준일: 26.05.07`
- `업종/테마는 최신 저장 분류 기준`

Disallowed examples:

- DB file path
- raw scheduler task names
- scheduler access errors
- Telegram worker heartbeat internals
- Telegram token/chat id
- `.env` values
- shutdown status/control
- operator no-run date controls
- pause/resume controls
- Telegram-triggered admin page open links

## Web-View Data Semantics

## Current Main And Watch Hierarchy

- Main first shows the selected-date stored priority Top2, concise observation reasons, current reference labels, and expandable evidence; below it, saved-news matching, the reading memo, and the source/freshness ledger align in that order.
- The Next Main stays Top2- and summary-focused; full candidate and daily-stock lists live on the Watch and Stock tabs. Saved-news matching spans the first evidence row; the reading memo and source/freshness ledger share the next row at about 60:40, then stack in that order on narrow screens.
- Toss current quote/flow and the adjusted-candle chart/indicator projection are labeled reference views initiated through their Main controls; they do not change stored candidate membership or order.
- Historical market, saved flow, ETF, and rotation views stay outside Next Main. The selected-date overview and dedicated reference routes retain those stored projections; the global `저장 시장` link opens the latest saved market snapshot.
- Main keeps one selected-date intraday-history link. ETF and rotation references do not move into Watch or Stock, which own candidate evidence and stock detail.
- The Next selected-date overview keeps full saved flow history and market context in collapsed disclosures, while Main remains centered on Top2 and its two-row evidence layout.
- Watch remains a compact candidate selector; it does not repeat the stock-detail evidence grids or issue live source requests.
- Stock detail owns the complete report, target-history/progress, saved-news, historical KRX, and stock-flow context.

## Canonical Evidence Composition Purpose

The three top-level tabs and their nested reference panels are one evidence journey, not independent dashboards:

1. Stored Naver reports create the dated candidate pool and preserve its existing order.
2. Saved news observations explain whether same-day evidence strengthens, cautions, conflicts with, or does not directly connect to each candidate.
3. Toss current price and same-day provisional investor volume provide current reference for the fixed Top2. Naver intraday turnover overlap is a separate current comparison and must not silently reorder the candidates. The visible current Main shows a compact overlap ledger below Top2 during the regular session, including report matches outside Top2 and when Top2 is empty. It uses the existing market-by-market top 100 comparison with a shared five-minute read window and no Top2 quote calls. It labels lookup time and missing source trade time separately. The manual reference remains available.
4. Toss 20:00 owns current stored market/ETF/flow references. KRX market and stock-level `[12009]` rows are historical references. A stale or missing reference is a freshness state, not negative evidence.
5. `메인` answers what to inspect first, `관찰` compares and selects from the pool, and `종목` owns detailed evidence. Market and category/ETF context remain nested panels.

The web-view is stored-data first: core reports, summaries, news observations, and market/ETF/flow context use stored rows. Its bounded live-reference GETs are listed below. News collection belongs to the existing scheduler/CLI collection path; the page must not create observations as a hidden side effect. This section is the canonical product-purpose rule for evidence composition; other documents should link here instead of redefining tab roles.

The user page is an archive/review surface, not a delivery mirror.

Detailed data-quality rules are maintained in [data-governance.md](data-governance.md).
Source ownership and Korean display naming are fixed in [data-governance.md](data-governance.md).

| Item | Contract |
| --- | --- |
| Date basis | Korean market `business_date`, not raw `collected_at`. |
| Timezone | Display and filtering use KST. |
| Archive scope | Stored daily summaries and derived report data. |
| Telegram filter mismatch | Telegram can filter output for notification usefulness; `web-view` may show fuller archive data if clearly labeled. |
| Mention count | Number of newly collected reports for the stock on that business date. |
| Broker repeats | Same broker multiple reports may display as `broker_name(count)`, but report-level detail must remain available. |
| Target price range | Minimum and maximum parsed numeric target prices for the business date. |
| Missing target/opinion | Missing values are excluded from aggregate range/vote, then shown as `목표가 -` or `의견 없음` in detail/search surfaces. |
| Dominant opinion | Valid opinions are voted; `N/A` is used only when no valid opinion exists. |
| Source ownership | Naver owns research reports; Toss owns new/current stored market references; KRX rows are historical analysis/recovery data. |
| Category naming | User-facing Korean labels are `업종`, `테마`, and generic `카테고리`; avoid leaking `sector/theme` or calling current category data KRX-owned. |
| Sector/theme limitation | If a dated category snapshot exists on or before the selected date, use the nearest snapshot per category key; otherwise label it as the latest stored category classification. Never mix future snapshots into older dates. Disabled categories stay hidden. |
| Category dedupe | Visible sector/theme dedupe is presentation-level and must not be treated as canonical taxonomy history. |
| Main industry brief | Up to three selected-date stored report sectors, ordered by report count and distinct stocks, with dated or latest stored mapping evidence. Unknown sectors stay unranked. This is not market turnover and has no extra upstream request. |
| Missing category mapping | Internal placeholders such as `N/A` may remain in raw DTO fields, but user-facing labels must render as `업종 미확인` or `테마 미확인`. |
| Selected-date KRX | Missing selected-date KRX data must remain missing; do not silently fall back to the latest snapshot. |

The first `web-view` should prefer clarity over trading interpretation. It can say what was observed, identify what is still missing, and recommend what to check first, but should avoid unsupported scoring.

### Chart Lab (local-only test surface)

The daily `차트` tab is the user's separate Chart Lab feature-test surface, bound to loopback Next on `127.0.0.1:8780` in operations and preview port `3010` on the development PC. It is not part of the friend-facing `web-view` contract and must not be externally shared. The page and local monitor controls reject non-loopback Host and `x-forwarded-host` values. It covers daily/weekly/four-hour/monthly chart history, aligned indicators and overlays, A/B/C/F and R/H condition review, historical pattern/event snapshots, a user-started daily pattern monitor, and a separate report-focus alert monitor. These outputs are experimental and do not represent validated performance, orders, or broker actions.

The local tab calls `GET /api/chart-lab/analysis`; it reuses the bounded `/api/chart-explorer` candle service and cache, returns up to 800 calculation bars for historical rules, and keeps the chart display bounded to the recent 380 bars. For a KRX four-hour analysis it requests session continuity on the local route only; the public `/api/chart-explorer` response remains unchanged. If the selected-date stored market mapping is absent, the local route can use the current Toss stock-master classification and reports that source as `market_mapping_source`; it does not persist it. It preserves candle source, requested date, actual basis bar, adjustment, currency, fetched time, and unknown finality. Historical judgments use only bars up to the selected bar; missing bars, unsupported periods, and unknown confirmation stay explicit. Browser zoom, pan, crosshair, and pattern-history selection operate on already fetched data unless the user asks for a new chart read.

Daily R/H low-structure review is supported. Stock 4-hour R/H requires verified `missingBarsBefore` values derived from complete Yahoo hourly buckets and KRX calendar sessions. The local analysis reports `session_continuity_status`; a missing or rate-limited calendar leaves R/H unsupported. The upstream Toss 1-minute H4 candle cache/provider is not ported, so the four-hour candle source still differs from Stock-Newbby. Unknown bar finality continues to block confirmed R/H outcomes.

The daily pattern monitor is stopped by default. When started explicitly, it watches at most 20 symbols and 3 focus symbols and stores snapshots in a separate per-user JSON file.

The report-focus alert monitor is a separate same-origin loopback control path. It revalidates the selected-date `리포트 집중` candidate server-side, allows at most three symbols, and requests one bounded Toss 1-minute candle page per due symbol during the actual Toss KRX regular session. First poll is a baseline; later new state transitions from experimental `m1-v1` rules create per-user event files. The latest bar must be no more than three minutes old, and finality remains unknown. Next writes only local watch/event files. Python `chart-alerts-dispatch` validates the event and stored report evidence, writes the event-keyed schema-12 outbox, and sends only when the operator passes `--send`; `--watch` also requires `--send`. Ambiguous sends do not retry automatically. No Task Scheduler task is registered, and no operating database or Telegram send was exercised by the development change.

The Codex `.agents/skills/chart-assistant` remains a conversation workflow, not an in-app LLM. It can read chart, strategy, pattern/event, and monitor status data; monitor start/pause requires an explicit request. The helper does not read or write the operating SQLite DB. Company business, financial, or merger narrative must be grounded in separate cited primary sources rather than inferred from chart bars.

Source feature reference: [Stock-Newbby](https://github.com/gmparkingplace/Stock-Newbby). Upstream-derived code retains Apache-2.0 attribution and license notice. The Main Top2 indicator and condition contracts above remain unchanged; Chart Lab DTOs and UI do not feed public Main or candidate ordering.

Broker-origin data is currently allowed through bounded read-only GETs for Top2 current-price/same-day provisional investor-volume context, latest-date Top20 market context, and the user-triggered Top2 chart/indicator projection. Python and Next show stored candidates on first load; Top2 quotes and their bounded Naver fallback run only after the user presses the current-reference control. Market context and chart/indicator history require their respective user actions. The market-context response includes Top20/overlap, but the current panel renders indices and provisional aggregate flow only. Each projection must show source and checked time; none writes data, changes Top2 membership/order, or implies a generic trading recommendation. The separately approved Main threshold projection is specified in [Data governance](data-governance.md#main-top2-technical-indicator-projection); this guide owns its controls and presentation.

For this enabled reference lane, `read-only` means no DB write, Telegram/scheduler automation, admin control path, broker-secret exposure, or order routing. It supplies context for the fixed Top2 and does not change candidate membership or order. The narrow 2026-10-09 Main Top2 threshold projection specified in [Data governance](data-governance.md#main-top2-technical-indicator-projection) is the sole public chart-derived condition exception; any broader trading-decision support remains a separate operator-only lane.

If a later phase adds trading-decision support beyond the exact user-defined Main Top2 threshold projection, keep that broader capability out of the public `web-view` contract. It should be an operator-only decision-support or execution-lab surface with its own permission, audit, source freshness, failure, and order-safety contract.

Operator-only news intelligence may produce sentiment scores, event impact labels, and recommendation-draft summaries for the operator lane. The v1 contract is [news-intelligence.md](news-intelligence.md): the default preview writes no DB rows, and only explicit `--save-observation` operator paths may write to operator-only observation tables. The batch `news-intelligence-briefing-collect` path also requires `--confirm-save` before writing. Those command surfaces still connect to no scheduler, Telegram, broker, admin-gui, or public route by default.

The production exception is narrow and explicit: the approved hourly Telegram implementation must retain the existing 30-minute collection/dedupe trigger and deliver only at `08:30`, then `09:30` through `15:30` KST after existing business-day and delivery-window guards pass. `08:30` is report-first; later deliveries may add independent saved news, Top20 overlap, and the server-derived Top2 Toss current-price/same-day provisional investor-volume context when available. The report remains the candidate seed and order. Missing Toss data is neutral, never a reason to suppress a report briefing, lower a candidate, create a candidate, or make a score or trading instruction. Current-price reads remain read-only and are not persisted. This is not a broad news crawler, a generic news scheduler, a raw-payload Telegram feed, or a trading-alert path.

`news-flow-preview` is also operator-only, but it is source-flow oriented rather than stock/candidate oriented. It accepts only operator-provided source URLs through a fixture contract, emits text/JSON preview plus a Telegram draft, may run an explicitly approved `news-flow-source-probe` for supported Naver source URLs, and may feed a preview-only `market-briefing` source-flow section. It must remain disconnected from DB writes, Telegram real sends, scheduler tasks, `admin-gui`, and public `web-view` until a separate contract explicitly changes that boundary.

Once observations are saved by the existing scheduler/CLI path, `market-briefing` and `web-view` may show a thin public-safe projection instead of keeping the work invisible. That projection may show labels such as `뉴스로 후보 강화`, `주의 뉴스 확인`, `시장 맥락 참고`, `KRX 기준일 확인 필요`, direct/caution/market-context counts, KRX reference status, and one to three article titles. It must not expose internal sentiment scores, numeric impact, operator recommendation-support labels, trading calls, broker/execution language, raw warnings, scheduler/Telegram/admin behavior, or broker/order data.

## Web-View API Contract

Core page DTOs read stored data. The bounded live-reference GETs below may make upstream read-only requests; they do not persist the response. The current page/API contract is:

| Endpoint | Purpose | Notes |
| --- | --- | --- |
| `GET /health` | Process health only | No secrets, no scheduler data. |
| `GET /api/archive?limit=20` | Recent business-date archive | Dates, report count, stock count, delivery summary if safe, and stored news-observation count. |
| `GET /api/stocks/search?date={date}&q={query}&limit=8` | Selected-date stock search | Stored daily summaries, eligible Toss stock-universe cache, and KRX metadata bounded to the requested date. Market values carry source and reference date; no live autocomplete or Toss lookup per query. |
| `GET /api/candidate-evidence?date={date}&limit={limit}` | Stored report/news evidence for the server-derived candidate pool | No live fetch, public score, candidate creation, or user-selected ordering. Next reads it from SQLite through one read-only transaction; Main, Watch, and the direct daily composer use this same selection contract. |
| `GET /api/observation-summary?date={date}` | Stored observation summary | Read-only projection of saved reports/category rows and server-derived priority codes. |
| `GET /api/observation/backtest?date={date}&limit={limit}&mention_threshold={threshold}` | Historical post-report reaction review | Stored review data only; no current quote fetch or trading instruction. |
| `GET /api/daily/{date}` | Daily overview | Next composes the date-bound DTO in one read-only SQLite snapshot: report summary, public contract metadata, market mood, category rollups, Toss stored context, and selected-date historical references with explicit source/reference dates. News fields use stored observations only. |
| `GET /api/daily/{date}/stocks/{stock_code}` | Stock detail | Report details, saved data-reference dates, target-price trail/progress/journey, stored category/ETF context, saved volume and flow, and stored news freshness/detail. No live fetch, score, or recommendation. |
| `GET /api/daily/{date}?intraday_market_top=1&market_top_limit=100&market_top_page_size=20` | Naver market-top overlap plus Main Top2 Naver quote reference | User-triggered, bounded to the current business date; no storage or candidate reorder. Next first checks the stored same-date eligibility status and calls the fixed Naver provider only when it is true; missing, mismatched, or false status returns the stored daily response without a live read. Partial or extra query fields are rejected. |
| `GET /api/intraday?date={date}` | Intraday history | Batch time, new report count, safe alert outcome summary. |
| `GET /api/flow-trend?date={date}` | Investor-flow trend | Stored Toss close market-flow snapshots; no live fetch, public numeric scoring, or trading recommendation. |
| `GET /api/etf-trend?date={date}` | ETF trend | Stored Toss ETF snapshots only; no live fetch, no public numeric scoring, no trading recommendation. |
| `GET /api/priority-current-quotes?date={date}` | Naver current-price fallback for Top2 | Used only when the Toss Top2 quote read is unavailable or incomplete; at most two server-derived codes, fixed Naver host, redirects rejected, 8-second timeout and 256 KiB response cap, no storage or reordering. |
| `GET /api/toss-priority-quotes?date={date}` | Toss Top2 current-price and same-day provisional investor-volume reference | Latest business date and server-derived Top2 only. Python and Next call it only after the user presses the reference button; Next serves it directly from its server-only provider. No arbitrary symbols, persistence, ordering change, account/order data, or trading recommendation. |
| `GET /api/toss-top2-intraday-prices?date={date}` | Automatic Main Top2 price reference | Next only. Latest stored report date must equal the active Seoul trading date. A visible current Main with a missing stored price polls every five minutes during the KRX regular window. The server batches up to two prices and shares one attempt per process per five minutes, including failures. |
| `GET /api/priority-indicators?date={date}` | Main Top2 chart, technical references, and separate derived price-condition projection | Fetched only after the user presses `차트 · 지표 확인`; returns up to 800 adjusted daily bars plus aligned factual series, while the page displays a selectable 50/100/200-trading-day window (default 200) and initially selects RSI 14 as the supplementary indicator. The separate condition uses the approved exact labels/rules below and is outside schema-v1. No storage or ranking change. |
| `GET /api/chart-explorer?date={date}&symbol={symbol}&timeframe={1d|1w|4h|1mo}` | Public six-digit Korean stock chart bars | Selected-date stored stock lookup; fixed Toss/Yahoo routing and provider limits; 30-second cache/deduplication; at most 380 aligned chart bars. Never accepts arbitrary Yahoo tickers. Full chart contract is in [Data governance](data-governance.md#chart-lab-local-test-surface). |
| `GET /api/chart-lab/analysis?date={date}&symbol={symbol}&timeframe={...}&asOf={bar}` | Local Chart Lab strategy, pattern, and indicator review | Loopback only; accepts bounded Yahoo tickers for this local test surface, reuses the provider cache, preserves source/finality, and calculates only through the requested basis bar. Returns at most 800 calculation bars; no SQLite write. |
| `GET/POST /api/chart-lab/monitor` | Local Chart Lab monitor | Loopback/same-origin only; bounded watch/focus set, explicit start/pause, and isolated JSON state. Never writes operating SQLite, scheduler, or Telegram. |
| `GET/POST /api/chart-lab/report-alerts?date={date}` | Local report-focus chart watch and alert events | Loopback/same-origin only; server revalidates exact-date `리포트 집중` evidence, maximum three watches, Toss 1-minute bars and an immutable local spool. Next does not write SQLite or send Telegram. |
| `GET /api/toss-priority-daily-candles?date={date}&days={30,90,180}` | Bounded raw daily-candle projection | Next uses a server-derived Top2 in one read-only transaction and the fixed Toss candle endpoint; only 30, 90, or 180 bars are accepted. No storage or ranking change. |
| `GET /api/toss-market-context?date={date}` | Toss latest-date market-context payload | Fetched only after the user presses `지수 · 수급 확인`; response includes fixed Top20/overlap and bounded KOSPI/KOSDAQ context. Current renderer shows indices and provisional aggregate flow only, not Top20/ETF rows. No storage or ranking change. |
| `GET /api/category?date={date}&type=sector|theme&display_name=...` | Category detail | Same-date category stock list; key-based `name` and `public_category_id` overrides follow the stored mapping contract; Toss reference is exact-date and source labeled. |
| `GET /api/category-trend?type=sector|theme&display_name=...` | Category trend | Recent category report/stock counts, descriptive only; category-key `name` and `public_category_id` overrides follow the legacy contract; dated snapshot per date when available, latest stored category classification otherwise. |
| `GET /api/rotation-overlay?date={date}&limit=5` | Collapsed category/ETF reference panel | Dated report/category overlay and active stored ETF mapping using exact-date Toss rows only; descriptive only, no candidate reorder or persistence. |
| `GET /api/market` | Latest stored Toss market snapshot | Reads Toss 20:00 indices, KOSPI/KOSDAQ turnover Top5, ETF Top5, and capture state; KRX is not a current fallback. |

### Next.js Local Preview Coverage

- `web/` renders the stored archive, selected-date daily and Main Top2 views, the separate Chart Explorer, candidate evidence, market/flow/ETF, category/rotation, observation/review, intraday history, stock search, and stock detail without an access-code. All 20 public GET endpoints run in Next: fourteen stored/default projections read through direct read-only Node SQLite services, five bounded Naver/Toss references retain their existing server-derived symbols, and Chart Explorer has its own bounded fixed Toss/Yahoo route. `/api/priority-indicators` remains the direct Toss adjusted-history reader with the existing Main Top2 projection and Python DTO parity; `/api/chart-explorer` never uses KRX as a current-market fallback and never merges Toss/Yahoo histories. The optional daily Naver market-top query is also direct and retains its stored same-date eligibility gate. Both Main and the date overview use the direct daily composer, which assembles the DTO in one read-only transaction and preserves Python's `null`-field omission contract. Backtest uses one read-only transaction and preserves Python's nullable notices and any non-empty stored stock-code string. Candidate ordering in Main and Watch comes from the direct candidate reader. Category routes preserve Python's category-key `name` lookup, display-name snapshot lookup, `public_category_id` override, and type-mismatch rejection. The Main page reads the stored daily eligibility status on the server and disables the overlap action when the selected date cannot use it. Python remains the sole SQLite writer; candidate order is never recomputed in TypeScript.
- The Next `/` entry opens Main for the latest stored business date, matching the Python web-view landing screen. Next `/v2` keeps the separate stored-data preview: up to 18 archive dates, up to 8 server-ordered candidates, flow points, report/news/Toss/ETF evidence, and the selected candidate's saved stock detail. Date and candidate selections use Next Link navigation and update the query in place; date changes clear the selected stock, while candidate selection preserves the date and selects one stock. The date archive remains available at `/archive` and from the shared header.
- The Watch and Stock pages use the legacy compact card frame. Stock summaries include single-report rows by default only when the selected date has no multi-report rows; otherwise the default hides single-report rows. The `1건 포함` checkbox applies immediately. The table shows six rows initially and reveals six more per action. Legacy `hold` opinion text remains `중립`; Watch candidate cards link across the whole card to the same-date Stock view and only show missing-information text when a gap exists. Stock rows select the same-date stock-detail panel while preserving the single-report filter and visible-row limit. The selected code is validated against the stored candidate/stock list before the fixed stock-detail GET runs. On desktop, Watch candidates and the Stock table stay within their existing internal scroll areas (620px and 430px maximum heights).
- Main Top2 cards may show each selected candidate's date-bound stored `market_reference`, labelled `Toss 선택일 저장` with its business date and capture time so it is distinct from the separate user-triggered current-price lookup. Main shows the stored news summary and its matching featured item; per-stock detail remains available in the Stock view. It retains source, date, freshness, counts, missing states, and six-digit-only stock links; no candidate order is recomputed in TypeScript.
- Selecting a Main Top2 stock opens the same-date Stock route with only its six-digit code in the query. The Stock page validates that code against its server-rendered stored rows before reading the saved detail DTO through the direct read-only SQLite service. The selected stock's saved basis, evidence ledger, and reports appear inline with the list; the public stock-detail API is also served by that reader. Main shows the stored news observation that matches its summary inline; the remaining per-stock observations stay collapsed. Main does not load the stored market-flow trend or the ETF/rotation overlay.
- The `선택일 저장 시장 자료` section uses the existing selected-date daily DTO for saved indices, turnover leaders, recent saved flow, and market investor flow; it preserves capture status and missing domains and does not trigger live reads. It remains collapsed on the selected-date overview page and is not rendered on Main.
- Archive date rows open that date's Main page as the first-read view, matching the Python web-view default tab. `/daily/{date}` remains a separate selected-date overview route.
- The selected-date overview table also shows each stock's stored Toss reference with its source time/date and owns the collapsed market-context section. Missing or partial market data remains explicit.
- Stock detail's `당일 시장 · 수급 보기` link navigates to the Main `지수 · 수급 확인` control for the same date. Navigation itself makes no market request; the existing explicit button remains the only trigger for that read.
- The default daily GET accepts only a real `YYYY-MM-DD` date and reads the stored DTO directly. Its one optional live Naver query accepts only `intraday_market_top=1&market_top_limit=100&market_top_page_size=20`; partial or arbitrary query sets are rejected. Before fetching, Next requires the stored daily and same-day eligibility dates to match and `can_overlap_intraday_market_top` to be true; otherwise it returns the stored response without a Naver request. The stock-search route bounds the result limit and accepts only date/query/limit parameters; market results include source and reference date, and KRX metadata is limited to the selected date. Candidate evidence uses the direct stored-order reader and accepts a valid date plus a limit from 1 to 20. Stock detail accepts only an ISO date and six-digit stock code. The pages preserve selected-date counts, source/reference dates, freshness, missing states, and stored stock context.
- Direct readers under `web/src/server/` open `STOCK_MONITOR_DB_PATH` read-only (`../data/stock_monitor.db` relative to `web/` by default) and enable SQLite `query_only`; the daily composer holds one read transaction for all nested projections. Current Next routes do not call Python's HTTP server. Next serves port `8780`; Python remains the sole SQLite writer and its collection, scheduler, and Telegram paths are unchanged.
- `web/src/server/` imports `server-only`; Client Components must not import it. Main Top2 sends only serializable public candidate fields to its Client Component. The initial render is stored-data-only. After hydration, the current Main price cell can request the bounded automatic Toss price route. Other Toss/Naver reference requests run after explicit button actions. Toss client credentials are passed by the Windows launcher only to the Next server process when live reads are enabled for the fixed official host; they are not `NEXT_PUBLIC_*`, client props, API fields, logs, or command-line arguments.
- Next intentionally has no `/auth/login` or `/auth/logout` routes. Unsupported methods on every public data/API route return `405`; invalid dates, stock codes, and unapproved query sets return `400`. `/api/status`, `/admin`, and `/operator-review` are absent from Next. The former Python web-view listener is no longer serving port `8780`.
- Python remains the only SQLite writer. The 2026-10-20 cutover kept the existing local tunnel target and changed only the web-view hourly task and Startup shortcut to ensure Next on port `8780`; Poll, Telegram, database writers, tunnel configuration, and database were not changed. Node reads stored projections through SQLite's read-only connection and performs only fixed, read-only Naver/Toss provider requests. The external provider host and its access policy were not verified during cutover.
- The same-input stored API timing procedure and 14-route matrix are in [the operating guide](operating-guide.md#developer-pc-api-timing-benchmark). The live provider routes and the optional Naver daily query stay outside its automatic sample set.

Daily and category DTOs may include public display labels such as `sector_display_name`, `theme_display_name`, or `category_display_name`. They must not include scheduler, worker heartbeat, DB path, `.env`, Telegram secrets, safe settings, or admin audit data.

Daily DTOs may include a public contract block with read-only/source-scope/trading-recommendation/control-exposure flags. This block is user-facing safety copy, not an operator health model. Observation-candidate recommendation is allowed when it is expressed as `오늘의 관찰 후보`, `우선 확인`, `관찰 우선순위`, `관심도 높은 흐름`, `왜 눈에 띄는지`, or a top-card `판단 상태` label. The web-view may show graph-like sector/theme breadth bars, a top-2 `우선 확인` observation shortlist, and `순환매 참고 종목`/`순환매 참고 ETF` reference slots when they are stored-data-only and accompanied by missing-information labels where evidence is absent.

Daily and candidate DTOs may include public-safe news observation fields when they are derived from stored `news_intelligence_runs` / `report_linked_news_evidence` rows. The visible fields are `news_observation_summary`, candidate-row `news_observation_badge`, stock-detail `news_observation_detail`, archive `news_observation_count`, and a source-labelled `value_profile.evidence_direction`. The projection is candidate-linked, deduplicates same-date repeated evidence by its stored evidence key, and keeps a later collection time separate from its evidence. The main top-two projection, a completed collection response, and the matching market-briefing candidate rows use the same server-derived codes; broader candidates remain in `관찰`. Empty state should be actionable rather than invisible. The canonical direction, freshness, and evidence-precedence rules are [the Evidence Direction Rule](data-governance.md#evidence-direction-rule); this surface contract only defines the public DTO boundary.

Investor-flow DTOs must clearly mark that they are stored sample/read-only data, do not trigger live KRX fetches from the user page, and do not provide public numeric scoring or trading recommendations.

If a future `intraday_reference` DTO is enabled, it must expose source/freshness state clearly. An approved source may confirm or weaken observation priority only when the row identifies its source, market status, trade/checked time, and whether the candidate actually overlaps the measured market activity. Intraday price or turnover must not be presented as a standalone conclusion when the report/news evidence is missing or conflicting.

## Future Access Gate Checklist

Next has no app access-code. Before sharing it externally, verify Cloudflare Access or an equivalent allow-list in the provider; the legacy Python gate notes below apply only to Python fallback.

| Check | Required State |
| --- | --- |
| Target port | Only the `web-view` port, for example `<loopback web-view target>`. |
| Local bind | Keep `web-view` bound to `127.0.0.1` unless a deliberate private-network exception uses `--allow-non-loopback`. |
| HTTP methods | User data reads stay `GET`. Unsupported methods return `405`; preserve only the existing `/auth/login` and `/auth/logout` access-gate paths. |
| Admin separation | `admin-gui`, `/api/status`, scheduler/operator/settings POST routes, shutdown controls, `.env`, DB files, and Telegram secrets are not exposed. |
| Access gate | Next has no app-level code; verify Cloudflare Access or an equivalent allow-list before sharing externally. |
| Legacy Python access cookie | Python fallback cookies are `HttpOnly`, `SameSite=Lax`, and become `Secure` behind HTTPS; Next does not issue them. |
| Public copy | The page may recommend observation targets. Stored values must be labeled as stored references; approved real-time values must be labeled with source/freshness. The exact Main Top2 threshold status is a separate user-defined condition projection; it does not affect observation priority or authorize generic trading recommendations. |
| Rollback | Tunnel can be disabled without changing local scheduler or DB state. |

## Forbidden In Web-View

- scheduler run-now
- scheduler enable/disable
- operator pause/resume
- no-run date add/remove
- shutdown action or shutdown enablement
- raw Task Scheduler command metadata
- raw operation event internals
- raw health failing checks intended only for the operator
- safe settings, `app_settings`, or operator configuration values
- admin audit logs or setting-change history
- `operator-settings` CLI details
- `.env` editing or display
- Telegram token/chat id
- arbitrary shell command execution
- DB writes or side effects
- cache-refresh actions that mutate DB state

## Deferred Telegram Ideas

The operator considered commands such as `/관리자페이지 열기`.
This is intentionally deferred.

Reason:

- `admin-gui` is a control-capable local console.
- Opening or exposing it through Telegram would blur the admin/user boundary.
- Remote admin access should be handled through direct private access to the mini PC, not through a chat command.

Implemented safer Telegram candidates are read-only:

- `/상태`: concise operator health summary
- `/오늘돌아?`: explain whether scheduled jobs should run today
- `/스케줄상태`: scheduler/worker health summary without control actions
- `/웹뷰주소`: return the read-only `web-view` URL only after the exposure path is intentionally configured

These candidates must not start servers, expose `admin-gui`, or perform write/control actions.

## Implementation Sequence

| Step | Work | Output |
| --- | --- | --- |
| 1 | Keep this surface contract current | Future sessions know the boundary before coding. |
| 2 | Define read-only query/DTO layer | Done: user API does not depend on `build_operator_status_snapshot()`. |
| 3 | Add separate `web-view` CLI/server entrypoint | Done: `python -m stock_monitor web-view --host <loopback-host> --port <web-view-port>`; use `scripts/run_web_view.ps1` for the safer Cloudflare-prep operator wrapper and `scripts/restart_web_view.ps1` for the hourly mini-PC refresh task. |
| 4 | Add GET-only API tests | First pass done: archive/daily/market APIs reject writes and do not expose admin endpoints. |
| 5 | Build first user page | Daily pass done with archive, daily stocks, sector/theme, market mood, intraday history, selected-date KRX context, and mobile-card rendering for key tables. |
| 6 | Validate consistency | Same `business_date` shows consistent aggregation between Telegram/admin/web where intentionally overlapping. |
| 7 | Review exposure model | Only after local validation, decide private tunnel/VPN/shared access path. |

## External Access Candidates

| Candidate | Allowed target | Intended audience | Notes |
| --- | --- | --- | --- |
| Tailscale | Local services on the mini PC, primarily owner access | Owner devices first | Good for private remote operation. Friend sharing is possible but creates onboarding overhead. |
| Cloudflare Tunnel | `web-view` only, on `127.0.0.1:8780` | Small trusted friend group | The local Next service is read-only and has no app access-code. Verify the provider Access/allow-list policy before sharing. |
| Docker | None for the current Windows N100 path | Not a sharing mechanism | Deferred. Direct Python + Windows Task Scheduler is the operating target unless the host moves to Linux/VPS or multi-service deployment. |

`admin-gui` must not be exposed through either candidate as a public/friend-facing surface.

## Legacy Python Entry-Code Gate

The Python `admin-gui` and legacy Python `web-view` share this optional app-level entry-code gate. The Next web-view intentionally has no access-code or login route.

- Gate status is controlled by the presence of the local hash file at `STOCK_MONITOR_ACCESS_CODE_PATH`, default `data/access_code.json`.
- Create or replace the gate with `python -m stock_monitor access-code set`.
- Check status with `python -m stock_monitor access-code status`.
- Disable it only intentionally with `python -m stock_monitor access-code clear --confirm`.
- The file stores PBKDF2-SHA256 `salt + hash`, not the plaintext code.
- When the hash file exists, HTML pages, JSON APIs, and image assets require the entry-code session cookie first. `/health` remains available for local liveness checks.
- `admin-gui` and `web-view` use separate session cookie names, so logging into the friend-facing page does not authenticate the operator console.
- Entry-code session cookies use `HttpOnly` and `SameSite=Lax`. When the request carries `X-Forwarded-Proto: https`, `Forwarded: proto=https`, or `X-Forwarded-Ssl: on`, the cookie also uses `Secure`.
- This is a lightweight app-level gate, not a replacement for Cloudflare Access, OS account security, or keeping `admin-gui` private.

Cloudflare Tunnel rule:

- Tunnel only the local `web-view` HTTP port.
- Keep the local `web-view` server on loopback (`127.0.0.1`) for tunnel sharing; non-loopback binding requires `--allow-non-loopback` and should not be the default.
- Do not tunnel `admin-gui`, `.env`, DB files, Telegram token/chat id, scheduler APIs, shutdown controls, or arbitrary shell/control endpoints.
- Do not use router port forwarding as the default exposure model.
- Cloudflare handles the public URL, TLS, and optional Access gate; this project must still keep the exposed app read-only and free of control surfaces.
- Before provider setup, run `python -m stock_monitor external-web-view-sharing-plan --json` to print the focused read-only Cloudflare/Tailscale sequence. This command does not configure Cloudflare, DNS, scheduler tasks, DB state, or secrets.
- Start the Next sharing target through `scripts/ensure_next_web_view.ps1 -Port 8780`; it binds only to `127.0.0.1`, verifies the Next process/health marker, and never stops an occupied listener. On the mini PC, keep `StockMonitor-WebViewHourlyRestart` enabled so this helper starts Next if the port is free. Before sharing externally, verify Cloudflare Access or an equivalent allow-list separately; Next's app access-code is intentionally absent.
- After a provider URL exists, use the wrapper `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\verify_cloudflare_web_view_tunnel.ps1 -Url https://YOUR-WEB-VIEW-URL -PythonExe .\.venv\Scripts\python.exe`. It checks local backup/env/profile readiness and provider route/data safety, but does not verify Cloudflare Access; confirm the provider policy separately.
- The underlying final URL check is `python -m stock_monitor external-web-view-smoke --url https://YOUR-WEB-VIEW-URL --date YYYY-MM-DD --record-success --json`. Pass the provider origin only, such as `https://view.example.com`, with no path, query, or fragment. This check does not accept or print the access-code; it verifies `/health`, the external URL scheme, user data-route method blocking, the root page is not `admin-gui`, `/api/status` is not publicly exposed, admin scheduler/operator/settings POST routes are unavailable or access-gated, and the archive/daily/candidate/stock-detail/flow-trend/ETF-trend/category-trend JSON does not expose known operator/admin keys. Its JSON output includes `public_json_routes_checked`; the same route contract is listed in `next-phase-readiness.external_web_view_sharing.provider_smoke_checks`. Without `--record-success` the command stays read-only; with it, a non-secret provider-smoke operation event is written only when all checks pass against a non-loopback HTTPS provider origin so `next-phase-readiness` can close the external sharing gate. A Cloudflare Access HTML/login page is treated as access-gated when it contains recognizable Cloudflare Access markers, so a provider that blocks unauthenticated reads can still pass without exposing user data.
- A response is not treated as access-gated if the body also looks like `admin-gui`; admin markers win over Cloudflare Access wording.

## Validation Gates

- `web-view` has no data/control write routes. `/auth/login` and `/auth/logout` are the existing access-gate endpoints.
- The Next.js preview returns `405` for unsupported `/api/archive` and `/api/daily/{date}` methods and returns `404` for `/auth/login`, `/auth/logout`, `/api/status`, `/admin`, and `/operator-review`. It does not forward browser cookies. The 27-test route E2E file has 17 Next-only cases and 10 Python HTTP comparison cases; the latter call the Python URL in `STOCK_MONITOR_PYTHON_WEB_VIEW_URL` (default `127.0.0.1:8781`) without a login/cookie flow. If the Python reference is gated, leave those cases unrun until an authorized test-auth flow is available; never disable the gate. Run the Next-only cases with a test-name filter.
- `web-view` does not import or expose admin POST dispatcher logic.
- `web-view` responses exclude scheduler controls, shutdown controls, secrets, `.env`, DB path, and raw operational internals.
- `web-view` responses and HTML exclude safe settings, admin audit logs, operator profiles, and `/api/settings` routes.
- `web-view` Toss current-price responses expose only `prices` for server-derived top-2 symbols and must not expose tokens, credentials, account ids, order ids, holdings, buying power, sellable quantity, commissions, or arbitrary public symbol lookups.
- `admin-gui` remains loopback/local control by default.
- `web-view` archive uses `business_date` and KST semantics.
- Telegram notification filters and web archive scope are documented so differences are intentional.
- Historical sector/theme responses use dated snapshots when available and label the latest stored category classification only when no prior snapshot exists.
- Selected-date daily pages must not silently fall back to the latest KRX snapshot when that date has no KRX data.
- Missing category placeholders such as internal `N/A` must use public labels in the user page.
- Stored news-observation projection must remain public-safe: visible DTO/DOM output hides internal sentiment scores, numeric impact values, raw `stock_impact`, operator recommendation-support fields, and raw warnings. It may show the derived direct-evidence direction only with its count, reason, source scope, and freshness state. Collection remains outside the web-view.
- Public wording QA is evidence-based, not a mechanical forbidden-word filter. It must reject unsupported certainty, hidden scoring, fabricated action instructions, and any broker/order action. It may show attributed report opinion, a source-labelled directional assessment, and terms such as `상승 근거 우세`, `하방 위험 우세`, or `직접 근거 상충` when those labels are reproducible from stored direct evidence and do not conceal conflicting evidence.
- `web-view-browser-smoke` must pass before treating mobile/browser review as locally clean: desktop/tablet/large-mobile/mobile render without major horizontal overflow, the exact top-tab order is `메인`/`관찰`/`종목`, Top2 evidence and indicator disclosures show clear click affordances, selected-date overview market/ETF disclosures open, stock search works, write methods stay blocked, and `/api/status` remains unavailable. Check `/v2` separately for its date and candidate selection flow, evidence and missing-state labels, and selected-stock detail.
- `external-web-view-smoke --record-success` must pass against the final Cloudflare/Tailscale URL before sharing. It checks route methods and public-safe response data; a successful provider smoke does not prove Cloudflare Access or an allow-list is active. Verify that provider policy separately. `/api/status` and admin scheduler/operator/settings POST routes must never return a public admin/control payload.


<!-- Merged from: docs/codex/surface-guide.md -->
## Admin GUI Plan

## Purpose

This is the consolidated local operator GUI plan.

Use this instead of starting from older admin review/progress notes. The older files remain as history, but this file is the active admin GUI direction.

## Current State

| Area | Status |
| --- | --- |
| Local `admin-gui` server | Implemented |
| Loopback-first boundary | Implemented |
| Scheduler cards/status | Implemented |
| Run-now for allowed tasks | Implemented |
| Scheduler enable/disable | Implemented |
| Shutdown run-now block | Implemented |
| No-run calendar | Implemented |
| Right-click reason editing | Implemented |
| No-run date server validation | Implemented |
| Safe settings panel | Implemented |
| Audit log display | Implemented |
| Operation profile editing | Implemented |
| TelegramCommands restart recovery | Implemented |
| Read-only recovery guidance | Implemented |
| DB backup/verify reminders | Implemented |
| Recent event readable summaries | Implemented |
| Operations-only screen trim | Implemented |

## Boundary

`admin-gui` is the operator operations surface.

It should stay focused on operations menu/status/control: scheduler state, pause/no-run controls, safe settings, recovery guidance, DB freshness, operation events, and admin audit.

It must not become the friend-facing shared page. Shared read-only information belongs in `web-view` and must stay GET-only.

It also must not become the main judgment review workbench. News intelligence, candidate linkage, raw recommendation-support labels, sentiment/impact internals, and candidate evidence review details belong in the future `operator-review` surface when a private review UI is needed. `admin-gui` may show coarse operational readiness for those lanes, but not the review body.

Market mood, recent report/category rollups, KRX market reference tables, ETF reference rows, and daily briefing content are intentionally not admin screen content. They belong in the public-safe stored-data `web-view` projection, CLI review output, or a future private `operator-review` surface depending on detail level.

## Next Admin Work

| Priority | Work | Done condition |
| --- | --- | --- |
| P0 | Keep status labels aligned with `operator-status` | GUI and CLI use the same health meaning. |
| P0 | Keep safe settings audited | Every setting write has validation, confirmation, and reason. |
| Done / P1-watch | Refine recovery controls | `operator-status` and `admin-gui` now show read-only safest-next-step recovery guidance; the only broad GUI recovery control remains TelegramCommands restart until live evidence justifies more controls. |
| Done | Improve event readability | Recent events keep raw detail in operator JSON but `admin-gui`/text status prefer readable summaries for KRX, flow, scheduler, notify, and admin failures. |
| Done | Add migration/backup reminders | `operator-status` JSON/text and `admin-gui` show latest DB backup presence plus db-verify/db-backup guidance before risky work. |

No-run date server validation rejects market holidays, env-level no-run dates, and past dates. DB-managed no-run dates should represent future or same-day manual exclusions only; historical explanation belongs in operation events/docs, not a scheduler override.

## Excluded From Admin GUI

- Raw `.env` editing.
- Telegram token or chat id editing.
- Raw shell command editing.
- One-click shutdown.
- Friend-facing read-only mode.
- Public tunnel exposure.
- News intelligence raw observation rows.
- Candidate evidence review workbench.
- Raw sentiment score, stock impact, recommendation-support, or candidate linkage internals.
- Market mood, recent report, sector/theme, KRX market, or ETF reference tables.

## Verification

```powershell
python -m stock_monitor operator-status --json --health-exit
python -m stock_monitor db-verify
python -m pytest tests\test_admin_gui.py tests\test_operator_status.py -q
```


<!-- Merged from: docs/codex/surface-guide.md -->
## Rotation Overlay Plan

## Purpose

This document defines the sector-first rotation overlay based on `example/Cycle.jpg`.

The overlay is a descriptive review view. It can support observation-candidate recommendation, but not prediction, public numeric score, investment grade, or trading recommendation.

The first alias-mapping boundary for the image text is fixed in [candidate-evidence.md](candidate-evidence.md).

## Current State

The original memo for rotation/flow tracking can be marked `[O]` for V1 foundation because KRX flow source validation, storage, and read-only display paths now exist.

The first visual overlay is implemented in the user `web-view` as a collapsed read-only section named `순환매 참고`.

Current implementation:

- serves the original image through `GET /assets/cycle.jpg`
- serves descriptive overlay data through `GET /api/rotation-overlay?date=YYYY-MM-DD`
- draws SVG circles on top of the JPG without modifying the original file
- highlights only sector categories that have a manual coordinate entry in `data/rotation_overlay_coordinates.json`
- uses `data/rotation_image_aliases.json` as the first image-text alias layer, mapping a human image label such as `우주항공` to the current sector display name and coordinate key
- validates active image aliases through `web-view-value-qa`; mapped coordinate labels must exist in `data/rotation_overlay_coordinates.json` or QA fails
- includes read-only `candidate_stocks` preview rows per highlighted sector, derived from same-date report summaries and exact-date Toss stock snapshots
- includes read-only `candidate_etfs` only when an active operator-managed mapping exists in `data/rotation_etf_candidates.json` and an exact-date Toss ETF snapshot exists
- validates active `candidate_etfs` mappings through `web-view-value-qa`; mapped ETF codes must exist in the latest stored ETF snapshot or QA fails
- validates active `candidate_etfs` categories through `web-view-value-qa`; each active mapping must resolve to an overlay coordinate directly or through an active image alias
- lazy-loads the image and overlay only when the collapsed section is opened
- labels evidence as report/category rollup observations or observation-candidate recommendation, not trading recommendation
- treats themes as supporting evidence only; the overlay marker itself should not mix sector and theme labels until the taxonomy is stronger
- keeps the first image-text alias draft in `data/rotation_image_aliases.json`

## Implementation Shape

| Phase | Work | Notes |
| --- | --- | --- |
| 1 | Show `example/Cycle.jpg` with an SVG overlay layer | Done in `web-view`; collapsed by default. |
| 2 | Maintain a manual coordinate map | Done as `data/rotation_overlay_coordinates.json`; move to DB only if admin calibration is needed. |
| 3 | Highlight active sectors | First report-count based sector highlight is implemented through the alias layer. Same-date stock candidates are shown as separated observation candidates, not trading recommendations. Turnover or investor-flow observations must remain separate evidence labels. |
| 4 | Add admin calibration | Let operator adjust coordinates later if the fixed image needs tuning. |

## First Data Contract

The first version should accept a prepared list like:

| Field | Meaning |
| --- | --- |
| `category_type` | `sector` for the overlay marker. Theme labels are supporting evidence only. |
| `display_name` | User-facing category label. |
| `x`, `y` | Coordinate on the base image. |
| `radius` | Overlay circle size. |
| `evidence_label` | Short text such as `리포트 4건`, `거래대금 상위`, `외국인 순매수`. |
| `evidence_source` | `report`, `krx_turnover`, `krx_flow`, or mixed. |
| `candidate_stocks` | Read-only stock preview rows with report count and exact-date KRX price/turnover when available. |
| `candidate_etfs` | ETF preview rows with exact-date stored Toss ETF turnover/change evidence when an active operator-managed mapping exists. |

## Exclusions

- No trading recommendation.
- No public numeric score or investment grade.
- No auto-generated buy/sell signal.
- No unsupported mapping from report count to investor flow.

## Selection Readiness

Future `ETF 1개 + 종목 1개` selection must stay separate from the current overlay until these prerequisites are met:

| Prerequisite | Required State |
| --- | --- |
| Image text mapping | Cycle image labels have a manual alias table mapped to user-facing 업종 names. |
| Sector coordinates | The overlay coordinate map covers the target 업종 labels without mixing unrelated themes. |
| ETF candidates | A target 업종 may expose ETF candidates only when an active mapping and an exact-date stored Toss ETF row both exist. |
| ETF mapping reachability | Each active ETF mapping category has a direct overlay coordinate or an active alias that points to an existing coordinate. |
| Stock candidates | Each target 업종 has candidate stocks from report summaries, KRX stock master, and category snapshots. |
| Evidence separation | Report count, target-price range, price/turnover, investor flow, and ETF trend are stored/displayed as separate evidence. |
| Display boundary | The user page may call these rows `오늘의 관찰 후보`, `후보`, or `참고`, but not `매수 추천`, `매도 추천`, public numeric score, or investment grade. |

First implementation should be a read-only preview table:

| Field | Meaning |
| --- | --- |
| `rotation_label` | Label from the cycle image or its alias. |
| `category_display_name` | Matched 업종 label. |
| `candidate_etfs` | ETF candidates with stored KRX turnover/change evidence. |
| `candidate_stocks` | Stock candidates with report/flow/turnover evidence. |
| `evidence_summary` | Short separated evidence text, not a score. |

## Done Criteria For First Implementation

- [O] The image renders with SVG circles without modifying the original JPG.
- [O] The overlay can show at least one manually mapped sector category.
- [O] Missing coordinates simply skip overlay for that sector category.
- [O] The user page labels it as `순환매 참고`, not `순환매 판단`.
- [O] The API uses the draft image alias layer instead of treating coordinate labels as the source of truth.
- [O] Active image aliases are covered by `web-view-value-qa` so stale or mistyped coordinate labels do not silently remove an overlay marker.
- [O] Highlighted sectors can show read-only stock preview rows with separated report/KRX evidence.
- [O] Highlighted sectors can show read-only ETF preview rows only through an operator-managed mapping file.
- [O] Active ETF mappings are covered by `web-view-value-qa` so stale or mistyped ETF codes do not silently disappear from the user page.
- [O] Active ETF mapping categories are covered by `web-view-value-qa` so an ETF candidate cannot be registered for a category that the overlay cannot display.

## Next Improvement

- Review `data/rotation_image_aliases.json` against the actual Cycle image text before using aliases for ETF/stock candidate previews.
- Activate `data/rotation_etf_candidates.json` entries only after confirming sector-to-ETF semantics and exact-date availability in the stored Toss ETF lane.
- Add an operator/admin calibration screen later if the fixed image alignment needs manual tuning.
- Expand evidence labels only after category source-date coverage and KRX flow history are stronger.


<!-- Merged from: docs/codex/surface-guide.md -->
## Realtime-First Pruning Plan

## Purpose

This plan recenters Stock Monitor around evidence that helps answer "what should I look at now?" without adding broad new source lanes or trading advice.

The change is information architecture and operating judgment first:

- Put current or intraday evidence first when it exists.
- Keep stored same-day report/news evidence close to the top candidate.
- Move previous-day KRX daily rows, investor flow, ETF, reaction windows, and backtest-style review below the first-read path.
- Keep public `web-view` and Telegram free of generic buy/sell calls, numeric scores, investment grades, entry/exit price or target-return advice, conviction labels, broker execution, and order routing. The sole wording exception is the exact separate Main Top2 status `진입 조건 충족` / `청산 조건 충족` / `가격 기준 도달 · 보조지표 확인 필요` / `두 가격 조건 미충족` / `판정 불가`; it must not be generalized into recommendation copy.

## Current Finding

The existing implementation already has the right separation primitives:

| Axis | Current behavior | Pruning implication |
| --- | --- | --- |
| `web-view` daily API | `build_web_view_daily_snapshot` includes Top2 evidence, market briefing, source freshness, stored Toss context, and historical KRX references. | Keep the first read stored-data based; keep historical KRX below current Toss/source-freshness labels. |
| Candidate evidence | `build_web_view_candidate_evidence_snapshot` ranks stored report, news, KRX, `[12009]`, Toss 20:00 baseline, target progress, and support/gap labels without public scores. | Keep as the primary candidate engine, but expose only the rank-driving current/stored-now reason in the first 10 seconds. |
| Backtest/reaction | `/api/observation/backtest` loads stored post-report reaction windows in the `관찰` surface. | Keep it as review context, separate from the current market-reference panels. |
| Market/KRX/flow | The legacy Python Main keeps a collapsed market-reference panel. Next Main shows a compact selected-date market summary; its selected-date overview retains the full Toss 20:00 market/ETF/flow context, while KRX rows remain historical. | Keep stale/missing labels explicit; never substitute KRX for a missing current Toss value. |
| Toss/current quote | `/api/toss-priority-quotes` is bounded to server-derived Top2 and requested only after the current-reference button is pressed; the response is read-only. | The separate automatic price-only route leaves Top2 membership and order intact. A row with a stored price shows that price, and a row without one can show the Toss quote and its KST retrieval time. Retrieval is separate from the provider quote timestamp. A previous same-session value is marked stale if its refresh fails or its timestamp ages out; missing rows stay missing. Price polls use no Naver, investor-flow, or calendar API. The existing KRX date calendar and known delayed opens gate 09:00–15:30 KST (exclusive at close). |
| Naver intraday reference | `/api/priority-current-quotes` is the Top2 fallback when Toss is unavailable/incomplete; daily `intraday_market_top=1` is a separate button-triggered check. | Label source/time. Treat non-overlap as scope, not a negative price or signal. |
| Telegram briefing | `market-briefing` builds candidate/news/source freshness around top-2 and can optionally include live candidate quotes. | Reorder copy so top candidates and current evidence appear before stored reference sections. |

## Toss Top20 Market-Attention Panel

### Current Market Source Order

The legacy Python Main keeps its market panel collapsed. Next Main shows the compact `시장 한눈에` section and leaves the full context to the selected-date overview and `저장 시장`. The `/api/market` DTO contains the stored Toss 20:00 indices, market Top5, ETF Top5, and capture state; `/api/flow-trend` contains stored Toss close market-flow snapshots. These stored DTOs are separate from the live market-context button.

The `지수 · 수급 확인` button requests bounded latest-date Toss market context. That response includes Top20 rankings and Top2 overlap, while the current renderer shows only KOSPI/KOSDAQ indices and provisional aggregate flow; it does not render the ranking or ETF rows. The Top2 quote button is the only browser trigger for current-price and same-day flow; a changed cohort clears the old result without making a request. The `차트 · 지표 확인` button fetches the selected Top2's adjusted daily history and renders the chosen 50/100/200-trading-day window, defaulting to 200 with RSI 14 initially selected. These live references do not persist data or alter Top2 membership/order.

In Telegram market-briefing, Top20 overlap remains supporting context after the fixed report Top2 seed; it cannot create or reorder candidates. Any replay capture is separate from these public GETs.

Selected-date KRX index, turnover, and `[12008]` rows remain collapsed as historical references. KRX `[12010]` net-buy ranks remain internal/history review only and must never fill missing current Toss values.

### Main 시장 한눈에

The three-part section reads the selected date's stored Toss KOSPI and KOSDAQ returns, describes their directions and compares the magnitude in percentage points. The turnover comparison uses the preceding Korean trading session and requires both canonical index turnover amounts from the same stored capture on each date. Individual stock rankings do not supply market turnover. KOSPI cash flow compares the previous session's foreign net-buy amount with the selected session and labels the signed difference as net-flow change. A sign change between two nonzero amounts is a reversal. The institution comparison requires the selected-date Toss KOSPI cash amount in KRW from the same stored capture. The detailed link `/market?date=YYYY-MM-DD` keeps the selected date. Its historical flow series labels any earlier stored dates explicitly.

The next Korean session uses the existing observation trading calendar and `STOCK_MONITOR_HOLIDAYS`. The home page uses the current KST session for the outlook and keeps the displayed market figures on the selected report date. Dated pages bound legacy outlook evidence to the end of the selected date in KST. The legacy outlook uses the standard 09:00 KST session boundary. An optional [public briefing file](public-briefing-handoff.md) targets an explicit KRX session and remains eligible when verified after 09:00. Outside calendar coverage, the section indicates that the schedule needs confirmation.

The US watch has no automatic feed. An operator can optionally supply one reviewed SOX regular-close record in the server environment variable `STOCK_MONITOR_VERIFIED_SOX_CLOSE` as JSON:

- `sourceUrl` must be `https://indexes.nasdaqomx.com/Index/History/SOX`, and `session` must be `regular_close`.
- `sessionDate` is the New York trading date. Verify the regular-session close and the preceding regular-session close on [Nasdaq SOX History](https://indexes.nasdaqomx.com/Index/History/SOX). Enter the resulting percentage as the numeric `changePercent`, using the preceding close as the denominator.
- Verify the session close and the next US close against the [Nasdaq calendar](https://www.nasdaq.com/market-activity/stock-market-holiday-schedule), including holidays and early closes. Enter `closedAt` and `nextCloseAt` as ISO 8601 timestamps with an explicit offset.
- Enter the independently evidenced close publication time as `publishedAt` and the operator's check time as `verifiedAt`, both with explicit offsets. Leave the input unset if the publication time or any other field cannot be verified. The application validates the record's source, session, time ordering and relevance to the next Korean open. It does not call the upstream source.

A separate optional `STOCK_MONITOR_VERIFIED_US_JOBS_RELEASE` server JSON record accepts `sourceUrl`, `referenceMonth` (YYYY-MM), signed integer `payrollChange`, percentage `unemploymentRate`, `publishedAt` and `verifiedAt`. Check the headline figures and the embargo timestamp against [the BLS Employment Situation archive](https://www.bls.gov/bls/news-release/empsit.htm) before supplying the dated PDF URL and offset-aware timestamps. Only an 08:30 ET release after the preceding Korean close and verified within the outlook window is eligible. SOX takes priority when both records are available because it directly measures the sector used for the opening check.

The watch pairs the verified fact with what to check at the next open and when to withhold the interpretation. When no verified input qualifies the page states that and uses a conditional check. The application performs no automatic collection for either input. The watch displays the US session date separately from the Korean publication time. Both inputs apply to the next Korean session only, and domestic returns and flow use their original stored date.

For a loopback home-page review only, `STOCK_MONITOR_LOCAL_SEMICONDUCTOR_WATCH` can supply JSON with `observedDate`, `nextDate`, and two `stocks` display names. Both dates must match the preceding Korean session and the currently computed next open. Dated pages use the general watch. The example adds opening questions and conditional readings without contributing market figures or changing candidate selection.

### Watch 미국 야간 이슈

The section renders only when the Watch tab is active. A trading-date page starts after that session's Korean close. A weekend or holiday starts after the preceding trading session. For the legacy BLS and SEC inputs, the window ends before the next Korean open and includes only evidence available by the current instant. The current Watch tab is available at `/watch` and also shows the [public briefing file](public-briefing-handoff.md) when it qualifies for the target session. It uses standard session times, 15:30 and 09:00 KST, and the existing trading calendar. When calendar coverage is unavailable, the section shows an empty state.

The Watch tab reuses the optional reviewed BLS release and also accepts a server-only `STOCK_MONITOR_VERIFIED_SEC_NT10Q` JSON array. Each record has `company`, `form` (`NT 10-Q`), `materialWeaknessDisclosed` (true), same-accession `sourceUrl` (EDGAR index) and `documentUrl` (filing), offset-aware `acceptedAt`, `regularCloseAt`, and `verifiedAt`, and optional `watchStocks` for a manually selected Korean comparison. Check the primary filing, acceptance timestamp in US Eastern time, and US regular close before adding a record. Duplicate accessions are excluded. Review must fall before the Korean opening boundary. The route uses the reviewed inputs already available at render time and makes no collection requests.

## Evidence Classification

| Class | Evidence | Use | Surface placement |
| --- | --- | --- | --- |
| Primary evidence | Top-2 candidate identity and visible `why_notable` / `value_profile` reason | First answer to "what to check now" | `web-view` main first block, Telegram `?ㅻ뒛 蹂?寃? |
| Primary evidence | Same-day saved direct/caution news observation for the top-2 | Confirms, conflicts with, or weakens the report hypothesis | Main top-2 cards and Telegram `?꾩옱 洹쇨굅` |
| Primary evidence | Approved top-2 current quote or turnover reference, including Toss current price or bounded Naver quote/market-top overlap | Currentness check, only with source/time/status | Main top-2 card and Telegram `?꾩옱 洹쇨굅` |
| Primary evidence | Source freshness state for reports/news/current quote/KRX/flow | Prevents stale evidence from looking current | Compact inline status near top-2 |
| Fallback evidence | KRX Open API stock/ETF/index daily snapshots | Stored market reference, usually previous business day or selected date | `?쒖옣` tab, collapsed main reference, Telegram `?꾩씪 李멸퀬` |
| Fallback evidence | KRX `[12009]` stock investor flow for selected candidates | Support context when exact and selected-candidate scoped | Candidate detail and Telegram `?꾩씪 李멸퀬` or `?꾩옱 洹쇨굅` only if exact/same candidate |
| Fallback evidence | KRX `[12008]` market flow and `[12010]` net-buy ranks | Market background and rank reference | `?쒖옣` detail, never top reason alone |
| Fallback evidence | ETF daily and rotation reference | Sector/theme support only | `?쒗솚留? tab, collapsed from main |
| Fallback evidence | Toss 20:00 stored baseline | End-of-day baseline, not intraday confirmation | Candidate detail, not top headline |
| Research/review only | Backtest observation, reaction windows, D+1/D+5/D+10/D+20 rows | Learn whether exposed evidence was useful later | `愿李? bottom or separate collapsed `蹂듦린/?곌뎄` block |
| Research/review only | Target-hit/max-progress and historical target reaction | Retrospective context | Stock detail or review block, not main top card |
| Research/review only | X recap lab and news search lane lab results | Lab feasibility and source quality review | Docs/lab branch only |
| Hold | Broad all-stock `[12009]`, `[12008]`, `[12010]` scheduled ingest | Not approved for production automation | Do not connect |
| Hold | Toss account, balance, order history/info, order endpoints | Broker/account/execution surface | Do not connect to public surface, scheduler, Telegram, DB write, or admin-gui |
| Hold | Public score, grade, generic trade call, entry/exit price advice, take-profit/target-return/conviction | Changes product risk profile | Blocked; the exact separately documented Main Top2 all-confirmation condition statuses are the sole exception. |
| Hold | `x-browser-recap-lab` merge into main | Main is the redesign basis; lab branch is behind | Reference ideas only |

## Web-View Repositioning

### Main screen: raise

- `?ㅻ뒛 蹂?寃?: top-2 candidates with one-line observation reason.
- `?꾩옱 洹쇨굅`: for each top-2, show same-day saved direct/caution news and current quote/turnover evidence only when it exists with source and checked time.
- `遺議깊븳 洹쇨굅`: show missing current quote, missing news collection, stale KRX, and missing exact `[12009]` as gaps.
- Source freshness as a one-line compact strip near the top, not a full diagnostic card.

### Main screen: lower

- KRX daily index/turnover cards when they are not same-day/current.
- Broad market/flow summaries that do not name the top-2 candidate.
- ETF and rotation references.
- Target progress and historical reaction wording.

### Send to detail, collapsed, or tabs

- Full candidate list stays in `愿李?.
- Stock-level report rows, target trail, Toss 20:00 baseline, and saved news detail stay in `醫낅ぉ`.
- KRX daily market, `[12008]`, `[12009]`, `[12010]`, and flow trend stay in `?쒖옣`.
- ETF and category/rotation stay in `?쒗솚留?.
- Backtest/reaction windows move to a collapsed `蹂듦린/?곌뎄` section under `愿李? or below stock detail.

### Hold completely

- Public numeric score, investment grade, trade instruction, target return, conviction, broker/order wording.
- Broad live source probing or scheduler wiring.
- Production use of X recap, Naver search lane, or Toss account/order endpoints.

### Mobile 10-second first-read block

The first mobile viewport should answer only this:

1. `?ㅻ뒛 蹂?寃?: top-2 stock names and why they are visible.
2. `?꾩옱 洹쇨굅`: news/current quote/turnover status for those two.
3. `遺議깊븳 洹쇨굅`: one short gap line, for example `?꾩옱媛 誘명솗??쨌 ?댁뒪 ?섏쭛 ??쨌 KRX ?꾩씪 湲곗?`.
4. `?꾩씪 李멸퀬`: one compact link or collapsed chip to KRX/flow detail.

Draft copy shape:

```text
?ㅻ뒛 蹂?寃?
1. 醫낅ぉA - 由ы룷??吏묒쨷 + 吏곸젒 ?댁뒪 洹쇨굅
   ?꾩옱 洹쇨굅: ?댁뒪 2嫄? Toss ?꾩옱媛 12:03 ?뺤씤
   遺議깊븳 洹쇨굅: [12009] ?섍툒? ?꾩씪 湲곗?
2. 醫낅ぉB - 由ы룷??吏묒쨷, ?댁뒪 洹쇨굅 ?湲?
   ?꾩옱 洹쇨굅: Naver ?μ쨷 嫄곕옒?湲?寃뱀묠 ?놁쓬
   遺議깊븳 洹쇨굅: 吏곸젒 ?댁뒪 ?놁쓬, KRX ?꾩씪 湲곗?
```

## Telegram Briefing Repositioning

Target order:

1. `?ㅻ뒛 蹂?寃?
   - Top-2 names, codes, and one observation reason each.
2. `?꾩옱 洹쇨굅`
   - Same-day saved news, current quote/turnover, checked time, source.
   - If no current evidence exists, say so here rather than silently falling back.
3. `?꾩씪 李멸퀬`
   - KRX daily index/turnover, `[12009]` flow, ETF only when concise and source-labelled.
4. `遺議깊븳 洹쇨굅`
   - Missing current quote, stale/missing KRX, no saved news, no exact flow.
5. `蹂듦린/?곌뎄`
   - Reaction/backtest reminder or link-style note only, normally omitted from short messages.

Compression rule:

- Telegram should not lead with broad market/KRX if a top-2 current evidence row exists.
- If current evidence is absent, the message should say `?꾩옱 洹쇨굅 遺議? before showing `?꾩씪 李멸퀬`.
- Keep one line per candidate where possible. Avoid source diagnostics unless they change what the operator should check next.

Draft shape:

```text
?ㅻ뒛 蹂?寃?
1. 醫낅ぉA 000000 - 由ы룷??吏묒쨷 + 吏곸젒 ?댁뒪 洹쇨굅
2. 醫낅ぉB 111111 - 由ы룷??吏묒쨷, ?댁뒪 ?뺤씤 ?湲?

?꾩옱 洹쇨굅
- 醫낅ぉA: ?댁뒪 2嫄?쨌 Toss ?꾩옱媛 12:03 ?뺤씤
- 醫낅ぉB: ?꾩옱媛 誘명솗??쨌 Naver ?μ쨷 寃뱀묠 ?놁쓬

?꾩씪 李멸퀬
- KRX 吏??嫄곕옒?湲? 2026-MM-DD ???湲곗?
- ?섍툒: Top2 以?1媛쒕쭔 [12009] exact

遺議깊븳 洹쇨굅
- 醫낅ぉB 吏곸젒 ?댁뒪 ?놁쓬
- ETF/?쒗솚留ㅻ뒗 ?곸꽭 李멸퀬

蹂듦린/?곌뎄
- 由ы룷?????먮쫫? ?댁쁺 寃?섑몴?먮쭔 湲곕줉
```

## 10-Business-Day Operating Review Checklist

Use one row per market day before marking the related TODO2 items complete.

Do not fabricate rows. Fill them only from same-day read-only previews and browser review.

| Day | Date | Slot / checked time | Top2 candidates | Current evidence | Previous-day reference usefulness | News evidence state | Telegram readability | Web-view 10-second readability | Keep/lower/delete decision | Next-day check |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 |  | mood / lunch / preclose / HH:MM |  | none / partial / strong; news / quote / freshness gap | KRX daily/index: helped / distracted / neutral; flow: helped / distracted / neutral; ETF: helped / distracted / neutral | direct / caution / market-context / none / waiting / stale | pass / revise | pass / revise | keep / lower / hide |  |
| 2 |  | mood / lunch / preclose / HH:MM |  | none / partial / strong; news / quote / freshness gap | KRX daily/index: helped / distracted / neutral; flow: helped / distracted / neutral; ETF: helped / distracted / neutral | direct / caution / market-context / none / waiting / stale | pass / revise | pass / revise | keep / lower / hide |  |
| 3 |  | mood / lunch / preclose / HH:MM |  | none / partial / strong; news / quote / freshness gap | KRX daily/index: helped / distracted / neutral; flow: helped / distracted / neutral; ETF: helped / distracted / neutral | direct / caution / market-context / none / waiting / stale | pass / revise | pass / revise | keep / lower / hide |  |
| 4 |  | mood / lunch / preclose / HH:MM |  | none / partial / strong; news / quote / freshness gap | KRX daily/index: helped / distracted / neutral; flow: helped / distracted / neutral; ETF: helped / distracted / neutral | direct / caution / market-context / none / waiting / stale | pass / revise | pass / revise | keep / lower / hide |  |
| 5 |  | mood / lunch / preclose / HH:MM |  | none / partial / strong; news / quote / freshness gap | KRX daily/index: helped / distracted / neutral; flow: helped / distracted / neutral; ETF: helped / distracted / neutral | direct / caution / market-context / none / waiting / stale | pass / revise | pass / revise | keep / lower / hide |  |
| 6 |  | mood / lunch / preclose / HH:MM |  | none / partial / strong; news / quote / freshness gap | KRX daily/index: helped / distracted / neutral; flow: helped / distracted / neutral; ETF: helped / distracted / neutral | direct / caution / market-context / none / waiting / stale | pass / revise | pass / revise | keep / lower / hide |  |
| 7 |  | mood / lunch / preclose / HH:MM |  | none / partial / strong; news / quote / freshness gap | KRX daily/index: helped / distracted / neutral; flow: helped / distracted / neutral; ETF: helped / distracted / neutral | direct / caution / market-context / none / waiting / stale | pass / revise | pass / revise | keep / lower / hide |  |
| 8 |  | mood / lunch / preclose / HH:MM |  | none / partial / strong; news / quote / freshness gap | KRX daily/index: helped / distracted / neutral; flow: helped / distracted / neutral; ETF: helped / distracted / neutral | direct / caution / market-context / none / waiting / stale | pass / revise | pass / revise | keep / lower / hide |  |
| 9 |  | mood / lunch / preclose / HH:MM |  | none / partial / strong; news / quote / freshness gap | KRX daily/index: helped / distracted / neutral; flow: helped / distracted / neutral; ETF: helped / distracted / neutral | direct / caution / market-context / none / waiting / stale | pass / revise | pass / revise | keep / lower / hide |  |
| 10 |  | mood / lunch / preclose / HH:MM |  | none / partial / strong; news / quote / freshness gap | KRX daily/index: helped / distracted / neutral; flow: helped / distracted / neutral; ETF: helped / distracted / neutral | direct / caution / market-context / none / waiting / stale | pass / revise | pass / revise | keep / lower / hide |  |

Daily read-only routine:

```powershell
python -m stock_monitor candidate-evidence-readiness --recent-report-dates 1 --stock-limit 20 --json
python -m stock_monitor market-briefing-readiness --recent-report-dates 1 --json
python -m stock_monitor market-briefing --date YYYY-MM-DD --layout realtime-first --json
python -m stock_monitor market-briefing --date YYYY-MM-DD --layout realtime-first
python -m stock_monitor data-source-lane-audit --json
python -m stock_monitor web-view-value-qa --date YYYY-MM-DD --stock-limit 20 --json
```

Routine limits:

- These commands are read-only review inputs.
- Do not use `--send`, scheduler registration, DB migration, or production source expansion for this checklist.
- If a command cannot run on the current PC, record the command, failure reason, and the nearest read-only substitute.

Minimum daily note:

```text
YYYY-MM-DD
- Slot / checked time:
- Top2:
- Current evidence:
  - same-day news: direct / caution / market-context / none / waiting / stale
  - current quote/turnover: present / absent / unavailable, source/time:
  - source freshness gap:
- Previous-day reference:
  - KRX daily/index: helped / distracted / neutral, why:
  - flow: helped / distracted / neutral, why:
  - ETF: helped / distracted / neutral, why:
- Telegram realtime-first preview: pass / revise, note:
- Web-view first 10 seconds: pass / revise, note:
- Tomorrow: keep / lower / hide:
- Next-day check:
```

Judgment rules:

- If current evidence is repeatedly useful, keep or raise it as top-2 primary evidence.
- If previous-day KRX, flow, or ETF repeatedly distracts, lower it further from the main top block.
- If news evidence is repeatedly empty, improve the empty/waiting UX before expanding automated collection.
- If reaction/backtest rarely changes operating judgment, isolate it as research/review only.
- If realtime-first preview is hard to read, shorten wording before adding another data lane.

## TODO Board Reinterpretation

Use each TODO's own observable completion evidence; a single clean command does not prove live-host readiness. The shared 10-business-day review is for deciding whether a changed first-read order or scheduled message is stable in operation. It does not block local correctness fixes, focused DTO/browser QA, or no-send previews.

| Todo ID | Proportionate completion evidence |
| --- | --- |
| `TODO2-TG-LIVE-DRYRUN` | Compare no-send previews for representative stored dates and slots. Any real send still needs separate explicit approval; use the shared review log before calling a changed scheduled message operationally stable. |
| `TODO2-WV-CONTENT-QA` | Review recent dates on desktop and mobile; verify that the first view explains the current candidate, available evidence, and gaps. A browser smoke alone does not establish content usefulness. |
| `TODO2-DATA-FRESHNESS-LIVE` | Compare source/date labels across CLI, web-view, and Telegram preview; KRX remains historical-only and missing current-source values stay explicit. |
| `TODO2-NI-EVAL` | Label sample cases as useful, neutral, misleading, or not evaluable, with a brief source-backed reason. Report the actual sample and limits; no fixed percentage is a universal pass gate. Wrong-stock attribution and false independence remain disqualifying errors for the affected claim. |

| `TODO2-RT-PRUNE` | Make a focused local ordering change when a concrete first-read issue is evidenced. Use the shared review log before claiming the new ordering is stable in operation. |

The shared review log can serve multiple TODO2 items; do not require a separate 10-day sample for each one.

## Smallest Implementation Sequence

1. Confirm the concrete issue with stored examples or a focused fixture.
2. Make the smallest local copy/ordering change that addresses it; do not add a data lane or alter ranking policy without a separate decision.
3. Run focused tests and representative-date DTO/browser QA.
4. Use the shared operating review after a user-facing priority change to decide whether it is stable, not as a prerequisite for starting local work.
5. Keep production DB writes, scheduler changes, real Telegram sends, and external sharing behind their existing approval gates.

Skipped for this plan:

- No DB writes.
- No schema migration.
- No Telegram real send.
- No scheduler registration or change.
- No admin-gui process action.
- No broker/order route.
- No `x-browser-recap-lab` merge.


<!-- Merged from: docs/codex/surface-guide.md -->
## Historical Main Layout Review

The former layout proposal and the point-in-time 2026-09-29 user review are preserved in [History](history.md#main-web-view-layout-and-top2-contract-reconciliation-2026-10-10). The current UI contract is above; the full Main Top2 data and condition contract is in [Data governance](data-governance.md#main-top2-technical-indicator-projection).

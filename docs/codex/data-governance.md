# Data Governance

Data quality, source ownership, rebaseline process, and baseline status.

## Included sections
- Data Quality Checklist
- Data Source Policy
- Historical KRX boundary


<!-- Merged from: docs/codex/data-governance.md -->
## Data Quality Checklist

## Purpose

This checklist prevents future changes from mixing raw source values, aggregate values, and presentation values.
Use it before changing parser, summary, Telegram, admin-gui, or web-view behavior.

## Core Rule

Missing or non-actionable source values are not data points.

Current operating ownership: web-view market, ETF, and investor-flow snapshots are written from the bounded Toss `20:00` close capture. Existing KRX rows are retained historical data only; they must not be selected as a current-display fallback.

They can be preserved for detail review, but they must not distort aggregate calculations, rankings, ranges, or representative labels.

A completed news collection with no matched article is a coverage result, not negative evidence. Show `매칭 뉴스 없음` clearly, but do not lower a report/market-supported observation candidate solely because the bounded collection returned zero matches. Direct positive or direct caution evidence may change observation ordering; an empty match must not cause the top-two cohort to churn into newly uncollected rows.

## Product-Intent Rule

Data quality is not the same as product usefulness.

For user-facing work, first decide whether the value helps a daily briefing, notable-stock view, market mood summary, rotation reference, or observation-priority decision. If it only explains pipeline correctness, keep it in `admin-gui`, CLI output, tests, or docs instead of adding it to the shared `web-view`.

| Product Layer | Allowed User Wording | Keep Out Of User Surface |
| --- | --- | --- |
| Rough daily briefing | `오늘의 관찰 후보`, `우선 확인`, `관찰 우선순위`, `관심도 높은 흐름`, `왜 눈에 띄는지`, `시장 분위기`, `눈에 띄는`, `확인 후보`, `수급 참고`, `확인 포인트` | `매수 추천`, `매도 추천`, `점수`, `등급`, `진입가`, `청산가`, `익절가`, `목표 수익률`, `확신도`, `매수 기회`, `전략 제안` |
| Evidence drilldown | Compact source-backed reasons and missing-state labels | Full validation chains, scheduler state, raw manifests, debug-only flags |
| Admin/operator | Raw process state and diagnostics when useful | Secrets, tokens, uncontrolled external exposure |

Wording QA is context-based, not a raw keyword ban. User-facing briefings may say things like `시황 해설`, `추천 판단 아님`, `점수 없이 저장 근거만 확인`, `등급 없음`, `리포트 의견 참고`, and `뉴스 근거` when they clarify limits or evidence. Keep blocking generic trading-call wording such as `매수 추천`, `매도 추천`, `추천 종목`, `매수 기회`, `전략 제안`, `진입가`, `청산가`, numeric score labels like `점수: 92`, and grade labels like `등급: A`. The narrow Main Top2 price-condition projection below may use its exact condition labels; do not generalize those labels into a recommendation, target, guaranteed price, or action instruction.

User-facing visual summaries such as sector/theme breadth bars, top-2 observation candidates, and rotation ETF/stock reference slots are allowed only when the underlying values are stored facts. Missing category mappings, ETF snapshots, KRX rows, or flow rows must be shown as `부족한 정보` or equivalent empty-state text, not converted into negative evidence or hidden success.

Observation recommendation is allowed. Do not weaken it into vague copy when the evidence supports a clear `우선 확인` ordering. The blocked boundary is trading advice, public numeric scoring, broker execution, or automated strategy wording. If a future approved real-time source is added, its values may strengthen or weaken observation priority, but the source/freshness and read-only limits must be explicit.

Do not describe the current public wording limits as a permanent product ceiling. On 2026-10-09, the user approved a narrow public Main Top2 exception because the page now provides adjusted candles, technical indicators, source/date/finality provenance, and structure measurements; on 2026-10-10, the user clarified that indicators and volume must confirm the price threshold. This does not authorize broad trading recommendations or execution. The exact user-defined condition contract is documented below; other trading-decision review still needs its own scope, quality, audit, permission, and safety decision.

## Required Boundary Check

| Boundary | Rule | Example |
| --- | --- | --- |
| Raw/source value | Preserve enough detail to explain the source row. | A report with no target price still appears in stock detail. |
| Parsed/storage value | Store missing numeric values as `NULL`, not `0`. | KRX `N/A`, `NA`, `NULL`, `NONE`, `-`, and blank numeric fields become `None`. |
| Aggregate value | Exclude missing values from calculations. | Target price range uses only parsed numeric target prices. |
| Representative label | Exclude missing labels from representative voting. | Dominant opinion ignores `N/A`; use `N/A` only when no valid opinion exists. |
| Display value | Show missing values clearly without pretending they are data. | Telegram/web detail shows `목표가 -` and `의견 없음`. |

## Source Access Boundary

| Source type | Rule | Example |
| --- | --- | --- |
| Historical API records | Keep existing records for historical analysis; normal refresh is disabled. | Existing KRX Open API stock/ETF/index rows. |
| Current stored reference | Use the bounded Toss 20:00 close snapshot with source and capture/freshness labels. | Toss market indices/flow and Top20 stock/ETF references; valid daily-summary candidates also receive close-reassessment references. |
| Historical screen-backed data | Existing samples remain available for historical review; no normal scheduled ingest. | KRX Data Marketplace `[12009]` investor-flow rows. |
| Screen condition | Preserve and store source conditions that change output values. | Query type, date range, stock code, share unit, money unit. |
| Source label | Store source identity separately from product display labels. | `toss_openapi`, `krx_open_api`, and `krx_data_market` remain distinct. |
| Fallback source | Keep fallback data clearly marked and do not mix it with primary source rows. | Naver internal trend API used only for comparison/fallback. |

Public `web-view` GET builders and Next.js GET handlers are read-only with respect to SQLite. Python public query sessions set `query_only`; a missing `daily_stock_summaries` row remains missing in the response. Summary generation and repair stay in the existing Python collection/scheduler write path, never in a public GET or Next request.

Explicitly requested Naver market-top and Top2 current-quote references reuse successful results for at most 30 seconds after completion, with a bounded process-local cache. Eligible date and server-selected cohort checks precede cache lookup; a changed cohort uses a different key. Concurrent identical work shares one provider request sequence. Preserve the original `checked_at`, trade time, and source metadata on a cache hit. Errors may be shared with callers already waiting for that request, but are not retained as successful cached results. These reads still require the existing user action and do not change stored evidence or candidate order.

## Notification Delivery Recovery

Python owns delivery state. Daily report fragments, intraday batches, and scheduled market-briefing attempts record `sending` durably before the Telegram call. Admission checks, orphan recovery, and the send/finalization sequence use the same per-database OS lock; do not hold a SQLite transaction open across the network request. Combined intraday messages claim their batches together or claim none.

Once a new lock owner can establish that the previous sender has stopped, remaining `sending` claims become `ambiguous`. They are excluded from automatic retry. This also holds a claim interrupted before the transport call: avoiding an automatic duplicate takes precedence over assuming an unacknowledged message was not sent. A definite API rejection remains retryable under the existing failed-delivery policy. Explicit operator-reviewed repeat/retry commands remain the only way to retry an ambiguous outcome; see the notification workflow in [the operating guide](operating-guide.md).

A completed daily run is authoritative even if the outer success log was not written. Reconcile its exact acknowledged message IDs into the log without resending, independently of later changes to the rebuilt message signature. Recovered explicit repeats keep their own `sent_repeat` log. Known successful manual market-briefing repeats remain explicit actions; an ambiguous previous attempt still requires operator review under the remote claim policy.

The phase values use existing TEXT status columns. The remote-main integration also retains schema 13's nullable fragment attempt time, transactional schema initialization, and legacy/partial-send retry fencing. Upgrading an operating schema-12 database still requires a backed-up migration rehearsal and separate operational authorization. Local claims cannot provide exactly-once transport semantics. Stop older runner versions before adopting the new claim/lock protocol; mixed-version hot replacement is not established by the temporary-fixture tests. This source integration does not authorize an operating DB write, scheduler change, or real Telegram send.

Telegram command polling is serialized by a per-state-file OS lock. It reads the cursor, releases the state write lock during `getUpdates`, and reloads the latest state under that lock before applying the response. Updates are applied in increasing ID order, skipping IDs at or below the committed cursor. Daily and individual intraday notifications take the same state write lock when publishing paging state after a successful send. They hold the database delivery lock first. Command execution does not acquire the delivery lock, and intraday dry runs do not write control state.

Atomic JSON replacement preserves the last committed cursor across process termination. The OS releases both locks when the process exits. A process can still exit after Telegram accepts a command reply and before the cursor is committed. Retrying that uncommitted update may repeat the reply. A paging command can still use the preceding page if it runs between Telegram accepting a notification and the new paging state being published. Migration archives copy the committed JSON and omit the locks and temporary writes. A restored archive can carry an older cursor because its JSON copy and SQLite backup are separate.

## Chart Lab (local-only test surface)

The user authorized a separate Chart Lab tab to test the broader Stock-Newbby chart-review workflow. This is not a friend-facing `web-view` feature and does not alter the public Main Top2 contract below. It may show A/B/C/F entry-condition review, R/H low-structure review, technical pattern/event history, and a user-started local pattern monitor. These are experimental rule outputs, not validated profitability claims, and do not place orders or connect broker/account APIs.

The public chart snapshot remains available through `GET /api/chart-explorer?date={businessDate}&symbol={symbol}&timeframe={1d|1w|4h|1mo}`. The local Chart Lab UI and assistant use same-origin loopback `GET /api/chart-lab/analysis` with optional exact `asOf`, selected strategies, mode, and ATR limit. That route reuses the same cached provider service, accepts either six-digit Korean codes or bounded Yahoo ticker symbols on the fixed server-side Yahoo host, returns the 380-bar chart plus at most 800 calculation bars, and never changes the public chart DTO. The public `GET /api/chart-explorer` accepts only six-digit Korean codes; when H4 needs a Yahoo exchange suffix, it requires the selected-date stored Toss stock-universe market classification and never guesses `.KS` or `.KQ`. The loopback-only Chart Lab H4 request may resolve a missing selected-date market classification from Toss stock master, and returns `market_mapping_source` so this current mapping is distinguishable from the selected-date stored classification. It does not write the mapping to SQLite or alter public routes. Toss supplies adjusted daily candles, up to four 200-bar pages (800 bars total); week and month aggregation happens in Next. H4 Yahoo candle requests use the fixed Yahoo chart host and never silently mix Toss and Yahoo candle histories. Provider bytes, symbol syntax, timeout, point count, and returned bars remain bounded.

Both routes preserve requested date, actual last candle time, provider source, source date, fetch time, currency when reported, adjustment basis, and bar-finality separately. The local analysis evaluates the exact selected bar using only the prefix through that bar. The current provider contract reports finality as `unknown`; strategy and pattern results must retain that uncertainty and may not call an unknown bar confirmed. Historical evaluation uses only bars through the selected basis bar. Missing or invalid bars and unsupported timeframes produce an explicit unavailable/insufficient state, never a negative pattern or opposite-direction conclusion.

Chart Lab may calculate and render the upstream A/B/C/F and R/H review rules, SMA/EMA/WMA, Bollinger/Donchian, RSI/MACD/OBV/ATR/volume, volume profile, flags, triangles, and support/resistance events. Each result includes its basis time, rule/calculation version, required inputs, and missing-state details. Historical event snapshots retain the original basis geometry/data and must not be rewritten by later bars. No score or grade is added. Do not expose these fields in public Main DTOs or use them to reorder candidates.

Stock 4-hour chart candles still use Yahoo hourly data. On the loopback-only Chart Lab analysis path, the last 140 four-hour context bars are re-anchored to regular KRX sessions. A normal 09:00–15:30 KRX day supplies six Yahoo hourly start slots; only complete four-slot H4 buckets are emitted, so the final two-slot tail is omitted. Missing slots inside a complete bucket are omitted and counted in `missingBarsBefore`; the Toss KRX calendar distinguishes closed days and irregular sessions from missing source bars. R/H evaluates only the latest 120 bars, so older display history does not need this analysis metadata. The metadata stays in Chart Lab calculation bars and is not added to the public Chart Explorer DTO. Calculation history is capped at 800 bars. If the calendar is unavailable or rate-limited, the chart remains readable and R/H returns `4h-session-continuity-required`; never infer zero across an unverified gap. Stock-Newbby uses Toss 1-minute candles for four-hour charts when configured; that minute-candle cache/provider path is not ported yet, so candle-source parity remains incomplete.

The daily pattern monitor is local-only, stopped by default, and starts only after an explicit user action. It is bounded to 20 symbols and 3 focus symbols; its pattern snapshots remain in a separate per-user JSON file and do not send Telegram.

The separate report-focus alert monitor is also local-only and stopped by default. Its same-origin loopback `GET/POST /api/chart-lab/report-alerts` route accepts only selected-date candidate rows whose server-derived evidence contains `리포트 집중` and at least two reports; it stores at most three watches. It polls the fixed Toss `/api/v1/candles` REST route with `interval=1m`, one page capped at 200 bars per request, only during the Toss KRX regular session returned by the existing calendar service. One process lock is shared between the `3010` preview and `8780` service; a second process cannot start or mutate the running monitor. First poll establishes a baseline; later alerts are new transitions from versioned experimental `m1-v1` pattern rules. A new bar older than three minutes, missing data, provider error, or calendar failure produces no alert. Finality stays `unknown`; no score, buy/sell recommendation, order, or Main candidate change is produced.

Monitor and dispatcher lock files are never removed automatically when occupied: PID liveness cannot distinguish an original owner from an unrelated process after Windows PID reuse. To recover a stale lock, stop both local Chart Lab web processes and any `chart-alerts-dispatch` command, then verify in Task Manager or `Get-CimInstance Win32_Process` that no matching process is still running. Only then remove `report-alerts.json.lock` or `alert-dispatch.lock` from the per-user `StockMonitor/ChartLab` directory. If process ownership is unclear, leave the lock in place and investigate; never remove it while its verified owner is active.

Next writes report-focus watch state and deterministic event files only under the per-user `StockMonitor/ChartLab` directory. It does not write SQLite or hold Telegram credentials. Python's `chart-alerts-dispatch` validates the event identity and selected-date report count, then writes schema-version-12 `chart_alert_outbox` rows. The command defaults to read-only preview; `--send` is required to call Telegram, and `--watch` also requires `--send`. Each event gets one transport attempt; a timeout or interrupted `sending` state becomes `ambiguous` and is not automatically retried. No Task Scheduler task is registered. An operating database must be migrated and the Toss candle/calendar permissions, provider rate limits, WAL coexistence, and real delivery must be separately verified before operational activation.

The Codex `chart-assistant` is a conversation skill that reads the same local chart/evidence endpoints, following Stock-Newbby's documented chat-data behavior. It is not an in-app LLM endpoint and adds no API key or LLM provider. It preserves source/date/finality and requires an explicit request before starting or pausing the monitor. Company business, financial-statement, or merger narrative requires separate cited primary sources; it is not fabricated from chart data.


Code adapted from [Stock-Newbby](https://github.com/gmparkingplace/Stock-Newbby) is licensed under Apache-2.0. Retain the upstream license/notice and mark modified files. Existing Main Top2 price-condition DTO, formulas, and rule labels remain separate and unchanged.

## Operator Review Investor Rankings

The local [Operator Review surface](surface-guide.md#operator-review-surface) can explicitly read the latest Toss investor rankings for comparison with its selected report date.

- The only market-data request is `GET /api/v1/rankings/investor-trading?count=10`. The provider combines KRX and NXT and covers Korean stocks and ETFs. The request has no date parameter.
- Read up to ten rows in the existing stored candidate-evidence order. Preserve source order and remove duplicate stock codes. Compare by six-character symbol. Report count, brokers, and why-notable text come from the selected-date stored report evidence. Same-date stored Toss KRW flow remains a separately labeled reference.
- Interpret each investor timestamp in Asia/Seoul and compare it with the selected report date. Only matching-date rows can enter the intersection or a direction observation. Retain each investor's timestamp and availability independently. Unknown timestamps and empty lists are missing data. Earlier individual data can appear before the regular close and remains outside a later date's matches.
- Keep buy and sell ranks separate and deduplicate each list by symbol at its best rank. Amounts are exact positive KRW integer strings for the indicated direction. Display absence as missing. Foreign and institutional timestamps before 15:30 KST are shown as provisional. Other same-date timestamps carry a possible-update label because the API does not assert finality and NXT can change the result.
- This is a transient operator reference. It supplies no data to Main Top2, public DTOs, scoring, SQLite writes, scheduled collection, or Telegram.

## Operator Review Program Trades

The local [Operator Review surface](surface-guide.md#report-and-program-trades) can explicitly fetch up to ten daily program-trading records for one selected-date stored report candidate. The [Toss OpenAPI Lab](toss-openapi-lab.md#operator-review-program-trades) owns the endpoint and OAuth boundary.

- The provider calls Toss `GET /api/v1/stocks/{symbol}/program-trades` with the selected server-validated six-character KRX stock code (digits or uppercase letters mixed with digits), `count=10`, and inclusive `until=<report date>`. It makes no pagination request. Ten is the maximum returned record count, not a guarantee of ten consecutive trading days. Returned dates are newest first and never after the selected report date.
- Toss reports KRX trades only, excludes NXT, and supplies share counts. It does not supply traded value. Intraday records can change before market close. The API has no record-level update or finality time, so the projection marks provider finality unknown and invents neither.
- The only candidate cohort is the selected-date stored report candidate evidence in existing order, limited to ten unique codes. The route verifies the requested symbol belongs to that cohort before making a provider call. It makes zero provider calls when the date has no stored candidates.
- Validate the response before projection. Reject envelopes carrying both a result and an error, dates after the report date, duplicate or unordered dates, malformed or negative buy/sell volumes, non-integer values, and a reported net volume that differs from buy minus sell. Keep exact integer quantities through aggregation and return them as decimal strings to the browser. Compute period totals only from returned records. Missing report-date data remains missing, never zero-filled.
- Distinguish disabled lookup, no candidates, no records, report-day missing, success, authentication failure, permission denial, rate limit, busy lookup, invalid response, and provider failure. A successful empty response is not a provider error. Keep the result source, operation, date, KRX scope, unit, unknown finality, and report-day record state with the data.
- One in-memory Toss session is shared by investor rankings and program-trade lookups for this operator-review process. It uses the existing `--live --confirm-token-reissue` startup gates, issues at most one token, and does not renew on expiry or HTTP 401. Serialize provider calls process-wide and track rate limits by Toss rate group. Respect HTTP 429 `Retry-After`. An explicit action may retry a confirmed OAuth 429 rejection after the cooldown. An ambiguous issuance failure requires a new session.
- This is a transient read-only operator reference. It may show existing selected-date report count, brokers, observation reason, and a separately labeled same-date stored foreigner/institution KRW flow. It does not write SQLite or feed public DTOs, candidate ordering, scoring, scheduled collection, Paper Trading, or Telegram.

## Main Top2 Technical Indicator Projection

This is the canonical data and behavior contract for the public Main Top2 indicator projection. The Surface Guide owns the visible controls and layout; the Toss OpenAPI Lab owns credentials, endpoint inventory, and probe notes. Those documents should link here instead of copying the formulas or schema rules.

The Main `차트 · 지표 확인` button in the priority card is the only page trigger for the Main Top2 indicator and price-condition projection; its GET-only `/api/priority-indicators?date=...` route can also be called directly by web-view readers. The route takes a date, rejects browser-supplied symbols, derives no more than the selected Main Top2 from the existing candidate-evidence builder, and caches same-key responses for 30 seconds. It does not alter Main membership or order. The separate Chart Explorer follows the contract above and has no Main price-condition fields.

For the market label, use the candidate's selected-date Toss `market_reference.market`; when that is unavailable, use the latest stored Toss stock-universe classification on or before the selected date and show its source date. If neither provides a valid classification, keep market as `unknown`, use the six-digit Toss symbol without an exchange suffix, and continue the candle request. Never infer `.KS`/`.KQ` or use KRX metadata as a fallback.

The route calls Stock Monitor's Toss read-only provider for `GET /api/v1/candles`, using six-digit server-selected symbols, `interval=1d`, `adjusted=true`, 200 bars per page, and at most four `nextBefore` pages (800 bars). Inclusive cursor duplicates and bars after the requested date are removed before calculation. `nextBefore` is optional in Toss's response schema: when omitted, keep the returned bars but show that the pagination cursor was not provided; never describe that history as complete. When present, accept offset-aware ISO timestamps with up to six fractional-second digits, compare them at that precision, and pass the provider's original cursor text unchanged in the next request. A cache miss may contact Toss but does not write Stock Monitor SQLite, Newbby's cache, candidate order, scheduler, or Telegram. No Newbby HTTP server or fork is a runtime dependency.

The local calculator follows Newbby's factual indicator set and periods: adjusted OHLCV; SMA/EMA/WMA 20/60/120/200; Bollinger and Donchian 20; Wilder RSI/ATR 14; current-inclusive volume ratio 20; MACD 12/26/9; OBV and five-bar delta; a 12-bin HLC3 volume profile; and neutral horizontal/flag/triangle geometry. Each successful item also carries a separate `chart.bars` projection: the latest 380 validated ascending bars with OHLCV and aligned SMA 20/60/120/200, RSI 14, MACD/signal/histogram, OBV, and ATR 14. Series are calculated over the full fetched prefix before trimming for display; the UI selects a 50/100/200-trading-day view, defaulting to 200, without another request. RSI 14 is the initial supplementary-indicator selection. This chart projection does not extend the schema-v1 Newbby snapshot allowlist.

Keep requested date, actual `barAsOf`, Toss `source`/`sourceFetchedAt`/`sourceDate`, and the provider's unknown candle-finality status separate. Validate the complete schemaVersion 1 factual allowlist: all indicator groups and calculation/provenance fields, every volume-profile bin, all three `structureStatus` families, and each geometry measurement's name, label, and unit. Only `servedAt` and `binCount` for an insufficient-data profile are optional; any other missing required field, unknown field, or unknown enum is unsupported. `MACD.signal` is an allowed factual line; trade actions/signals, scores/grades, and recommendation fields are not. Show the horizontal reference label `수평 가격 기준 · 기준선 계산됨` separately from recognized-shape states `조건에 맞는 채널 구조 없음` and `조건에 맞는 삼각형 구조 없음`. A reference line can be available when no recognized shape is; no recognized shape is unavailable, not evidence in the opposite direction. Keep the three triangle straight-line extrapolation labels marked as not a target price. KRX is never a fallback.

### Public Main Top2 Price-Condition Projection (user-defined, updated 2026-10-10)

The user approved a separate derived projection for the server-selected Main Top2 after recognizing that adjusted candles, indicators, source/date/finality provenance, and structure measurements make the chart information materially more useful. The user clarified on 2026-10-10 that supplementary indicators participate in confirmation; reaching the price threshold alone is not enough. Each item carries the derived `price_conditions`, `indicator_confirmation`, `condition_status`, and `condition_explanation` fields outside the immutable schemaVersion 1 snapshot. Keep this DTO/renderer contract separate, and do not add these fields to the v1 allowlist.

For the selected-date actual bar, compare adjusted close against complete preceding bars, excluding the actual bar from both windows. The UI provides `진입 확인 기준` and `탈출 확인 기준` rows, each showing its threshold, selected-date close, and reached/missed state. Entry uses the prior 20-bar high breakout; exit uses the prior 10-bar low breakdown. A plain-language `condition_explanation` explains why a reached price threshold still needs confirmation and names blocking conditions such as a mixed MA stack or volume below 1.2. A confirmed entry additionally requires all same-direction checks: RSI14 > 50, MACD > signal, each complete adjusted-price stack `close > SMA20 > SMA60 > SMA120 > SMA200`, `close > EMA20 > EMA60 > EMA120 > EMA200`, and `close > WMA20 > WMA60 > WMA120 > WMA200`, close above Bollinger20 middle, close above Donchian20 middle, and OBV delta5 > 0. A confirmed exit requires the strict reverse for every direction check: RSI14 < 50, MACD < signal, each reverse adjusted-price SMA/EMA/WMA stack, close below Bollinger20 middle, close below Donchian20 middle, and OBV delta5 < 0. Directional checks must all agree; neutral or mixed states do not confirm. The separate volume gate for either direction is volume ratio20 >= 1.2. Equality does not satisfy the strict comparisons. Keep numeric criteria and component values/statuses visible with the explanation. The UI shows numeric 20/60/120/200 values and an independent stack state for each SMA, EMA, and WMA family. ATR14 and each separate `peak=true` price bin from the 12-bin HLC3 volume profile are context only and never vote on direction; the close is labeled relative to those individual bins (within, between, above, or below), without merging separate peak bins into one area. Structure measurements remain a separate display.

Use separate visible states, checking missing required inputs first: `판정 불가` when any required price, directional-indicator, or volume input is unavailable; otherwise `두 가격 조건 미충족` when neither price threshold is reached; `진입 조건 충족` / `청산 조건 충족` only when the corresponding threshold, every same-direction indicator check, and the volume gate pass; and `가격 기준 도달 · 보조지표 확인 필요` when a threshold is reached but directional checks are mixed or the volume gate fails. Include each component's value and state so the reader can see what passed, failed, or is unavailable, including separate SMA/EMA/WMA values and stack states and the individual peak-bin ranges/status. ATR14 and the individual HLC3 profile peak bins remain context, and structure measurements remain separate. Do not collapse states into a numeric score or vote total. Show every factor and its source/date/status, plus requested date, actual reference bar date, Toss source, fetch time, source date, and unknown candle-finality status.

This unanimous-direction filter and separate volume gate are the user's transparent, reproducible condition, not a numeric score and not a historically validated rule; make no claim that they reduce errors. The RSI flat-window neutral correction is recorded in the existing root `calculationVersion` as `stock-monitor-indicator-v2`; existing indicator-group `TECHNICAL_VERSION = technical-v4` provenance remains in place. The schemaVersion 1 snapshot shape and allowlist remain unchanged. This is not a generic buy/sell recommendation, guaranteed price, target, or automatic action. It must not reorder/create candidates, persist to Stock Monitor DB, run from scheduler or Telegram, invoke broker/order capabilities, or trigger automatic execution. Do not derive any additional trade wording from the result.

## Pre-Implementation Checklist

Before implementing a data or display change, verify:

| Check | Required Question |
| --- | --- |
| Source semantics | Is this a real value, a missing marker, or a source-specific placeholder? |
| Parser behavior | Does the parser normalize known missing markers before DB write? |
| DB meaning | Does `NULL` mean unknown/missing, and is `0` reserved for a real zero? |
| Aggregation | Are missing values excluded from min/max/count/ranking/mode unless explicitly intended? |
| Detail visibility | Can the operator or user still see that a source row had missing data? |
| Duplicate display | Is the same semantic value repeated in summary and detail, or should one layer link/drill down instead? |
| Surface boundary | Is this value safe for Telegram/web-view, or should it stay in admin/operator diagnostics? |
| Recommendation boundary | Does this value justify observation priority, or is it drifting into trading advice, public score, or broker execution? |
| Future decision boundary | Is this still public observation copy, or is it a separately approved operator-only decision-support/execution-lab feature? |
| Source access | Is this value from an official API, a screen-backed source, or a fallback source? |
| Source condition | Are units, date range, query type, and market filters captured with the row? |
| Test coverage | Is there at least one regression test for missing/duplicate/edge source values? |

## Identity And Date Checklist

| Item | Rule | Risk If Ignored |
| --- | --- | --- |
| Report identity | Use `source_id` or `identity_key` for dedupe. Do not dedupe by visible stock/title/broker strings. | Missed reports or duplicate reports when display text drifts. |
| Display identity | Display labels such as stock name, broker name, and category name are user-facing labels, not durable keys. | Future grouping may silently merge unrelated source rows. |
| Business date | Use `business_date` for archive, summary, Telegram, and web-view grouping. | Reports can be bucketed by poll time instead of market date. |
| Published time | Use `published_at` as source report time, not as the archival grouping key. | Late-night/holiday reports can land in the wrong summary. |
| Collected time | Use `collected_at` only for operational timing and retry/debug context. | Operational timing can leak into product-level date logic. |

## Duplicate And Grouping Checklist

| Item | Rule |
| --- | --- |
| Same-broker repeated reports | Summary display may collapse broker names as `broker_name(count)`, but detail views must keep report-level rows. |
| Same-broker target price | Same-broker representative target price uses the maximum parsed numeric value. Missing target values do not participate. |
| Same-broker opinion | Same-broker representative opinion uses the latest report, but `N/A` is not allowed to dominate valid opinions. |
| `broker_display` | Treat as display-only derived text. Do not parse it later as canonical broker data. |
| Sector/theme dedupe | Visible category-name dedupe is presentation-level. Do not treat it as canonical taxonomy history. |
| Summary/detail split | Summary rows explain the aggregate. Detail rows explain the underlying source reports. Do not make one replace the other. |

## Current Missing-Value Policy

| Field Type | Storage / Aggregate | Display |
| --- | --- | --- |
| Report target price missing | `target_price_value = NULL`; excluded from target range | `목표가 -` in detail/search |
| Report opinion missing | `opinion_normalized = N/A`; excluded from dominant opinion vote | `의견 없음` |
| KRX numeric missing | `NULL`; excluded from numeric interpretation | `-` or empty-state text |
| Naver report missing marker | Normalize known source placeholders before aggregation when parser sees them | Preserve missing state in detail/search output |
| Stock identity missing | Do not use as a reliable grouping key | Exclude row or mark as 확인필요 in operator-only diagnostics |
| Sector/theme missing | Do not infer a category | Show mapping limitation or omit from category rollup |

## Summary vs Detail Rule

| Surface | Behavior |
| --- | --- |
| Daily/Intraday summary | Show only aggregate values that survive missing-value filtering. |
| Stock detail / stock search | Show each source report, including missing target/opinion as `목표가 -` and `의견 없음`. |
| Admin/operator diagnostics | May show raw/failure context when useful, but must avoid secrets and keep source labels clear. |
| User web-view | Show observation values, missing states, and source-labelled candidate assessments. A directional label must be reproducible from direct evidence and distinguish supporting, cautionary, conflicting, and missing evidence; it must not be a hidden score or unsupported certainty. |

## Evidence Direction Rule

`리포트 가설`, `직접 뉴스`, `보조/시장맥락 뉴스`, `장중 반응`, `Toss 20:00 저장 기준값`, and `KRX 기준일` are separate evidence layers. Do not let one layer silently replace another.

- Direct positive and direct caution news may produce `상승 근거 우세`, `하방 위험 우세`, or `직접 근거 상충` only when their respective counts are visible.
- Candidate matching (`direct` / `indirect` / `market_context`) and source lineage (`independent` / `report_recap` / `unknown`) are separate axes. Lineage metadata must not erase a stored candidate match.
- The current automatic collection path may produce `report_recap` or `unknown`; therefore `independent` must not be a web-view availability gate. Show a recap as `리포트 재인용 매칭`, and do not count it again as separate independent support.
- Show `매칭 뉴스 없음` only when the deduplicated candidate evidence set is empty.
- Main `Top2` is a maximum, not a quota. A single-report row with no matched news, stored Toss baseline, or stock-flow evidence remains in the observation pool but is not forced into the main priority cohort.
- Compare report target revisions only with the same broker's earlier report. A date-level range comparison must be labeled as a date aggregate and must not be presented as every broker raising or lowering its target.
- Before the same-day 20:05 capture run, show the Toss 20:00 close price/flow as `저장 예정`; after that run window, distinguish a missing capture from an unavailable source. Never backfill that label with a KRX value.
- Indirect or market-context rows may add context but must not overturn direct-evidence direction by themselves.
- The same article is counted once per candidate/date by its stored evidence key. A later completed collection with no new match must keep already stored same-date direct evidence visible and expose its later collection time separately.
- Web-view and Telegram candidate summaries must use the same selected candidate codes and the same deduplicated evidence set. A date-wide run list must not replace a candidate-linked summary with unrelated or older empty runs.
- The top-two cohort is selected once for a response. Main-card news, a completed web-view collection response, and the matching market-briefing candidate lines must keep that same code order; a third candidate belongs in the broader `관찰` surface, not the top-two summary.
- Existing KRX `[12009]` flow is historical-only. Any historical flow detail must use the same stock-level rows and show each row date; current stored market flow comes from Toss.
- `Naver 거래대금 상위` overlap and a bounded top-two Naver quote are separate intraday references. A non-overlap result does not erase the candidate's price, change, turnover, market status, or checked/trade time.
- Telegram report briefs identify the report business date separately from the collection/briefing time. A Naver quote is labelled as a reference and shown only with a matching trade date; report opinions are explicitly attributed to the source report. In market-briefing candidate comparisons, a valid current same-date Toss quote takes precedence and suppresses the duplicate Naver lookup; Naver is the date-valid fallback when Toss has no current quote.
- Generic report summaries label their explicit date as `기준일`, and morning briefing sections say `대상일 리포트`; use `전일` only when the target is known to be the previous business day. Intraday reports show the latest saved `collected_at` as `최근 수집`; a per-stock Naver quote is omitted when its trade date differs from the report business date. Normalize offset timestamps to KST before date checks and display. Report/chart timestamps use compact KST date-time labels without seconds.
- Toss candle responses do not provide a candle-finality field. Keep the internal status `unknown` and say `봉 확정 상태 제공 안 됨`; do not call a bar unconfirmed or infer finality from its timestamp.
- The 08:20 morning report briefing and hourly `StockMonitor-Poll` report alerts are report-only. Do not attach market index, investor-flow, market-turnover, or broad Top20 sections to them; keep those sections in the independent 09:15 mood, 12:00 lunch, and 15:15 preclose market-briefing slots. A stock-specific price reference may remain beside its report only when its source and as-of time are explicit.
- Historical KRX exact/stale/missing describes the selected analysis date only; it is not current-market freshness or price direction.
- Historical KRX status must not replace a news label. When a completed collection has no direct or contextual match, say `매칭 뉴스 없음`; expose legacy KRX metadata only in its historical-analysis context.
- Intraday turnover/price confirms a time-bounded market reaction only when the candidate overlaps the fetched row and the display includes market status plus trade or checked time.
- A Toss 20:00 value is an end-of-day stored baseline. It is not a substitute for intraday confirmation or direct news evidence.
- Toss `configured`, current quote fetched, and 20:00 baseline stored are different states. Show `configured` only for credentials/live opt-in readiness, `current` only after that request returns a quote with its checked time, and the stored baseline only with its storage time.
- A target-price reach day is a retrospective result in a stored historical KRX window. Show the observed window and missing state; never present it as a promised outcome, probability, or future trading instruction.
- If the layers conflict or lack direct evidence, display `추가 확인` or `직접 근거 부족`; do not manufacture a stronger conclusion.

Time-series validation belongs after these layers are stored consistently across multiple dates. It should test whether a declared evidence state improves later observation outcomes versus the report-only baseline; it must not be used to retrofit a single-day label.

## Agent Review Checklist

When using subagents for parser, summary, notification, web-view, or DB work, include this instruction:

```text
Check docs/codex/data-governance.md before proposing or implementing changes.
Verify raw/source, parsed/storage, aggregate, and display semantics separately.
Call out any N/A/NULL/duplicate-display risk explicitly.
```

## Required Test Pattern

New changes touching data interpretation should include at least one of:

- parser test with `N/A`, `NA`, `NULL`, `NONE`, `-`, or blank input
- summary test where missing target/opinion does not affect range or dominant label
- formatter/web-view test where detail still exposes missing fields as `목표가 -` / `의견 없음`
- duplicate-display test or explicit assertion that summary/detail roles are separated


<!-- Merged from: docs/codex/data-governance.md -->
## Data Source Policy

## Purpose

This document fixes which source owns each data domain and how category names should be displayed.

Short rule:

- Naver owns research reports.
- Toss OpenAPI owns current and newly stored web-view market reference data.
- Existing KRX rows are retained for historical review only.
- Industry/theme labels are a separate taxonomy layer and must stay explicitly labeled.

Do not mix report collection semantics with market-data semantics.

## Runtime Read/Write Ownership

Python collection and operator commands remain the only SQLite writers. All 19 current Next.js public GET routes execute directly in Next: fourteen stored/default projections read through server-only Node `node:sqlite` services with `readOnly: true` and `PRAGMA query_only`, and five bounded Naver/Toss reference routes use fixed providers and server-derived symbols. They do not initialize schema or persist DTOs. The daily composer builds its nested stored projections inside one read transaction and preserves Python's recursive `null`-field omission contract. Backtest uses one read-only transaction and preserves Python's nullable notices and non-empty stored stock-code strings. Candidate assembly, stock detail, and rotation overlay also use one read transaction. Rotation ETF candidates use exact-date Toss rows and exclude KRX rows even when both sources have the same ETF/date. Main and Watch use the direct candidate reader, which is fixture- and route-parity checked against the Python selection contract; the nested candidate evidence in the direct daily DTO uses that same direct selection. `/api/priority-current-quotes` selects server-derived Top2 codes from a read-only transaction before calling the fixed Naver host. `/api/toss-priority-quotes`, `/api/toss-priority-daily-candles`, `/api/toss-market-context`, and `/api/priority-indicators` use fixed Toss read-only endpoints; credentials stay in the server process and never enter client props or public DTOs. The optional daily Naver market-top query performs a same-date eligibility check before its fixed provider call. Next validates dates, route-specific stock-code shapes, bounded limits, and the exact optional Naver query. Search market values include source and reference date; KRX metadata lookups are bounded to the selected date. The direct candidate reader preserves the existing order and does not add scoring, ranking, or recommendation behavior. Main Top2 live references require explicit user actions; the chart DTO follows the complete schemaVersion 1 allowlist and existing condition/provenance contract. Validate Node SQLite and WAL/concurrent-writer behavior against the Operations PC database before any cutover.

## Source Ownership

| Domain | Primary Source | Current Tables / DTOs | Policy |
| --- | --- | --- | --- |
| Research reports | Naver Research | `reports`, `daily_stock_summaries` | Keep Naver as the report source. |
| Report title, broker, target price, opinion | Naver Research | `reports`, summary/detail DTOs | Keep source facts from Naver; parse for aggregation, preserve detail. |
| Intraday new-report detection | Naver Research | `intraday_alert_batches`, `intraday_alert_batch_reports` | Keep Naver as the detection source. |
| Stock code search / name candidates | Selected-date report summaries, eligible stored Toss `stocks/all` cache, and date-bounded KRX metadata | `daily_stock_summaries`, `toss_stock_universe_cache`, `krx_stock_metadata`, Telegram and web-view stock lookup DTOs | Web search reads stored rows only. Preserve market source and reference date per result; do not call Toss or Naver autocomplete per query. |
| Stock price, close, change, volume, turnover | Toss OpenAPI | `stock_market_daily`, Toss current quote DTOs, stock detail DTOs | Toss current queries and stored market snapshots own new web-view values. Existing KRX rows remain historical review data and must not be relabeled as current Toss values. |
| Stock master, market, listing metadata | Toss `stocks/all` for fixed KR markets, cached by the 20:05 capture; date-bounded KRX metadata may fill stored search results | `toss_stock_universe_cache`, `stock_metadata`, `krx_stock_metadata`, provider metadata DTOs | Keep listing/search fields and security type separate from report taxonomy. Label KRX search values with source/date; never use later KRX rows for an earlier selected date or as current market data. |
| ETF daily reference | Toss OpenAPI | `etf_daily_snapshots`, `etf-trend` and rotation-overlay DTOs | Availability requires actual stored Toss ETF rows on the selected date. Rotation mappings exclude KRX rows, including when both sources have a row for the same ETF/date. A stock or index snapshot date alone must not imply ETF availability. |
| Market index reference | Toss OpenAPI | `web-view` Toss market context; `market_index_daily` | Toss KOSPI/KOSDAQ values and stored snapshots lead current display. Existing KRX rows are historical review only. |
| Investor flow | Toss OpenAPI | Toss market context; `stock_investor_flow_daily`, `market_investor_flow_daily` | Toss same-day values are provisional and retain their provider timestamp. Existing KRX flow rows may be shown only as explicitly labeled historical review data. |
| Intraday quote/turnover reference | Toss Securities OpenAPI current-price reference, Naver market-top overlap, and Naver top-two fallback quote | `web-view` top-2 priority DTOs and Toss baseline table when saved | Toss is the primary current-price reference for the server-derived top-two `우선 확인`; Naver top-two quotes run only when Toss is unavailable or incomplete. Naver market-top overlap remains a separate user-triggered turnover reference. These quote/turnover references do not affect candidate ordering, broker execution, or generic public trading recommendations. The exact Main Top2 price-condition projection is a separate, narrow exception governed above. |
| Industry / theme labels | Naver industry/theme pages plus operator-managed snapshots | `stock_metadata`, `stock_theme_memberships`, `category_master`, `category_membership_snapshots` | Keep as taxonomy data, not market reference data. Do not call it KRX-owned until a verified KRX taxonomy source exists. |

## Category Refreshability

Category catalog rows are not all refresh commands.

| Category Type | Refreshable Source | Non-Refreshable Source | Rule |
| --- | --- | --- | --- |
| `sector` / `업종` | `naver_industry`, `naver_upjong` | `naver_quote`, `operator`, custom labels | Batch refresh is allowed only after `refresh-industry CODE --dry-run` proves the key is a Naver upjong-compatible code. |
| `theme` / `테마` | enabled Naver theme catalog rows | disabled rows | Theme refresh can use enabled theme catalog rows, but still requires dry-run before confirmed batch execution. |

Do not treat a display label, current quote category, or manually entered grouping key as a source API key.

## Naming Rules

Use these names in user-facing Korean copy:

| User-Facing Name | Internal Name | Meaning | Notes |
| --- | --- | --- | --- |
| `업종` | `sector` | One representative industry-style grouping for a stock. | Prefer this over `섹터` in user-facing UI. |
| `테마` | `theme` | A many-to-many theme grouping. | A stock can belong to multiple themes. |
| `카테고리` | `category` | Generic umbrella for 업종 + 테마. | Use only when one UI/API handles both. |
| `시장 참고` | Stored Toss 20:00 context | Toss index/market flow/Top20 references lead current display. Existing KRX price, volume, turnover, ETF, and flow rows are historical review only; never current fallback. | Show source/capture freshness and label same-day Toss aggregate flow provisional. |
| `장중 참고` | approved intraday source | Bounded Toss top-two quote, market index/flow/Top20, Naver market-top overlap, and date-valid Naver quote fallback in Telegram briefings. | Must show source and as-of time. Market-top non-overlap is a scope result, not an absent-price result. It may affect observation priority only as observation support. |
| `리포트 요약` | Naver report summary | Report count, broker, target price, opinion summary. | Keep separate from market-source ownership. |

Avoid these in user-facing copy unless explaining internals:

| Avoid | Use Instead | Reason |
| --- | --- | --- |
| `섹터` | `업종` | Korean UI should use one concise label. |
| `sector/theme` | `업종/테마` | English internal keys should not leak into the user page. |
| `분류` alone | `업종`, `테마`, or `카테고리` | Too vague for click targets and table headings. |
| `KRX 업종/테마` | `업종/테마 기준` with source note | Current category labels are not KRX-owned. |

## Display Labels

Keep report evidence and current stored market context as separate layers. Current market cards use stored Toss references; historical KRX rows are shown only on explicitly historical review paths.

| Surface | Label Pattern |
| --- | --- |
| Daily report rows | `리포트 요약` |
| Current market/detail | `Toss 20:00 시장 참고` with source and capture time |
| Historical KRX analysis | `KRX 과거 참고` with the selected date |
| Investor flow | `수급 참고`; distinguish Toss current stored flow from historical KRX samples |
| Missing current source | Explicit missing/stale state; never substitute a KRX historical row |
| Category rows | `업종 요약`, `테마 요약`, `업종/테마 상세` |

## Current Source Direction

The historical plan to move current market references to KRX is superseded. Stored Toss 20:00 snapshots own current web-view market, ETF, and flow references. Existing KRX rows remain historical analysis/recovery data and are not a current fallback or scheduled refresh source. Current capture operations are documented in [market-data-runbook.md](market-data-runbook.md).

## Guardrails

- Keep Naver report facts, stored Toss market snapshots, and historical KRX rows in separate source layers.
- Do not relabel historical KRX or Naver reference values as current Toss snapshots.
- Core web-view data reads stored Naver/Toss rows. Bounded GET-only Top2 quote, latest-date market-context, and daily-candle endpoints may request Toss upstream; the Top2 quote path may use a bounded Naver fallback. The Naver market-top overlap is a separate user-triggered GET. These requests do not persist data, re-rank candidates, send Telegram, schedule work, or access account/order APIs. Capture and other persistence remain in explicit scheduled/operator paths.
- Preserve missing numeric markers and source-specific timestamps; do not turn missing values into zero or success.
- Do not expose public numeric scoring, investment grades, generic trading calls, broker execution, or order routing. The exact separate Main Top2 all-confirmation price-condition statuses approved 2026-10-09 and clarified 2026-10-10 are the sole chart-derived public exception, governed by the contract above.
- Keep operator-only diagnostics off the friend-facing web-view.
- Broader future operator decision support requires its own source, audit, permission, and safety contract; this does not expand the narrow public exception above.
## Historical KRX Boundary

The 2026 KRX rebaseline/backfill plans are superseded as current-source guidance. Existing KRX market and investor-flow rows remain available for past-date analysis; normal KRX scheduled refresh has been removed, and KRX must not fill missing current Toss values.

- Current capture operations: [market-data-runbook.md](market-data-runbook.md).
- Current scheduler registration: [mini-pc-runbook.md](mini-pc-runbook.md).
- Historical execution evidence: [history.md](history.md).
- Category snapshots remain source-dated; do not copy present-day category mappings into historical dates.

Any new KRX data repair/import requires a separately scoped and approved operation. Do not recreate scheduled KRX ingestion from this historical record.

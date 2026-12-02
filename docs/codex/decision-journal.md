# Decision Journal

Decision Journal v0 read-only JSON contract.

## Candidate Lifecycle V1 development preview

The existing selector owns the Main Top2. The separate lifecycle panel starts an observation at the first recorded Top2 selection for a stock and follows it through the verified exchange sessions. Consecutive selection and reappearance after exclusion continue the same observation. A later selection starts a new observation after an explicit closure. Gaps in candidate, report, or collection data leave the episode open and are shown with the date they affect.

The comparison retains each broker's latest dated target, including a target from before the stock's most recent prior report date. A late receipt for an older report does not replace a newer dated target. New adverse evidence requires a direct, independent caution item and uses the article identity across collection runs.

The preview separates three decisions. `selection_status` describes Top2 membership, `evidence_changes` records observed facts such as a comparable broker-target change, and `lifecycle` describes the tracked observation. A broker target increase or decrease describes that report's revision. Opposite revisions become `TARGET_CONFLICT`. Membership and lifecycle do not establish a change in the underlying evidence.

Main shows the starting date, a concise interpretation of the selection and evidence change, and the observation status. Watch exposes dated checkpoints and links to stored stock detail. A missing current population row, missing inputs, incomplete or failed collection, noncomparable decision policies, and an unexplained exclusion remain distinct. Legacy records without collection metadata show the status as unknown. `RECONSTRUCTED` identifies a replay of later-stored data. Stock-detail target observations use the [Phase 3A contract](candidate-evidence.md#phase-3a--target-outcome-contract-v1). A crossing in stored prices with unresolved source semantics is provisional.

### Development decision ledger v1

The existing Decision Journal uses the selector's explicit `selected` membership. Its `rank` remains presentation order and its candidate limit remains a dry-run display limit. The private v1 capture reads the full coded population, counts excluded missing codes, preserves the actual initial Top2, and stores the independent eligible order and exact close reassessment. It retains the source receipt times, report references and comparable broker targets, reasons, unavailable evidence, and the exact private ordering tuple. Initial and close records have different phase keys. Stock issue codes can be present in the ledger without a stock detail link when the public detail route does not support that code.

The ledger is a directory of content-addressed JSON records separate from SQLite. It seals inputs and results with distinct SHA-256 hashes and verifies them on read. Writes are exclusive and idempotent. New JSON records carry the capture outcome and completeness of reports, news, Toss price, Toss flow, and the close snapshot. They retain the existing keys `phase` for decision phase and `policy_version` for selection policy version. The reader retains compatibility with the original JSON records. `CAPTURED` records preserve a selector evaluation on the same KST business date. The committed event time and evidence cutoff are recorded with the selector revision. Historical rebuilds use `RECONSTRUCTED` and leave the original `decision_as_of` unavailable. Legacy report timestamps without an offset stay unknown in a replay while the report business date remains available. The reader prefers a captured decision over a reconstruction. Internal sort inputs and private source identifiers stay in the ledger.

### Collection completion

| Phase | Committed evidence | Record |
| --- | --- | --- |
| INITIAL | `poll/candidate-decision-ready` follows the current Poll's report insert, same-day summary rebuild, and candidate-news step. It links to the corresponding `poll/manual-poll` result and its parse-error count. | Freeze the first valid candidate set and ordered Top2 with available receipt times and coverage. |
| CLOSE | `candidate-decision/capture-ready` follows the linked `toss-market-context/capture` completion or partial completion and records the after-close news state. See the [market-data runbook](market-data-runbook.md#read-scheduler-and-capture-status-separately). | Freeze the available close reassessment, record completed or partial coverage, and compare with the frozen INITIAL when it exists. |

The clock defines a collection window. The capture uses committed receipts and a SQLite read transaction that includes the WAL. Receipts after the decision cutoff are outside its inputs. Toss candidate rows use the receipt times of their ranking, quote or per-symbol investor-flow responses. Existing operation-event details retain the provider clock separately, with null for an unknown source timestamp. The independent baseline collector records the same distinction in `baseline_field_receipts`.

For INITIAL and CLOSE, the producer holds a SQLite write reservation while the read-only selector fingerprints its readiness snapshot, then commits that fingerprint and cutoff in the same readiness event. The synchronous proof helper has a 15-second timeout. The Node worker recomputes the fingerprint from the same cutoff and selector revision and verifies it against the committed proof. New decisions retain it in `initial_input_sha256` or `close_input_sha256`. An unbound readiness event or an input mismatch fails before publication. The decision's `captured_at` records the producer snapshot time. The attempt receipt records worker time. An INITIAL proof failure releases the reservation and records a failed readiness event separately from the Poll result.

The CLOSE proof records which INITIAL decision was available at readiness. An INITIAL that publishes later leaves that comparison reference unchanged. The proof links the Toss event's per-symbol market price, turnover, baseline and investor flows. Source and receipt time belong to each recorded field. An explicitly missing field cannot be filled with an earlier attempt's value.

Automatic capture only accepts dates in the verified trading calendar through 2026 and honors configured extra closures. A direct attempt for 2027 records a calendar block until that calendar is approved.

A verified selection can contain zero, one, or two stocks. An empty set of saved summaries requires positive confirmation from the report source. CLOSE requires committed candidate coverage to record an empty reassessment. If there are no summaries, it also needs an earlier verified INITIAL for the same session. If a candidate decision cannot be calculated, the attempt records a failure and leaves the phase without a decision.

For the DESK collector, opt in with `STOCK_MONITOR_CANDIDATE_LIFECYCLE_CAPTURE=1` and set `STOCK_MONITOR_CANDIDATE_TRACKING_LEDGER` to its private ledger root. The scheduled entry points launch Node asynchronously. The scheduler exit code describes the producer. Correlate its committed readiness event ID with these files under `.attempts/<date>/<phase>/`.

| Evidence | Meaning |
| --- | --- |
| `<event-id>.dispatch.json` | Python records `REQUESTED` before launch, then `SPAWNED` with the PID or `LAUNCH_FAILED`. A missing receipt or a remaining `REQUESTED` leaves dispatch unconfirmed. Check producer stderr when the ledger directory is inaccessible. |
| `<event-id>.log` | The Node entry marker confirms the runner reached its entry point. The log also records startup, lock acquisition and other errors printed by Node. |
| `<event-id>.json` | `RUNNING` means the worker acquired its phase lock. `COMPLETE` or `PARTIAL` references a published decision. `SKIPPED_ALREADY_CAPTURED` references the earlier phase decision and records that this event wrote no new decision. `FAILED` and `BLOCKED_CALENDAR` explain why the attempt did not publish. A remaining `RUNNING` makes the outcome uncertain until the ledger or process is checked. New INITIAL receipts retain `started_at` and record `completed_at` on a terminal status. |

The validated ledger record is the source of captured facts. The phase lock is released when the worker exits. A retry recognizes a previous unfinished attempt and can reconcile a valid decision already written for the same event, including after midnight. Temporary file cleanup or a final attempt-receipt write failure after publication is reported in the worker log. A valid published decision retains its outcome. A retry that needs to create a decision still requires the original verified KST session, a valid producer event and matching evidence. When later writes make the original inputs unavailable, preserve the failed receipt and use a labeled reconstruction for analysis.

### Read-only replay

Use a development SQLite snapshot with no outstanding WAL. Build the existing Next app before starting its dedicated loopback preview.

```powershell
Push-Location web
npm run build
Pop-Location
$env:STOCK_MONITOR_CANDIDATE_TRACKING_LEDGER = 'C:\path\to\development-ledger'
$env:STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW_PORT = '3011'
node web/scripts/preview-candidate-tracking.mjs 'C:\path\to\development-snapshot.db'
```

Open the loopback URL printed by the runner and select a date on its existing Main or Watch page. The dedicated preview permits stored GET and HEAD routes only. It rejects provider lookups and chart monitor control. End the preview process to close the local listener.

The capture runner is `web/scripts/capture-candidate-decision.mjs`. Run it with Node's `react-server` condition and `--experimental-strip-types`. Its `--db`, `--ledger`, `--date`, and `--phase` arguments identify the source and destination. The default mode writes a `RECONSTRUCTED` replay. To retry a committed DESK event, use `--record --require-event --event-id ID` with its original date and phase. The runner validates the source and readiness events, opens a WAL-aware read-only transaction, and serializes publishing per date and phase outside the source database.

For an explicit closure on a verified session, use `--record --phase CLOSE --close-observation CODE --closure-reason TEXT`. The standalone closure record is separate from INITIAL or CLOSE candidate selection. It preserves the operator-received time and works on a date without a candidate decision.

The capture process needs write access to the ledger root and the preview needs read access. Provision a private local NTFS directory whose ACL grants access to the collector, reader and backup identity as needed. Keep the reader account read-only when deploying with separate identities. Pause writers during a paired backup of the ledger and a consistent SQLite snapshot. Restore into a private location and verify decisions and closures with the timeline reader before use. Keep the ledger with its originating database because event IDs are database-local. Preserve each tracked observation's starting decision and its recorded closure when applying a retention policy.

This is a DESK development preview. Operational placement, backup and retention, account permissions, capture timing, and scheduler integration require separate approval and operational verification. SQLite stays at schema 13.

## Included sections
- Decision Journal v0 JSON Contract

<!-- Merged from: docs/codex/decision-journal.md -->
## Decision Journal v0 JSON Contract

## Purpose

Decision Journal v0 records why the stored web-view candidate pool produced its current Top2 order.

It is a decision journal, not a stock recommendation system. Its job is to preserve what was known, what was missing, whether the Top2 boundary was clear, and which later outcome rows should be linked when a real persisted journal exists.

## Non-Goals

- No public score, rating, recommendation, buy/sell wording, target return, or broker execution path.
- No live fetch.
- No DB write.
- No `decision_journal_*` table until a separate migration is approved.
- No raw HTML, raw news body, secrets, operator diagnostics, or hidden scoring output.
- No change to existing web-view ordering from this dry-run contract alone.

## Dry-Run Rules

`decision-journal-dry-run` is read-only.

Required top-level invariants:

| Field | Value |
| --- | --- |
| `surface` | `decision-journal-v0` |
| `read_only` | `true` |
| `writes_db` | `false` |
| `live_fetch` | `false` |
| `scoring` | `false` |
| `recommendation` | `false` |

`--recent-business-days N` returns a read-only batch wrapper with `surface=decision-journal-v0-batch` and a `runs` array of normal `decision-journal-v0` payloads. The wrapper is validation output only. Persist v1 should store the per-date payloads, not the batch wrapper.

## Selection-Level Fields

| Field | Meaning | Persist v1 |
| --- | --- | --- |
| `algorithm_version` | Builder/version that created the dry-run payload. | persist |
| `business_date` | Candidate pool business date. | persist |
| `generated_at` | Dry-run generation timestamp. | persist |
| `candidate_limit` | Requested pool limit. | dry-run only |
| `candidate_pool_size` | Number of frozen candidates returned. | derive on read |
| `selected_top_n` | Number selected for TopN review, currently max 2. | persist |
| `tie_break_policy_version` | Version of explainability/tie-break metadata policy. | persist |
| `explainability_status` | Whether the Top2 boundary is clear, tied, weak, or not explainable. | persist |
| `explainability_notes` | Human-readable notes for `explainability_status`. | persist |
| `tie_break_applied` | `true` when the Top2 boundary needed a secondary tie-break. | derive on read |
| `fallback_reason` | Non-meaningful fallback reason at the Top2 boundary, or `null`. | derive on read |
| `data_completeness_status` | Whether the stored evidence is complete enough to interpret the decision. | persist |
| `data_completeness_notes` | Human-readable missing/freshness notes. | persist |
| `source_freshness` | Stored source freshness context. | persist compact summary |
| `sort_tuple_source` | Source builder for the frozen sort tuple. | persist |
| `field_coverage` | Dry-run readiness notes for future persistence. | dry-run only |

## Candidate-Level Fields

| Field | Meaning | Persist v1 |
| --- | --- | --- |
| `rank` | Candidate rank in the frozen pool. | persist |
| `stock_code` | Six-digit stock code. | persist |
| `stock_name` | Display name at selection time. | persist |
| `selected` | Whether the row was inside selected TopN. | persist |
| `observation_priority` | Stored public-safe observation priority label. | persist |
| `why_notable` | Public-safe reasons visible at selection time. | persist |
| `missing_information` | Public-safe missing evidence visible at selection time. | persist |
| `reference_notes` | Public-safe stored reference notes. | persist |
| `sort_tuple` | Frozen ordering tuple from the current builder. | persist |
| `report_count` | Stored report count. | persist |
| `broker_count` | Stored broker breadth. | persist |
| `turnover` | Stored KRX turnover reference, nullable. | persist |
| `krx_freshness` | KRX row freshness against `business_date`. | derive on write, persist value |
| `krx_exact_available` | Whether exact-date KRX exists. | derive on read |
| `investor_flow_freshness` | Stored stock-level flow freshness. | derive on write, persist value |
| `flow_freshness` | Alias for investor-flow freshness for journal readability. | derive on read |
| `news_freshness` | News evidence freshness. | derive on write, persist value |
| `news_direct_count` | Direct news match count. | persist |
| `news_collected_at` | News observation collection timestamp, nullable. | persist |
| `target_revision_available` | Whether target revision evidence exists. | derive on read |
| `price_reference_time` | Stored price/reference timestamp or date, nullable. | persist |
| `data_completeness_flags` | Candidate-level missing/freshness flags. | derive on read |
| `decision_explanation` | Human-readable explanation separated from machine features. | persist |
| `tie_group` | Group label for candidates sharing the meaningful tuple. | derive on read |
| `tie_break_reason` | Explainable feature that separated tied candidates, or `none`. | derive on read |
| `fallback_reason` | Non-meaningful deterministic fallback, or `null`. | derive on read |
| `comparable_to_rank_above` | Whether rank above shares the meaningful tuple. | derive on read |
| `comparable_to_rank_below` | Whether rank below shares the meaningful tuple. | derive on read |
| `rank_reason` | Human-readable rank boundary note. | derive on read |

## Field Semantics

### `explainability_status`

Allowed values:

| Value | Meaning |
| --- | --- |
| `clear` | Top2 separates on meaningful stored features. |
| `near_tie` | Top2 boundary shares the meaningful tuple with rank 3 or nearby candidates. |
| `weak` | A candidate can be ordered, but freshness or evidence gaps reduce confidence. |
| `insufficient_data` | Stored evidence is too weak to justify the Top2 boundary. |

### `data_completeness_status`

Allowed values:

| Value | Meaning |
| --- | --- |
| `complete` | Required v0 stored references are present. |
| `partial` | Core references exist, but the Top2 boundary still needs tie-break metadata. |
| `weak` | Important references are missing or stale. |
| `insufficient` | Evidence gaps make the decision weak enough that the system must say so. |

### `tie_break_reason`

This is for explainable feature-based separation only.

Allowed values:

| Value | Meaning |
| --- | --- |
| `meaningful_tuple` | Meaningful tuple separates the candidate without a secondary tie-break. |
| `report_count` | Report count separates tied candidates. |
| `broker_count` | Broker breadth separates tied candidates. |
| `turnover` | Stored KRX turnover separates tied candidates. |
| `news_direct_count` | Direct news evidence separates tied candidates. |
| `freshness` | Freshness separates tied candidates. |
| `target_revision` | Target revision direction/availability separates tied candidates. |
| `none` | No explainable feature separated the tie. |

### `fallback_reason`

This is only for non-meaningful deterministic fallback. Explainable features such as `turnover`, `report_count`, `broker_count`, `news_direct_count`, target revision, or freshness must not appear here.

Allowed values:

| Value | Meaning |
| --- | --- |
| `null` | No non-meaningful fallback was used. |
| `deterministic_order` | Stable deterministic fallback was needed. |
| `stock_code` | Stock-code fallback was used. |
| `input_order` | Input order fallback was used. |

## Example JSON

```json
{
  "surface": "decision-journal-v0",
  "read_only": true,
  "writes_db": false,
  "live_fetch": false,
  "scoring": false,
  "recommendation": false,
  "business_date": "2026-06-30",
  "selected_top_n": 2,
  "tie_break_policy_version": "decision-journal-tie-break-v0",
  "explainability_status": "near_tie",
  "tie_break_applied": true,
  "fallback_reason": null,
  "data_completeness_status": "partial",
  "candidates": [
    {
      "rank": 2,
      "stock_code": "005930",
      "selected": true,
      "tie_group": "tie:2-4",
      "tie_break_reason": "turnover",
      "fallback_reason": null,
      "data_completeness_flags": ["missing_news"]
    }
  ]
}
```

## DB Migration Preconditions

Before a v1 migration:

1. Confirm this JSON contract against at least 10 business dates.
2. Freeze `tie_break_policy_version`.
3. Decide whether `sort_tuple` is stored as JSON text or normalized columns.
4. Add outcome linkage design for D+1/D+5/D+20 before storing outcome rows.
5. Add rollback plan that drops only `decision_journal_*` tables and leaves web-view data untouched.
6. Add tests proving dry-run and persisted journal payloads agree for the same stored source data.

## Do Not Store

- Raw HTML.
- Raw news body.
- Hidden scoring weights or draft scores.
- Buy/sell/recommendation labels.
- Public numeric score or investment grade.
- Operator diagnostics not needed to explain the decision.
- Secrets, cookies, tokens, account data, or broker/order state.

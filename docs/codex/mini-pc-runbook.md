# Mini PC Runbook

Migration, restore, scheduler handoff, and weekly main-PC sync.

## Included sections
- Mini PC Migration Handoff
- Next V1 Operations-PC Initial Check and Acceptance Guide
- Weekly Mini PC Sync Guide
- Weekly Mini PC Sync Prompt

<!-- Merged from: docs/codex/mini-pc-runbook.md -->
## Mini PC Migration Handoff

## Purpose

This is the handoff for moving `02.Stock_Moniter` from the original desktop to an always-on Windows mini PC, plus the current post-restore operating checklist for the mini PC.

Use this as the migration checklist before copying the project, registering scheduler tasks, or exposing the friend-facing page. After restore, use it as the canonical checklist for validating scheduler evidence and external `web-view` readiness.

## Scope

Project folder:

```text
{PROJECT_ROOT}
```

Do not infer state from sibling folders.
The new Codex session on the mini PC should start from this project folder and read:

1. `AGENTS.md`
2. `docs/codex/documentation-index.md`
3. `docs/codex/operating-guide.md`
4. `docs/codex/surface-guide.md`
5. `docs/codex/market-data-runbook.md`
6. `CHANGELOG.md`
7. this file

## Migration Readiness Snapshot

### Source safety changes awaiting operational validation (2026-11-15)

- `create_migration_archive.ps1` resolves the DB using `RuntimeConfig` (`.env` plus environment precedence), including custom relative/external paths. It excludes the selected live DB, SQLite sidecars, and active delivery-lock files, creates a read-only SQLite backup at the portable archive member `data/stock_monitor.db`, and verifies integrity and foreign keys both before and after compression. Validation failure preserves the previous ZIP/checksum. A persistent per-destination publication lock protects concurrent publishers; a contending publisher fails before changing the existing pair. `-SkipPreflight` does not bypass snapshot verification. The source configuration is not rewritten for the destination machine.
- `verify_migration_archive.ps1` verifies the actual SQLite member and refuses live `.db`/`.sqlite`/`.sqlite3` WAL, SHM, and journal files anywhere in the ZIP. It uses the current checkout's helper; a valid older archive need not contain that helper to be checked.
- Scheduler verification checks the documented default profile's enabled state, weekdays, times, and repetition, including equivalent hourly trigger representations. Custom registration times are not certified by this default verifier. Principal, logon type, and run level are displayed; an expected task-account policy still needs operator confirmation. These checks do not establish the actual task state until the operator runs them on the target.
- Automatic CLI runs outside `DEFAULT_MARKET_HOLIDAY_COVERAGE_YEARS` stop with `market_calendar_unsupported_year`. Current built-in coverage is 2024–2026, not a claim that every historical date was newly re-audited. The 2024-10-01 temporary closure was corrected using [Eurex's official KRX closure notice](https://www.eurex.com/ex-en/find/circulars/circular-4110148). The [government 2027 calendar announcement](https://www.kasa.go.kr/prog/plcyBrf/brief/kor/sub01_01_04/view.do?plcyBrfNo=431) is not treated as approval of a complete KRX trading calendar. Review/add the full exchange calendar and coverage year before enabling 2027 automatic operation; extra environment holiday dates alone do not enable it.

Calendar review on 2026-12-02 found the [KRX annual calendar lookup](https://open.krx.co.kr/contents/MKD/01/0110/01100301/MKD01100301.jsp) listing years through 2026 and no official 2027 annual market calendar or first-session hours notice. KRX's 2026 [year-end disclosure notice](https://kind.krx.co.kr/external/dst/notice/11637/%5B%ED%95%9C%EA%B5%AD%EA%B1%B0%EB%9E%98%EC%86%8C%5D%202026%EB%85%84%20%EC%98%AC%EB%B9%BC%EB%AF%B8%EA%B3%B5%EC%8B%9C%20%EC%95%88%EB%82%B4.pdf#page=1) identifies the New Year closure as 2026-12-31 through 2027-01-03 and Jan 4 as the first trading day after that closure. This establishes the year-boundary closure and next session only. It does not establish the rest of 2027 or its opening hour. KRX's [market rules](https://regulation.krx.co.kr/contents/RGL/03/03010100/RGL03010100T1.jsp) include exchange-designated closures in addition to statutory holidays, so the government calendar cannot establish all KRX sessions. KRX's [2025 opening notice](https://kind.krx.co.kr/external/2024/12/17/000106/20241217000237/99303.htm) moved the first regular session to 10:00 KST. Keep 2027 blocked until its full exchange calendar and any opening-time exception are verified. `STOCK_MONITOR_HOLIDAYS` can add a known closure but cannot approve a year.

Only development fixtures were exercised for these changes. No operating DB was opened or migrated, no Task Scheduler task was queried or changed, and no real message was sent. Stop older producers before a separately authorized rollout; review the [delivery recovery contract](data-governance.md#notification-delivery-recovery) before explicitly retrying ambiguous work.

Current snapshot as of `2026-05-17 17:02 KST`:

| Area | State | Migration note |
| --- | --- | --- |
| Core app | Runnable local Python MVP restored on the mini PC | Keep working inside this project folder and reinstall dependencies only if the venv is rebuilt. |
| DB | SQLite production DB lives under `data/stock_monitor.db` | Restored on the mini PC; keep backing up before KRX/data-changing work. |
| Latest verified backup | `data/backups/stock_monitor_{timestamp}_{tag}.db` | Created after the successful guarded `2026-05-15` KRX Open API retry and restore-smoked successfully. Create another fresh backup before future data-changing work. |
| Latest verified dry-run archive | `data/Stock_Moniter_migration_dryrun.zip` plus sidecar `data/Stock_Moniter_migration_dryrun.zip.sha256` | Verify the current sidecar with `verify_migration_archive.ps1`; do not pin the hash inside this file because the archive includes this document. The archive excludes `.env`, `data/access_code.json`, backups, generated archives, caches, logs, and experimental venvs. Recreate it after more data/code changes before the actual copy. |
| KRX Open API latest snapshot | Stored through `2026-05-15`; `krx-baseline-analysis` reports `missing_daily_snapshots=0` | The previous latest-date empty-row blocker was cleared by the backed-up `2026-05-17 08:17 KST` retry. |
| KRX Data Marketplace flow | Narrow automatic `[12009]` anchor-day mentioned-stock 31-day path exists | In normal live operation the anchor is the current business day; after restore or prefilled report ingestion, anchor to the latest report-mentioned business date. Broad all-stock/top-ranking scheduled ingest remains forbidden without separate approval. |
| Scheduler registration | Six default mini-PC tasks are registered/enabled, including hourly `StockMonitor-WebViewHourlyRestart` for the loopback web-view target | Elevated local `verify_task_scheduler_registration.ps1` passed after registration; `StockMonitor-Shutdown` is intentionally absent for always-on operation. Non-elevated shells may still show Task Scheduler `access_denied`. |
| External sharing | Cloudflare provider smoke passed for `https://web-view.example.invalid` | The `2026-05-17 17:46 KST` post-provider verification recorded success after checking `13` HTTP routes and `5` public JSON routes. `/health` returned `200`; unauthenticated user routes returned `401`; write/control routes stayed blocked with `405` or gated responses. Share only `web-view`, never `admin-gui`; keep the provider target on `{LOCAL_WEB_VIEW_TARGET}` and keep the access-code/allow-list gate enabled. |

## Current Operating Contract

This table is the current scheduler contract. Later KRX-specific procedures in this document are retained for historical recovery/reference only; they are not registered during normal operation.

| Task | Contract |
| --- | --- |
| `StockMonitor-Notify` | `08:20` KST on Korean business days. Runtime guard allows production send only from `08:00` to `08:30` unless `--allow-late` is explicit. |
| `StockMonitor-Poll` | Collects every 30 minutes from `08:30` to `16:30` KST. Report-only Telegram briefings send at `08:30`, then hourly from `09:30` through `15:30` only when current-day report batches exist. Their header shows report business date and latest actual `collected_at` in KST. They do not include market index, investor flow, turnover rankings, or broad market summaries. Empty slots do not send repetitive `0건` messages. Prior-date pending batches remain for operator recovery and are never included in today's briefing. The `16:00` and `16:30` polls collect without Telegram delivery. Market-flow context belongs to the separate mood/lunch/preclose briefing tasks. |
| `StockMonitor-MarketBriefingMood` / `Lunch` / `Preclose` | Independent report-count market-briefing slots at `09:15` / `12:00` / `15:15` KST. Scheduled live sends require `market_briefing_phone_review_accepted=true` and manual Telegram review sends on at least three distinct business dates; this counts matching review records across the full delivery history, not the most recent 200 unrelated deliveries. A scheduler result of `0` can mean the slot was skipped by a guard; confirm a sent delivery record. |
| `StockMonitor-TossCloseSnapshot` | `20:05` KST on Korean business days; captures the `20:00` integrated-market close baseline, Top20 market context, and fixed-market Toss listing cache used by stored lookups. Check the [capture operation event](market-data-runbook.md#read-scheduler-and-capture-status-separately) for coverage even when the task result is `0`. Requires the current DB schema. |
| `StockMonitor-TelegramCommands` | Hidden worker starts at `08:00`, checks Telegram commands every 1 minute, exits at `16:30`, and skips market holidays/no-run dates. During `09:00~15:30`, it also checks the official KIND `서킷브레이커/사이드카` market-action category and sends one operator alert per official acceptance number. |
| `StockMonitor-WebViewHourlyRestart` | Hourly ensure, default first run `00:05`, for the Next read-only loopback web-view on `127.0.0.1:8780`; starts it only when the port is free and leaves a healthy instance running. |
| `StockMonitor-Shutdown` | Desktop-validation only. It is not registered by the mini-PC scheduler wrapper and should remain absent during always-on operation. |

External `web-view` runtime note:

- The existing Cloudflare target remains `http://127.0.0.1:8780`; this port now serves the Next read-only web-view.
- `scripts/start_next_web_view.ps1 -Port 8780` is the foreground Next runner. `scripts/ensure_next_web_view.ps1 -Port 8780` safely starts it only when 8780 is free and otherwise verifies the project's Next identity and health marker without stopping the listener.
- `StockMonitor-WebViewHourlyRestart` runs the Next ensure helper hourly. Its trigger, principal, and other scheduled tasks remain unchanged.
- `scripts/create_web_view_startup_shortcut.ps1` sets a logon fallback to the same Next ensure helper; it must not point to `admin-gui` or Python web-view.
- On this mini PC, the Startup shortcut was created at `2026-05-17 18:00 KST`, and a follow-up external smoke for `https://web-view.example.invalid` returned issue count `0`.

### Next.js Operations Web View

Next.js 16.4.5 declares Node `>=20.9.0`, but this app opens SQLite with `node:sqlite` `DatabaseSync` options `readOnly` and `timeout`, so its effective runtime minimum is Node `v22.16.0`. The last recorded Operations-PC runtime (`v24.22.1` on 2026-10-22) meets that minimum, but is historical evidence only. Recheck `node --version` using the same account and PATH as the web-view task before rollout.

The Next.js web-view under `web/` replaced the Python web-view listener on `127.0.0.1:8780` on 2026-10-20. The existing tunnel target is unchanged. Python collection, SQLite writes, scheduler jobs, Telegram, `admin-gui`, and `operator-review` remain on their existing paths. All public GET route handlers run directly in Next. Stored projections use Node `node:sqlite` with `readOnly` and `query_only`; bounded Naver/Toss references use fixed endpoints and server-derived symbols. The daily API's optional Naver market-top query runs only when the stored same-date eligibility permits it. The rotation API uses exact-date Toss ETF rows; `/assets/cycle.jpg` serves only the fixed project image. The startup script passes the resolved DB, calendar, rotation-coordinate path, and eligible Toss settings to the Next server process only; secrets are not placed in browser code, command-line arguments, API responses, or logs. Next has no access-code or login routes by design. The 2026-10-20 cutover used build `MRZVh9lSv3ga1TRq2_7js`; external provider smoke was not run because the public hostname was unavailable in this workspace.

The developer-PC notes from the 2026-10-12 preview used Node `v24.15.0` and npm `11.13.0`; this is not verification of the N100 runtime. Recheck the installed runtime after the move. From the project root `<OPERATIONS_PROJECT_ROOT>` in PowerShell:

```powershell
Push-Location .\web
node --version
npm run build
Pop-Location
.\scripts\start_next_web_view.ps1 -Status
.\scripts\start_next_web_view.ps1 -Port 8780
.\scripts\ensure_next_web_view.ps1 -Port 8780
```

`scripts/start_next_web_view.ps1 -Port 8780` starts the loopback service in the foreground and rejects a conflicting listener without killing it or selecting another port. `-Status -Port 8780` reports stopped or confirms the project process, `/health`, and Main response. If Windows hides the listener PID, the launcher also requires the project Next command and `x-stock-monitor-service: next-web-view` marker. The hourly task and Startup shortcut use `scripts/ensure_next_web_view.ps1 -Port 8780`; it leaves a healthy Next process alone, starts only on a free port, and leaves an unverified listener untouched. The launcher passes the resolved `STOCK_MONITOR_DB_PATH`, timezone, holidays, and rotation-coordinate path to Next. When eligible Toss live reads are enabled, it passes credentials only to the server process environment and removes added variables when it exits; it does not print `.env` contents or place credentials in command-line arguments.

Both Next package scripts bind Next.js to `127.0.0.1`. The Next server writes to ignored `logs/next-web-view.log`. Stop only a confirmed project Next process; never use the Python `scripts/restart_web_view.ps1` against port 8780 because it force-stops any listener and starts Python. The app-level access-code is intentionally absent from Next. External Cloudflare Access/allow-list status is a separate provider setting and was not verified in the 2026-10-20 cutover.

### Next V1 Operations-PC Acceptance Guide

**Cutover record (2026-10-20):** Next moved to `127.0.0.1:8780`. Prior 10/19 and 10/20 stored-route DTO/provenance comparisons matched 28/28; their timing remains supplemental because the DB mtime advanced during the run. The 10/20 Poll returned result `0` after a cache-miss read overlapped it. That cutover source passed `npm test` 155/155, typecheck, and build; build ID `MRZVh9lSv3ga1TRq2_7js` served on 8780. Health, Main, archive, and local Chart Lab returned 200. A local request with simulated non-loopback `Host` and `x-forwarded-host` returned 404 for the Chart Lab page and 403 for its monitor API; the actual tunnel host was not tested. The application has no access-code routes by design. External provider smoke was not run because the public hostname was unavailable; no Cloudflare setting was changed.

**Previous main refresh before the Chart Lab alert sync (2026-10-22):** code commit `273fcfb8bdecdd4e49747df7742d5dc172a9dea1` passed `npm test` 162/162 with the project `.venv` (Python 3.12.14), `npm run typecheck`, and `npm run build` on Node 24.22.1 LTS / npm 11.19.1. The Node ZIP checksum matched the official release checksum. Build ID `TevSlKw7tmZyOVLz8JPf0` was serving on 8780 at that check; `/health` (`x-stock-monitor-service: next-web-view`), Main, and `/api/archive?limit=1` returned 200. `/` rendered latest Main in the same response without the old 307 redirect; its latest-date lookup was limited to one archive date. External before/after timings are recorded in [Operations performance observation](operations-performance-observation.md). The user PATH preferred Node 24; Node 22.21.1 remained installed for rollback. This is a historical snapshot, not the current process or post-sync acceptance state.

**Development source handoff (2026-10-22):** the next `main` sync includes the Chart Lab report-focus alert path, Chart Explorer updates, Telegram delivery safety, and the third-pass Telegram date/time/Toss-priority copy review. Development verification passed: Python `pytest` 1,278; web `npm test` 173/173, `npm run typecheck`, and `npm run build`; `compileall` and `git diff --check`. Python-backed web fixtures require the project `.venv\Scripts` at the front of `PATH`. These are development-PC results only. Operations-PC DB migration, WAL concurrency, live Toss access, Next restart/recovery, and Telegram delivery have not been tested in this sync.

Use this as the first-check reference for every new Next V1 session on the Operations PC. The prompt below directs the session to read this section before inspecting the DB or starting a service.

#### Operations-PC Initial Check Prompt

```text
Work only in <OPERATIONS_PROJECT_ROOT> on the Intel N100 Windows Operations PC.

Before testing, read AGENTS.md, docs/codex/documentation-index.md,
docs/codex/operating-guide.md, docs/codex/surface-guide.md,
docs/codex/data-governance.md, and this file's “Next V1 Operations-PC Acceptance Guide”.
Follow that guide as the required initial-check and test order.

First inspect the checked-out main source and commit, Windows/CPU/RAM,
Python/Node/npm versions, node:sqlite support, current listeners on Next port 8780
and optional preview port 3010, intended DB selection, backup/verification state, and
DB/WAL/SHM metadata. Report sanitized status only: do not print .env values,
access codes, cookies, credentials, or DB rows.

Sync only `origin/main` after confirming there are no local changes to overwrite.
Do not use the retired `codex/next-v1` branch or its worktree.

For a new source build, run only the setup and checks needed for that build; reuse
evidence for unchanged code and build IDs. Use the bounded acceptance checklist
below. Next is the web-view service on loopback port 8780; the app has no access-code
route by design. Preserve the DB writer, non-web-view scheduled tasks, Telegram,
and existing tunnel configuration. Verify only the named project's listener before
stopping it; do not start Next on 3010 or select another port. The copied-DB
reference already used for DTO parity is sufficient; do not create test writes or
expand these checks into additional reliability investigations. Keep optional
observations separate from acceptance.
```

#### Post-sync Chart Lab and Telegram Test Prompt

```text
Work only in <OPERATIONS_PROJECT_ROOT> on the Intel N100 Windows Operations PC.

This is a post-sync test of the latest origin/main source. First read AGENTS.md,
docs/codex/documentation-index.md, docs/codex/operating-guide.md,
docs/codex/data-governance.md, docs/codex/chart-alert-proposal.md, and this file's
Next V1 Operations-PC Acceptance Guide. Confirm the current source SHA with
git rev-parse HEAD after a fast-forward-only sync of main; do not reset or discard
local changes, and do not use codex/next-v1.

Start with `git status --short --branch` and `git branch --show-current`. If the
worktree is dirty, preserve it and stop before syncing. Run `git fetch origin main`.
If the current branch is not `main`, switch to an existing local `main`; if none
exists, create a tracking `main` with `git switch --track -c main origin/main`.
Keep old branches intact. Then run `git pull --ff-only origin main` and record
`git rev-parse HEAD`.

Record sanitized OS/CPU/RAM and Python/Node/npm versions. Confirm the current
Next listener identity on 127.0.0.1:8780 and the selected DB path without printing
secrets or DB rows. Do not start port 3010, choose another port, or kill an
unverified process.

Run the source checks from the project root:
  .\.venv\Scripts\python.exe -m pytest -q
  .\.venv\Scripts\python.exe -m compileall -q src/stock_monitor tests
  Push-Location .\web
  npm ci
  $venvScripts = (Resolve-Path ..\.venv\Scripts).Path
  $env:PATH = "$venvScripts;$env:PATH"
  npm test
  npm run typecheck
  npm run build
  Pop-Location

Before DB checks, confirm a recent verified backup and run
`.\.venv\Scripts\python.exe -m stock_monitor db-verify --json`. Rehearse schema
13 only with
`.\.venv\Scripts\python.exe -m stock_monitor db-migration-rehearsal --json`
against the temporary copy; require `writes_source_db=false` and a successful
copy verify at target schema 13. Never run `db-migrate` against the live operating DB in this test.
If backup or readiness is missing, stop that DB portion and report it.

For notification copy, use
`.\.venv\Scripts\python.exe -m stock_monitor scheduled-notify --dry-run --format briefing`;
this must not send Telegram and may make bounded current-price reference GETs.
Skip that preview if provider access is not approved. For chart-alert copy, use the
default no-send preview
`.\.venv\Scripts\python.exe -m stock_monitor chart-alerts-dispatch --json`;
never pass `--send` or `--watch`. A bounded Toss/Naver preview is optional: do at
most one
`.\.venv\Scripts\python.exe -m stock_monitor market-briefing --date YYYY-MM-DD`
preview for the same business date, without `--send`, and only when provider access is already
configured and rate limits permit it; otherwise mark it not run. Report which
same-date source won and its displayed KST time without pasting credentials.

If the user-facing Next build needs a restart to load the synced source, follow
the controlled 8780 procedure in this runbook. Stop only the verified project
Next process after DB readiness and build pass; do not alter Task Scheduler,
Cloudflare, Python services, or the operating DB schema. Do not send a real
Telegram message or register a chart-alert task. If doing one UI monitor check,
confirm the Toss route is allowed, start it once from Chart Lab, verify one
bounded minute-bar observation, then pause it; it may update only per-user local
ChartLab JSON/spool state, not the operating SQLite DB. Otherwise mark provider
behavior not verified.

Return PASS / FAIL / NOT RUN with exact command and sanitized evidence. Separate
development-PC results from Operations-PC results. Include listener identity,
build ID, health/Main response, DB migration rehearsal output, and remaining gates.
Do not claim acceptance until the documented DB/WAL, restart/recovery, and
delivery gates have actually been completed.
```

The tests use `--dry-run`/default preview paths only. This prompt does not authorize
live Telegram delivery, Task Scheduler registration, Cloudflare changes, or a live
DB schema migration.

#### Before first start

1. Transfer source, tests, scripts, and canonical docs. Transfer the operating DB and `.env` only through the existing backup/restore and secret-handling procedures; never put either in Git or in a source archive. Do not initialize or migrate the DB from Next.
2. Record Windows, Python, Node, and npm versions on the target. The successful development build used Node `v24.15.0`; confirm the installed Node supports the app's `node:sqlite` reader before continuing. Do not change the system Node install as part of this check.
3. From the project root, install the locked web dependencies and run the development checks:

   ```powershell
   Push-Location .\web
   npm ci
   $venvScripts = (Resolve-Path ..\.venv\Scripts).Path
   $env:PATH = "$venvScripts;$env:PATH"
   npm test
   npm run typecheck
   npm run build
   Pop-Location
   ```

4. Confirm the launcher resolves the intended Operations-PC DB and existing calendar/configuration without printing `.env` contents. Record only the DB file's size and last-write time and the `-wal`/`-shm` presence/size; do not inspect or copy DB rows for the log.
5. Verify a recent database backup exists before direct DB/WAL checks. If it does not, use the standard backup and restore-smoke steps in [First Verification Commands](#first-verification-commands); keep the original operating DB in place.
6. Run `python -m stock_monitor db-verify` and the existing mini-PC readiness checks from [First Verification Commands](#first-verification-commands). Resolve DB or runtime failures before starting Next.

#### Schema 13 migration, backup, and rollback

Schema 13 adds nullable `attempted_at` to daily-summary fragments. It does not rebuild a table or delete schema-12 history. `db-migrate` applies migrations in a transaction; a failed migration rolls back that transaction. Next opens SQLite read-only and must never be used to migrate the database.

Before replacing the installed source, schedule an approved maintenance window. Let any active Telegram request finish and confirm its sender process has exited before stopping SQLite writers; schema-12 did not persist fragment attempt timestamps, so a forced stop during a POST leaves an outcome that cannot be recovered from the DB. On the current schema-12 installation, verify and smoke-test the pre-migration backup with the schema-12 code; the schema-13 verifier will correctly report a schema-12 copy as not current:

```powershell
.\.venv\Scripts\python.exe -m stock_monitor db-verify --json
.\.venv\Scripts\python.exe -m stock_monitor db-backup --tag pre-schema13
.\.venv\Scripts\python.exe -m stock_monitor db-restore-smoke .\data\backups\<exact-pre-schema13-backup-name>.db
```

Keep this backup outside Git and migration archives. After updating the source and locked web dependencies, verify Node with the web-view task's account, then run the migration preview and rehearsal against the untouched operating DB:

```powershell
Push-Location .\web
node --version
npm ci
npm run typecheck
npm run build
Pop-Location
.\.venv\Scripts\python.exe -m stock_monitor db-migrate --dry-run
.\.venv\Scripts\python.exe -m stock_monitor db-migration-rehearsal --json
```

Proceed only when rehearsal reports source DB unchanged, target schema 13, and successful copy verification. Apply the migration explicitly, then verify schema, integrity, and foreign keys before restarting any writer. After the application health check passes, create and restore-smoke a post-migration backup using schema-13 code:

Before the first post-upgrade notification, review any existing `daily_summary_delivery_runs` in `ambiguous` or `superseded` state whose sent fragment content overlaps the requested retry. The new sender blocks retries that could replay those fragments; reconcile each outstanding run before resuming scheduled notifications.

```powershell
.\.venv\Scripts\python.exe -m stock_monitor db-migrate
.\.venv\Scripts\python.exe -m stock_monitor db-verify --json
.\.venv\Scripts\python.exe -m stock_monitor db-backup --tag post-schema13
.\.venv\Scripts\python.exe -m stock_monitor db-restore-smoke .\data\backups\<exact-post-schema13-backup-name>.db
```

If migration fails, do not start the updated workers. Keep the operating DB and pre-migration backup, run `db-verify --json`, and stop for diagnosis if schema 12 or integrity is not confirmed. Do not repeatedly retry a failed migration without a successful copy rehearsal.

If migration commits but the updated app cannot start or pass its health check, stop the new web-view process and all scheduled/database-writing processes first. Preserve the failed schema-13 DB and its `-wal`/`-shm` files together with logs. Restore the verified pre-schema13 backup and the previous matching application release as one rollback; do not run old code against schema 13 or new code against schema 12 unless that pairing is separately verified. Any writes made after the pre-migration backup will be absent from the restored DB and must be reconciled from the preserved failed copy before work resumes.

The project has no command that replaces the operating DB. For an approved offline restore, fill in the absolute DB path reported by `db-verify` and the exact verified backup path; run only after confirming that every reader and writer has stopped. This moves the current DB and any SQLite sidecars into a timestamped recovery directory instead of deleting them:

```powershell
$ErrorActionPreference = 'Stop'
$databasePath = '<absolute configured DB path>'
$backupPath = (Resolve-Path -LiteralPath '<absolute pre-schema13 backup path>').Path
if (-not [System.IO.Path]::IsPathRooted($databasePath) -or -not (Test-Path -LiteralPath $databasePath -PathType Leaf)) { throw 'Verify the configured DB path and confirm the current DB exists.' }
$recoveryDir = Join-Path (Split-Path -Parent $databasePath) ('schema13-failed-' + (Get-Date -Format 'yyyyMMdd_HHmmss_fff'))
New-Item -ItemType Directory -Path $recoveryDir | Out-Null
foreach ($path in @($databasePath, "$databasePath-wal", "$databasePath-shm")) {
    if (Test-Path -LiteralPath $path) { Move-Item -LiteralPath $path -Destination $recoveryDir }
}
Copy-Item -LiteralPath $backupPath -Destination $databasePath
```

Run `db-verify --json` with the previous release and confirm schema `12/12` before restarting it. Never run this restore while an app, scheduler task, or DB reader has the file open.

#### Schema 14 report membership

The public Next.js views count reports by the saved `business_date` and the
structured primary subject. The Python summary writer publishes stable report
identities alongside each date's summaries. A blank code can be linked only to
one code with the same normalized primary name on the same date. Unlinked
reports remain in the date total and have no stock-level attribution. News and
incidental title mentions do not create report membership.

Schema 14 adds `report_membership_days`, `report_membership_members`, the
member index `idx_report_membership_code_date` and the one-row
`report_membership_legacy_boundary`. The boundary records the largest raw
report ID present at migration. Later raw inserts require a published manifest
even for a date's first generation. The change has no dependency,
provider, schedule, candidate score, or delivery-state change. SQLite still has
a single writer. New report inserts can commit before the summary rebuild.
Until rebuild commits, Next reads the last published membership and summary.
An unpublished row will not enlarge the corresponding report list.

##### Preflight and rollout

1. Confirm the installed Python module resolves to this checkout or install the
   release into the environment actually used by scheduled tasks. Use
   `python -c "import stock_monitor; print(stock_monitor.__file__)"` with that
   environment. Verify the current production DB is version 13 and its
   migration 13 is `daily_summary_fragment_attempted_at`. Check the registered
   migration name as well as `PRAGMA user_version`. Independent development
   databases may have a different migration at version 14.
2. Run the read-only baseline below on recent production dates and save the
   counts. Allow any outstanding writers or sends to finish and confirm the
   maintenance window has no competing writer. Using the current version-13
   installation, create a SQLite-aware backup and verify a restored copy with
   `db-verify --json`, `db-backup --tag pre-report-membership` and
   `db-restore-smoke <backup-path>`. Keep the backup and its verification log
   outside the repo. Record active web process, build and DB paths privately.
3. Build Next with the release's existing locked dependencies. With release
   Python and the exact configured DB path, run `db-migrate --dry-run`, then
   `db-migration-rehearsal --json`. Confirm only 14 is pending and the
   rehearsal succeeds on its copy without changing the source DB.
4. In the maintenance window run `db-migrate` and `db-verify --json`.
   Verify `14 / report_membership`, integrity, foreign keys, and the three new
   tables before starting any new writer. Restart the existing Next web-view
   through the approved host procedure and verify the new build on loopback
   before exposing traffic to it. Keep existing launcher settings.
5. Check `/health`, Main, Watch, one dated inline and full stock detail, and
   Archive. On a legacy date confirm the historical aggregate stays visible and
   the report list is labeled as unverified for that aggregate. After the next
   ordinary successful poll/rebuild, check the published cohort, the exact
   dated stock membership and missing member count. Existing scheduled sends
   provide their own monitoring. A deployment test needs no extra send, poll,
   provider fetch, or history replay.

The Next reader supports version-13 files as legacy data. Release Python uses
schema 14 for writes. The version-13 Python writer rejects version 14, so do
not mix Python releases against the same writer database. There is no runtime
switch that bypasses the new writer contract. Next alone may be reviewed against
a read-only v13 copy while deferring the writer rollout.

##### Historical dry-run

There is no automatic membership backfill. An old aggregate is retained even
when only some or none of its report rows survive. The read-only queries below
measure coverage; a matching count does not recover historical membership.
Keep all historical ledger files and Telegram records untouched. Do not run
`summary --date` as part of dry-run or release. An independently approved
rebuild with complete inputs would publish a new generation at its actual
timestamp, with no claim to reconstruct past membership.

Run in a read-only SQLite session with `PRAGMA query_only = ON` and bind
`:from_date` and `:through_date` to exact ISO report business dates. Run each
query within a read transaction to keep captured counts coherent.

On v13 and v14, get the aggregate and raw exact-code baseline. The uncoded
bucket may differ while a date total agrees, so review both scopes.

```sql
WITH summary AS (
  SELECT business_date, NULLIF(TRIM(stock_code), '') AS code,
         COUNT(*) AS summary_groups, SUM(mention_count) AS summary_count
  FROM daily_stock_summaries
  WHERE business_date BETWEEN :from_date AND :through_date
  GROUP BY business_date, code
), raw AS (
  SELECT business_date, NULLIF(TRIM(stock_code), '') AS code, COUNT(*) AS raw_count
  FROM reports
  WHERE business_date BETWEEN :from_date AND :through_date
  GROUP BY business_date, code
), keys AS (
  SELECT business_date, code FROM summary UNION SELECT business_date, code FROM raw
)
SELECT k.business_date, k.code, COALESCE(s.summary_groups, 0) AS summary_groups,
       COALESCE(s.summary_count, 0) AS summary_count, COALESCE(r.raw_count, 0) AS raw_exact_code_count
FROM keys k
LEFT JOIN summary s ON s.business_date = k.business_date AND s.code IS k.code
LEFT JOIN raw r ON r.business_date = k.business_date AND r.code IS k.code
ORDER BY k.business_date DESC, k.code;
```

On v14, distinguish linked, unlinked, missing physical rows and late arrivals.
Check measures in the same date/code scope. A date missing from the manifest
remains legacy even if the baseline counts agree. An explicit manifest with no
members is a known zero for the published generation.

```sql
SELECT d.business_date, d.generated_at, m.stock_code,
       COUNT(m.identity_key) AS member_count,
       SUM(CASE WHEN m.match_method = 'direct_code' THEN 1 ELSE 0 END) AS direct_code,
       SUM(CASE WHEN m.match_method = 'same_day_exact_name' THEN 1 ELSE 0 END) AS exact_name,
       SUM(CASE WHEN m.match_method = 'unlinked' THEN 1 ELSE 0 END) AS unlinked,
       SUM(CASE WHEN m.identity_key IS NOT NULL AND r.identity_key IS NULL THEN 1 ELSE 0 END) AS missing_raw
FROM report_membership_days d
LEFT JOIN report_membership_members m ON m.business_date = d.business_date
LEFT JOIN reports r ON r.business_date = m.business_date AND r.identity_key = m.identity_key
WHERE d.business_date BETWEEN :from_date AND :through_date
GROUP BY d.business_date, d.generated_at, m.stock_code
ORDER BY d.business_date DESC, m.stock_code;

SELECT r.business_date, NULLIF(TRIM(r.stock_code), '') AS raw_code, COUNT(*) AS pending_count
FROM reports r
JOIN report_membership_days d ON d.business_date = r.business_date
LEFT JOIN report_membership_members m ON m.business_date = r.business_date AND m.identity_key = r.identity_key
WHERE r.business_date BETWEEN :from_date AND :through_date AND m.identity_key IS NULL
GROUP BY r.business_date, raw_code
ORDER BY r.business_date DESC, raw_code;
```

Use the difference only to judge evidence availability. It says nothing about
stock price direction. Never infer an original historical constituent from equal
totals or interpret a pending raw insert as published evidence.

##### Recovery

A failed migration rolls back its transaction. If required, stop app and
writers at a safe point and retain a verified recovery copy before doing any
further write. For a web-only issue, the previous verified Next build can read
the additive DB while Python remains at the release version. The previous
build restores the previous display behavior.

To restore the version-13 Python release while retaining current report and
delivery rows, first rehearse the following against a backup. Verify the exact
version, migration name, DB path and backup. Stop every writer and reader
before applying the operation, and keep the untouched backup. Run in one
SQLite transaction. The three tables support report membership and can be dropped without touching
other data.

```sql
BEGIN IMMEDIATE;
DROP TABLE report_membership_members;
DROP TABLE report_membership_days;
DROP TABLE report_membership_legacy_boundary;
DELETE FROM schema_migrations WHERE version = 14 AND name = 'report_membership';
PRAGMA user_version = 13;
COMMIT;
PRAGMA integrity_check;
PRAGMA foreign_key_check;
```

This removes the membership manifests. After re-upgrading no historical
manifests are recreated automatically. Rows retained through the rollback are
eligible only as unverified legacy evidence after re-upgrade. Verify
`user_version=13`, integrity,
unchanged business tables and a matching v13 runtime before resuming. If the
database version or migration identity differs, use an explicitly approved
restore procedure from a verified compatible snapshot and reconcile writes
since that snapshot before resuming tasks. Never replay sends to fill recovery
gaps.

#### Start, check, stop, and restart

```powershell
.\scripts\start_next_web_view.ps1 -Status -Port 8780
.\scripts\ensure_next_web_view.ps1 -Port 8780
```

The hourly Task Scheduler action and Startup shortcut call the ensure helper. Confirm `/health` returns `200` with `x-stock-monitor-service: next-web-view`, then check Main and a stored API route. The helper leaves healthy Next and unidentified listeners untouched. For a deliberate stop, verify the process command and port before stopping it; never run `scripts/restart_web_view.ps1` while Next owns 8780. Check `logs/next-web-view.log` without copying secrets into notes.

For a Python-versus-Next API comparison, keep Next on `127.0.0.1:8780` and use a separate Python reference on `127.0.0.1:8781` (or explicit loopback overrides). Use the same date, stock code, and DB snapshot; the read-only copied-DB reference procedure is recorded in [Operations performance observation](operations-performance-observation.md). When using live Python, preserve its existing access gate and use only an already-authorized session; a `401` means the Python comparison was not run. Do not disable the gate or run Poll manually:

```powershell
Push-Location .\web
npm run bench:public-get
Pop-Location
```

The runner is loopback-only and covers the 14 stored/default GET routes; provider routes are excluded. It uses five warm-ups and 30 measured sequential requests per route, with the same date and stock code for both services. It reports status, first-request time, p50/p95, response bytes, and Next cache state; timings include receiving the full response body, but bodies are not saved. Both services receive `x-stock-monitor-benchmark: 1`; Python ignores it. Next cache state is process-local, so compare matching cache states and label timings from different DB snapshots accordingly.

#### Operations-PC acceptance checklist

| Check | Required evidence | Current state |
| --- | --- | --- |
| Runtime and build | N100 build and runtime are healthy; source test/build results are recorded | **PASS, main refresh 10/22** — code commit `273fcfb8bdecdd4e49747df7742d5dc172a9dea1`; project `.venv` Python 3.12.14, Node 24.22.1 LTS / npm 11.19.1; `npm test` 162/162, typecheck and build passed. Build `TevSlKw7tmZyOVLz8JPf0` is serving on `8780`. |
| Chart Explorer public input | Non-six-digit ticker is rejected before provider query | **PASS** — `/api/chart-explorer?...symbol=SATL...` returned 400; regression test confirms no provider fetch. `/health`, `/`, and `/daily/2026-10-14/chart?symbol=BAD%2FTICKER` returned 200; the chart page request was server-rendered only. |
| Chart Lab H4 | Real bounded H4 read keeps source/provenance and calculation cap | **PASS** — loopback GET on `2026-10-20` returned 200; Yahoo 1h source date `2026-10-20`, finality `unknown`, 243 calculation bars (≤800). One request took 13,079 ms / 326,017 B. Payload was not saved; no monitor start/pause action occurred. |
| DB ownership | Next reads the configured operating DB read-only | **PASS** — DB verification and metadata checks were previously recorded; Next SQLite paths use `readOnly: true` and `PRAGMA query_only = ON`. Tests use temporary fixtures; no operating DB write was made. |
| Snapshot parity | Same date/code/snapshot preserves public DTO and provenance | **DTO PASS; exact-snapshot caveat** — 10/19 and 10/20 matched 28/28 including source/as-of/freshness after only documented normalizations. The source DB mtime advanced during the interval, so this was not strict same-snapshot evidence. Python used a read-only copy and process-local nonexistent access-code path; live 8780 gate and `.env` stayed unchanged. |
| Scheduled Poll read smoke | A normal Poll and an uncached Next SQLite read overlap without a lock/busy error | **PASS 10/20 14:00** — Poll was Running before/after two read-only GETs. `limit=99` returned 200 (193.9 ms / 26,075 B; cache header unreported after a local extraction error); `limit=98` returned 200 miss (118.6 ms / 25,816 B). Poll later finished with result `0`; DB main file stayed unchanged across both reads. Scheduler history does not expose 10/19 here. No manual Poll or test write. |
| Performance snapshot | Comparable route p50/p95, response bytes/cache state, and a short resource sample are recorded | **PASS, current-week timing supplemental** — 10/19 and 10/20 p50/p95 and cache-matched response bytes are recorded. The 10/22 external-entry timing and redirect removal are recorded in [Operations performance observation](operations-performance-observation.md). The short CPU/working-set sample remains from the prior preview build. |
| Windows lifecycle | Next serves the expected pages on loopback port `8780` and the hourly/logon launch paths do not replace it with Python | **PASS, refreshed 10/22** — build `TevSlKw7tmZyOVLz8JPf0`, PID `30336`, Node `v24.22.1`, health marker `next-web-view`; Main and archive 200. The hourly task and Startup shortcut call the Next ensure helper. Poll, Telegram, DB writer, and scheduler configuration were not changed during this refresh. |

This checklist records the user-approved local Next cutover on 2026-10-20. Rollback changes only the web-view task and shortcut; it does not touch the other scheduler tasks or the DB:

```powershell
$pythonExe = (Resolve-Path .\.venv\Scripts\python.exe).Path
$restartScript = Join-Path (Get-Location) 'scripts\restart_web_view.ps1'
$arguments = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}" -PythonExe "{1}" -HostAddress 127.0.0.1 -Port 8780' -f $restartScript, $pythonExe
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arguments
Set-ScheduledTask -TaskName 'StockMonitor-WebViewHourlyRestart' -Action $action | Out-Null
.\scripts\create_web_view_startup_shortcut.ps1 -UsePython -PythonExe $pythonExe -Port 8780
.\scripts\run_web_view.ps1 -PythonExe $pythonExe -HostAddress 127.0.0.1 -Port 8780
```

Before running that rollback, stop only the verified Next process on 8780 and confirm the port is free. Then confirm Python `/health`. Do not restore or modify the DB. The external hostname's access policy remains unverified and no provider configuration changed.

Current important behavior:

- daily summary notification filters default to `2+` reports and target-price required
- intraday alert first page uses `7` stock blocks
- a Telegram send with an uncertain outcome is held as `ambiguous` and is not automatically retried. Before an explicit retry, confirm both that the message is absent and that the original sender process has exited; the timeout-plus-grace stale threshold alone does not prove the worker stopped. Use `scheduled-notify --allow-repeat --allow-late`, `scheduled-market-briefing-slot --slot <mood|lunch|preclose> --allow-repeat --allow-late`, or `process-intraday-alerts --retry-ambiguous`. A confirmed-sent ambiguous item stays held to avoid a duplicate.
- Telegram supports `다음`, `전부`, `처음`, `/종목검색`, `/종목코드`, `/메모`, `/도움말`, `/명령어`
- `admin-gui` is a local control-capable page, not a shared user page
- `web-view` exists as a separate GET-only user page and is the only candidate for future friend-facing sharing
- Broad ETF/flow product ingest is not enabled; KRX P1/P2 field validation and first snapshot/query paths exist, investor-flow Stage 4/5 validation is complete, and Stage 6 first design exists. The only scheduled Data Marketplace flow path is the narrow anchor-day mentioned-stock `[12009]` 31-day 보강 task.
- Docker is not part of the current Windows N100 plan; keep direct Python execution and Windows Task Scheduler unless the host changes to Linux/VPS or a multi-service deployment.

## Remote Access Candidate Notes

Keep the initial candidate set narrow:

| Candidate | Use | Decision note |
| --- | --- | --- |
| Tailscale | Owner-only remote access to the mini PC and local services. | Good first option for personal remote checking/control after migration. Friend access may require too much onboarding. |
| Cloudflare Tunnel | Existing shareable URL targets the read-only `web-view` loopback port `{LOCAL_WEB_VIEW_TARGET}`. | The 2026-05 smoke tested Python web-view with its app gate. Next replaced Python on 2026-10-20 and intentionally has no app access-code route. Keep `admin-gui` untunneled; verify provider Access/allow-list against the real public host before claiming the external boundary is protected. |
| Docker | Not used for the current Windows N100 deployment. | Defer until Linux/VPS, repeated multi-host deployment, Postgres/service split, or similar operational pressure appears. |

Do not expose `admin-gui` through a public URL.
Avoid direct router port forwarding by default.
Before external sharing, review `python -m stock_monitor external-web-view-sharing-plan --json`, verify Cloudflare Access or an equivalent allow-list in the provider, then run `verify_cloudflare_web_view_tunnel.ps1` against the real HTTPS host. Next has no app access-code; the legacy Python `access-code status` is not evidence of Next authentication.

## Before Copy Checklist

Run from the current desktop before creating the migration archive:

```powershell
cd {PROJECT_ROOT}

python -m pytest -q
python -m stock_monitor db-verify
python -m stock_monitor db-backup --tag before_mini_pc_migration
python -m stock_monitor mini-pc-preflight --require-backup --require-env --require-mini-pc-profile
python -m stock_monitor web-view-value-qa --recent-business-days 4 --stock-limit 20
python -m stock_monitor web-view-browser-smoke --stock-limit 20
python -m stock_monitor ops-readiness --recent-business-days 4 --stock-limit 20 --json
python -m stock_monitor operator-status --json --health-exit
```

Equivalent bundled check. This also runs `db-restore-smoke` against the latest `data/backups/stock_monitor_*.db` backup unless `-SkipRestoreSmoke` is explicitly used:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\verify_mini_pc_readiness.ps1 -RequireMiniPcProfile
```

If the current shell cannot read Task Scheduler metadata because it is not elevated, rerun from an administrator PowerShell or use `-SkipOperatorStatus` only for a local file/DB/package check:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\verify_mini_pc_readiness.ps1 -SkipOperatorStatus
```

Use `-SkipRestoreSmoke` only when the latest backup was already smoke-tested in the same migration session.

Interpretation:

- `operator-status --health-exit` can fail if Task Scheduler still reports an old failed result, but the cause must be understood and recorded before migration.
- `web-view-value-qa` may warn about documented non-blocking public-surface gaps. On the current mini PC, the only warning is unresolved stock code `351020` with no KRX metadata mapping. Same-date KRX snapshot availability warnings are acceptable only when the KRX Open API also returned no rows for that latest date.
- `web-view-browser-smoke` is the local desktop/mobile browser gate for the read-only user page. It must keep the smoke server on `127.0.0.1`, check that write methods stay blocked, and confirm `/api/status` remains unavailable.
- After moving a new web-view build to the mini PC, restart through `scripts/restart_web_view.ps1`, then run `python -m stock_monitor web-view-value-qa --recent-business-days 4 --stock-limit 20 --json` and `python -m stock_monitor web-view-browser-smoke --stock-limit 20 --json`. The browser smoke now also checks the `장중 거래대금 확인` button and the `Naver 장중 참고` overlap panel in the observation tab; it remains read-only and does not send Telegram or register scheduler tasks.
- Do not proceed if `db-verify` reports integrity, migration, duplicate, or category quality issues.
- `mini-pc-preflight --require-backup --require-env --require-mini-pc-profile` checks DB readiness, latest backup presence, required scheduler script files, required project/canonical handoff files, required user web-view/rotation assets, Telegram/KRX environment presence without printing secret values, expected scheduler task names, `operation_profile=mini-pc`, and the KRX Data Marketplace scope boundary.
- `mini-pc-preflight --require-access-code --require-backup --require-env` is for the legacy Python web-view fallback only. Do not use that flag as evidence of an access gate on Next.

## Files To Carry

Carry the whole project folder unless a later cleanup says otherwise.

Must include:

- `src/`
- `tests/`
- `scripts/`
- `docs/`
- `data/stock_monitor.db`
- `AGENTS.md`
- `README.md`
- `CHANGELOG.md`
- `pyproject.toml`
- `.env.example`
- local `.env` if intentionally migrating secrets

Recommended sensitive handling:

- Do not paste Telegram bot token into chat.
- Prefer editing `.env` directly on the mini PC.
- If copying `.env`, treat the migration zip as sensitive.

## Migration Archive Command

Run from the project folder after the before-copy checks pass:

```powershell
cd {PROJECT_ROOT}
.\scripts\create_migration_archive.ps1
```

Default behavior:

- runs `mini-pc-preflight --require-backup --require-env` first on the source desktop; add `--require-mini-pc-profile` only on the target mini PC after setting `operation_profile=mini-pc`
- includes `data/stock_monitor.db`
- creates a consistent read-only SQLite backup of the configured database, including when WAL readers/writers are active; raw DB sidecars are never copied into the ZIP. Verify the staged snapshot and ZIP member before publication. Do not delete source sidecars manually.
- excludes `.env`
- always excludes `data/access_code.json`; set a fresh entry code on the target host with `python -m stock_monitor access-code set`
- excludes `data/backups`
- excludes `.venv`, `.pytest_cache`, `_tmp_webview`, Playwright reports, experimental virtualenvs, and webview log files
- excludes `Stock_Moniter_migration_*.zip` and matching `.zip.sha256` files so a previous migration archive is not nested into the next archive
- writes a `SHA256` sidecar at `<archive>.sha256` for transfer verification

Options:

```powershell
.\scripts\create_migration_archive.ps1 -IncludeEnv
.\scripts\create_migration_archive.ps1 -IncludeBackups
.\scripts\create_migration_archive.ps1 -DestinationPath {MIGRATION_ARCHIVE_PATH}
```

If the zip includes `.env` or `data/stock_monitor.db`, treat it as sensitive and do not upload it to public storage.
`data/access_code.json` is never included by the bundled archive script; if a manually created archive contains it, treat that archive as sensitive and replace the access-code on the target host.

Verify the archive after copying it to the target host:

```powershell
.\scripts\verify_migration_archive.ps1 -ArchivePath {MIGRATION_ARCHIVE_PATH} -FailOnSensitiveEntries
```

The command reads the adjacent `.sha256` sidecar by default and fails if the copied zip does not match.
The verifier also checks that required project entries such as `AGENTS.md`, `pyproject.toml`, `src/stock_monitor/cli.py`, `data/stock_monitor.db`, canonical docs, migration scripts, external-readiness scripts, and mini-PC scheduler scripts exist inside the zip.
Use `-FailOnSensitiveEntries` when validating a manually created archive or any archive intended for non-local transfer; it fails if secrets, DB backup files or SQLite sidecars, `data/backups`, `data/restore-smoke`, local build/cache artifacts, log files, or nested migration zip files appear inside the zip. The required project-root `data/stock_monitor.db` remains allowed.

## Restore Draft

Expected target path on mini PC:

```text
{PROJECT_ROOT}
```

After extracting:

```powershell
cd {PROJECT_ROOT}

powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\setup_mini_pc_environment.ps1
```

The setup script creates or reuses `.venv`, upgrades `pip`, installs the project with dev dependencies, installs Playwright Chromium unless skipped, and runs a first bundled readiness check with the venv Python.
Because the migration archive intentionally excludes `.env` and `data/backups`, the setup-time readiness check skips the env requirement, backup requirement, and restore-smoke check by default.
Because scheduler tasks are normally not registered yet at this point, the setup script also skips the `operator-status --health-exit` readiness check by default.
After setup, create or edit `.env`, create a fresh `post-restore` backup on the mini PC, then run the full readiness check.
Run scheduler registration and scheduler verification first, then run `operator-status --json --health-exit`.

Manual equivalent:

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -e .[dev]
python -m playwright install chromium
```

If `.env` was not copied, create it after setup and before final readiness:

```powershell
Copy-Item .env.example .env
notepad .env
```

Fill at minimum:

```text
STOCK_MONITOR_TELEGRAM_BOT_TOKEN=
STOCK_MONITOR_TELEGRAM_CHAT_ID=
STOCK_MONITOR_KRX_AUTH_KEY=
```

Review before mini PC operation:

```text
STOCK_MONITOR_DB_PATH=data/stock_monitor.db
STOCK_MONITOR_TASK_PREFIX=StockMonitor
STOCK_MONITOR_POLL_START_TIME=08:30
STOCK_MONITOR_POLL_END_TIME=16:30
STOCK_MONITOR_RUN_SUPPRESSED_DATES=
STOCK_MONITOR_ACCESS_CODE_PATH=data/access_code.json
```

Optional only when running the approved anchor-day mentioned-stock `[12009]` investor-flow backfill:

```text
STOCK_MONITOR_KRX_DATA_MARKET_ID=
STOCK_MONITOR_KRX_DATA_MARKET_PASSWORD=
```

Do not copy `.env` through the migration archive. Enter these values directly on the target PC, set the always-on app profile with `python -m stock_monitor operator-settings set operation_profile mini-pc --reason mini_pc_always_on_profile --confirm`, then run `python -m stock_monitor mini-pc-preflight --require-backup --require-env --require-mini-pc-profile` so required Telegram/KRX settings and the mini PC profile are checked without printing secrets.

## First Verification Commands

Run inside the activated venv:

```powershell
python -m pytest -q
python -m stock_monitor db-verify
python -m stock_monitor db-backup --tag post-restore
python -m stock_monitor db-restore-smoke data\backups\stock_monitor_YYYYMMDD_HHMM_post-restore.db
python -m stock_monitor operator-control explain-date 2026-06-02 --json
python -m stock_monitor mini-pc-preflight --require-backup --require-env --require-mini-pc-profile
python -m stock_monitor web-view-value-qa --recent-business-days 4 --stock-limit 20
python -m stock_monitor web-view-browser-smoke --stock-limit 20
python -m stock_monitor operator-status --json
python -m stock_monitor operator-status --json --health-exit
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\verify_market_day_observation.ps1 -PythonExe .\.venv\Scripts\python.exe
```

Notes:

- `operator-status --health-exit` may return exit code `3` if Windows Task Scheduler tasks are not registered yet.
- That is expected before scheduler registration.

## Scheduler Registration Draft

Register Windows Task Scheduler jobs after environment verification.

For the always-on mini PC profile, use the wrapper that skips the desktop validation shutdown task:

```powershell
$pythonExe = (Resolve-Path .\.venv\Scripts\python.exe).Path
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\register_mini_pc_scheduler_tasks.ps1 -PythonExe $pythonExe
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\verify_task_scheduler_registration.ps1 -PythonExe $pythonExe
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\verify_market_day_observation.ps1 -PythonExe $pythonExe
```

In mini PC default mode, `verify_task_scheduler_registration.ps1` fails if `StockMonitor-Shutdown` is still registered. That is intentional: the always-on mini PC profile should not keep the desktop validation shutdown task.

Desktop validation equivalent, if scheduled shutdown is intentionally desired:

```powershell
$pythonExe = (Resolve-Path .\.venv\Scripts\python.exe).Path
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\register_task_scheduler_tasks.ps1 -PythonExe $pythonExe
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\verify_task_scheduler_registration.ps1 -PythonExe $pythonExe -IncludeShutdown
```

Then check:

```powershell
python -m stock_monitor operator-status --json
```

## Source Desktop Cutover

Do not let the old desktop and the mini PC run Stock Monitor automation at the same time.
After the mini PC scheduler tasks are registered and verified, disable the source desktop scheduler tasks.

Preview on the old desktop:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\disable_source_desktop_scheduler_tasks.ps1 -DryRun
```

Disable on the old desktop only after the mini PC is verified:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\disable_source_desktop_scheduler_tasks.ps1 -ConfirmDisable
```

This calls `python -m stock_monitor scheduler-control disable --task all --confirm`.
It is intentionally separate from mini PC registration so the operator can verify the new host before disabling the old one.

Expected scheduler task names in normal operation:

- `StockMonitor-Notify`
- `StockMonitor-Poll`
- `StockMonitor-MarketBriefingMood`
- `StockMonitor-MarketBriefingLunch`
- `StockMonitor-MarketBriefingPreclose`
- `StockMonitor-TossCloseSnapshot`
- `StockMonitor-TelegramCommands`
- `StockMonitor-WebViewHourlyRestart`

Desktop validation-only task:

- `StockMonitor-Shutdown`

Legacy KRX scheduler names are intentionally absent. Use the historical sections below only for an explicitly approved recovery/reference task; do not re-register them as an opt-in mini-PC path.

When using a virtual environment, always pass the explicit venv Python path through `-PythonExe`.
Do not rely on a generic `python` PATH lookup for unattended Task Scheduler jobs.

Web-view restart policy:

- `register_mini_pc_scheduler_tasks.ps1` registers `StockMonitor-WebViewHourlyRestart` by default.
- The default trigger is hourly, starting at `00:05`.
- The task runs `scripts/ensure_next_web_view.ps1 -Port 8780` and keeps the server bound to `127.0.0.1:8780`.
- A healthy run leaves `/health` returning `200 ok` with `x-stock-monitor-service: next-web-view`; the verifier expects `ensure_next_web_view.ps1` for this task. Do not use the Python restart helper against the Next listener.

Mini PC shutdown policy:

- `register_mini_pc_scheduler_tasks.ps1` intentionally does not register `StockMonitor-Shutdown`.
- If `verify_task_scheduler_registration.ps1` reports that `StockMonitor-Shutdown` is already registered by a desktop-style command, disable it before leaving the mini PC unattended:

```powershell
python -m stock_monitor scheduler-control disable --task shutdown --dry-run
python -m stock_monitor scheduler-control disable --task shutdown --confirm
```

## Admin GUI Draft

Local operator page:

```powershell
python -m stock_monitor admin-gui
```

No browser auto-open:

```powershell
python -m stock_monitor admin-gui --no-open
```

Boundary:

- Keep `admin-gui` local/private.
- Do not expose `admin-gui` directly to friends or the public internet.
- Friend/user sharing should use the separate `web-view`, GET-only, and not reuse admin `/api/status`.
- If Cloudflare Tunnel is used later, point it only to the local `web-view` port, not the admin GUI port.

User web-view draft:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\run_web_view.ps1 -PythonExe .\.venv\Scripts\python.exe -HostAddress <loopback-host> -Port <web-view-port>
```

Hourly restart helper:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\restart_web_view.ps1 -PythonExe .\.venv\Scripts\python.exe -HostAddress <loopback-host> -Port <web-view-port>
```

Cloudflare Tunnel target candidate:

```text
HTTP -> {LOCAL_WEB_VIEW_TARGET}
```

External sharing preflight:

```powershell
python -m stock_monitor external-web-view-sharing-plan --json
python -m stock_monitor mini-pc-preflight --require-backup --require-env --require-mini-pc-profile
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\verify_external_web_view_readiness.ps1 -PythonExe .\.venv\Scripts\python.exe
.\scripts\ensure_next_web_view.ps1 -Port 8780
python -m stock_monitor web-view-startup-fallback-check --json
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\verify_next_phase_closeout.ps1 -PythonExe .\.venv\Scripts\python.exe -Date YYYY-MM-DD
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\verify_cloudflare_web_view_tunnel.ps1 -Url https://YOUR-WEB-VIEW-URL -PythonExe .\.venv\Scripts\python.exe
python -m stock_monitor external-web-view-smoke --url https://YOUR-WEB-VIEW-URL --date YYYY-MM-DD --record-success --json
```

Cloudflare Tunnel connection sequence:

1. Verify the provider's Cloudflare Access or equivalent allow-list policy for the actual public hostname. Next has no app-level entry-code gate.
2. Run `python -m stock_monitor external-web-view-sharing-plan --json` to print the read-only operator sequence without changing Cloudflare, scheduler state, DB state, or secrets.
3. Run `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\verify_external_web_view_readiness.ps1 -PythonExe .\.venv\Scripts\python.exe` before touching the provider.
4. Ensure only Next is serving the user page locally: `.\scripts\ensure_next_web_view.ps1 -Port 8780`.
5. In Cloudflare, point the public hostname only to `{LOCAL_WEB_VIEW_TARGET}`.
6. Do not map the hostname, tunnel, or any fallback route to `admin-gui`, `/api/status`, scheduler, settings, DB, `.env`, Telegram, or shell/control endpoints.
7. Keep Cloudflare Access or an equivalent allow-list enabled before sharing the URL.
8. Register or verify `StockMonitor-WebViewHourlyRestart` so the local tunnel target is refreshed hourly.
9. Verify only the provider origin with `verify_cloudflare_web_view_tunnel.ps1 -Url https://YOUR-WEB-VIEW-URL`; do not pass a path, query, fragment, localhost URL, or HTTP URL.
10. Share the URL only after the wrapper records provider-smoke success and `next-phase-readiness` no longer lists the external provider smoke as blocked.

Required external sharing state:

- Next has no app-level access-code. Verify the provider Access/allow-list policy before claiming the external boundary is protected.
- Tunnel target is only the `web-view` port, normally `{LOCAL_WEB_VIEW_TARGET}`.
- The local `web-view` process stays bound to `127.0.0.1`. Non-loopback binding requires `--allow-non-loopback` and should not be the default sharing path.
- `admin-gui` remains local/private and is not tunneled.
- No raw router port forwarding is used as the default exposure path.
- The public page remains read-only; `POST`, `PUT`, `PATCH`, and `DELETE` data routes stay blocked.
- The legacy Python fallback uses an `HttpOnly`, `SameSite=Lax` entry-code cookie that gains `Secure` behind an HTTPS proxy. Next does not issue this cookie.
- `mini-pc-preflight --require-backup --require-env --require-mini-pc-profile` checks local operational prerequisites; it does not verify provider Access/allow-list policy.
- `external-web-view-sharing-plan --json` is the focused read-only plan command for Cloudflare/Tailscale sharing. It repeats the allowed `web-view` target, forbidden `admin-gui` boundary, required provider controls, smoke routes, and next commands without configuring a provider.
- `verify_external_web_view_readiness.ps1` also runs the public-safe web-view value QA, the local browser/mobile smoke gate, and prints the required tunnel target.
- `verify_cloudflare_web_view_tunnel.ps1 -Url https://YOUR-WEB-VIEW-URL` rejects HTTP, localhost/loopback, and path/query/fragment URLs; checks `.env`, backup, and mini-PC profile; reruns local readiness; runs `external-web-view-smoke --record-success`; and reruns `next-phase-readiness`. It does not verify Cloudflare Access; inspect that provider policy separately.
- `external-web-view-smoke --url https://YOUR-WEB-VIEW-URL --date YYYY-MM-DD --record-success --json` checks public route methods and safe response data. It accepts safe JSON or a recognized access-gate response and does not prove that Cloudflare Access/allow-list is enabled. Confirm provider policy separately before sharing; the success event records route/data smoke only.
- `web-view-startup-fallback-check --json` verifies the current-user `{WEB_VIEW_STARTUP_SHORTCUT}` Startup fallback and local `/health` without changing Cloudflare or exposing secrets. After a real Windows logon/reboot check, run `python -m stock_monitor web-view-startup-fallback-check --record-success --json` to record the non-secret Startup fallback observation used by `next-phase-readiness.web_view_startup_fallback`.
- `verify_next_phase_closeout.ps1 -Date YYYY-MM-DD` is the final repeatable closeout wrapper. It combines DB verification, Startup fallback health, optional `-RecordStartupFallbackSuccess`, operator health, scheduler registration verification, market-day observation, direct `observation-summary-audit` feature-availability review, direct `observation-reaction-distribution` reaction-window coverage review, direct `candidate-evidence-readiness` target-progress review, direct `market-briefing-readiness` phone-readability/scheduling-gate review, direct web-view value QA, direct web-view browser smoke, direct external web-view sharing plan review, direct category snapshot status/plan review, direct rotation mapping audit, direct KRX baseline analysis, and `next-phase-readiness` without sending Telegram, registering tasks, configuring Cloudflare, fetching live KRX data, or exposing `admin-gui`. The reaction-distribution command can derive the stored summary baseline when dates are omitted, so the wrapper does not hardcode the current report range; `-Date` is only for market-day observation, while rotation mapping uses its own latest stored-date default.
- If a response body also looks like `admin-gui`, admin markers win over Cloudflare Access wording and the provider smoke must fail.
- The actual Cloudflare/Tailscale tunnel target and allow-list must still be verified in the tunnel provider UI.

## Telegram Smoke Draft

After `.env` is ready:

```powershell
python -m stock_monitor telegram-get-updates
python -m stock_monitor send-test-notification --message "Stock Monitor mini PC migration test"
python -m stock_monitor process-telegram-commands
```

Expected:

- Telegram test message arrives.
- If a command was sent to the bot, `process-telegram-commands` replies and advances update id.

## DB Safety Checks

Read-only checks:

```powershell
python -m stock_monitor db-verify
```

Before future ETF/flow schema work:

- run `python -m stock_monitor db-backup --tag pre-migrate`
- test migrations against the copy first
- do not run schema experiments directly on the production DB

Current DB retention/backup policy:

| Item | Policy |
| --- | --- |
| Core source data | Keep `reports` and delivery safety state. Do not cleanup yet. |
| Derived summaries | Rebuild from `reports` when needed. |
| KRX snapshots | Keep 6 months; use 3 months as default flow window. |
| KRX missing backfill | Use [data-governance.md](data-governance.md) before migration. Normal operation uses 5-date batches; migration rebaseline may use 10-date batches only after backup, dry-run review, and `--allow-large-batch`. |
| Backup cadence | Twice daily target after automation: after the early KRX retry window and around `16:35`. Manual backup before migration/backfill/cleanup. |
| Backup pruning | Keep at least 30 recent backups initially; prune only after `--dry-run` review. |
| Restore smoke | Use `python -m stock_monitor db-restore-smoke <backup.db>` to verify a backup copy without touching production DB. |
| Cleanup command | Use `python -m stock_monitor db-cleanup --dry-run --retention-days 183` first. Actual deletion requires `--confirm` when rows are affected. |
| VACUUM | Use `python -m stock_monitor db-vacuum --dry-run` monthly or after large cleanup. Actual VACUUM requires `--confirm`; do not run it weekly by default. |


### Exact Source-Fixture Audit and Rehearsal

Pytest clears inherited runtime settings at startup, uses its temporary workspace for default application data, and rejects database and control paths that resolve outside that workspace. Use a disposable folder for an explicit `--basetemp`. The web unit-test command clears the inherited runtime settings before loading unit tests. Approved fixtures configure their own data. The operator runtime keeps the normal DB and credential configuration.

Confirmed report fixtures cause an insert or dated summary publication to fail before mutating the batch or replacing a prior generation. A confirmed KRX price fixture is rejected at snapshot insertion. The preventive release has no schema migration or historical repair step. It can be rolled back by restoring the previous compatible Python and Next builds, without switching the database or editing delivery state.

Use an explicit, absolute SQLite path with the intended project Python. The audit opens that path read-only and does not load runtime configuration.

```powershell
python -m stock_monitor.report_source_integrity_audit --db "C:\path\to\reviewed-backup.sqlite"
python -m stock_monitor.report_source_integrity_audit --db "C:\path\to\reviewed-backup.sqlite" --simulation-copy "C:\path\to\new-rehearsal.sqlite"
```

The audit recognizes ten exact report records and one exact KRX price record from the documented May 7–8, 2026 test fixtures. Compare raw, summary and published counts per date and stock. A missing publication appears as null. A matching identity or date/stock/source key with differing values is reported for review. Missing URLs alone do not classify a report.

The second command uses SQLite Backup to create a new disposable schema 14 copy. It retains the original report rows and republishes the affected dates with only confirmed report fixtures excluded. The copy keeps the exact KRX row in a separate rehearsal quarantine table, with no replacement price. The command checks that report, news, delivery, intraday batch and worker-state table contents stay the same. It refuses incomplete raw coverage or changes to unrelated summary groups on the same dates. Existing publications also require unrelated report identities and group assignments to agree.

Use the JSON before and after counts and the copy's stored views for review. Some baseline readers still query the preserved raw report rows. Use the rehearsal to assess the dated publication scope; separately review any historical baseline or research result that bypasses membership before production remediation. The rehearsal does not recalculate retrospective candidate ranks, replay a backtest or revise previously delivered messages. Retain the verified source backup, keep the rehearsal copy out of scheduler and production paths, and discard the copy to reverse the rehearsal. Production remediation requires a separate reviewed backup, scope decision and recovery plan. The tool has no production apply command.

## Mini PC Operation Profile Decisions

Before leaving the mini PC unattended, decide and record:

| Decision | Default |
| --- | --- |
| `StockMonitor-Shutdown` | Disable for always-on mini PC operation unless desktop-style shutdown is still desired. |
| `StockMonitor-KrxFlowLoginReminder` | Keep disabled except deliberate manual validation days. |
| `StockMonitor-KrxMentionedFlowBackfill` | Keep enabled only for the approved narrow `[12009]` anchor-day mentioned-stock recent 31-day path. For migration catch-up, anchor to the latest report-mentioned business date and repeat live runs only until dry-run reports `planned_call_count: 0`. |
| `StockMonitor-WebViewHourlyRestart` | Keep enabled on the mini PC so the Cloudflare `web-view` target is refreshed hourly. |
| External URL | Existing target remains `127.0.0.1:8780`; Next's app access-code is intentionally absent. Verify the provider's Cloudflare Access/allow-list policy separately before claiming the external boundary is protected. |
| Broad KRX Data Marketplace ingest | Do not enable. |

## New Codex Session Briefing

Paste this into the new mini PC Codex session:

```text
{PROJECT_ROOT} only.
This is the Stock Monitor project moved from the desktop to the mini PC.
Read AGENTS.md, docs/codex/documentation-index.md, docs/codex/operating-guide.md,
docs/codex/surface-guide.md, docs/codex/data-governance.md, and
docs/codex/mini-pc-runbook.md first. Start with the “Next V1 Operations-PC
Acceptance Guide” and its “Operations-PC Initial Check Prompt” before testing.

Current operating contract:
- Notify: 08:20 KST after KRX daily backfill, production send allowed only 08:00~08:30 unless --allow-late.
- Poll: 08:30~16:30 every 30 minutes on Korean business days.
- Telegram command worker: 08:00~16:30, 1-minute loop; KIND official sidecar/circuit-breaker confirmation check runs within the same worker from 09:00~15:30.
- KRX Open API daily retry: StockMonitor-KrxDailyBackfill checks previous-business-day/recent missing stock/ETF/index snapshots at 08:10 on Korean business days, after the officially confirmed next-business-day 08:00 publication window.
- Web-view hourly restart: StockMonitor-WebViewHourlyRestart refreshes only {LOCAL_WEB_VIEW_TARGET} every hour.
- Shutdown: desktop validation only. For mini PC always-on operation, use scripts/register_mini_pc_scheduler_tasks.ps1 so StockMonitor-Shutdown is not registered.

Do not expose admin-gui publicly.
admin-gui is local control-capable.
The separate GET-only web-view exists. Keep it read-only and expose only that surface if remote sharing is added later. Its default load is stored-data based; the manual current-business-day `장중 거래대금 확인` button may fetch Naver `priceTop` only as `Naver 장중 참고` and must not write DB rows, send Telegram, alter scheduler state, or replace KRX official stored values.
Reports are preserved as original Naver history. KRX market reference data may have been rebaselined in reviewed 10-business-date batches before migration.

First actions:
0. Follow the Next V1 Operations-PC Initial Check before running Next or DB checks.
1. Check .env exists and does not need secrets pasted into chat.
2. If this was copied as a zip, run .\scripts\verify_migration_archive.ps1 -ArchivePath <zip path> -FailOnSensitiveEntries before extracting or before trusting the copied artifact.
3. Run powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\setup_mini_pc_environment.ps1 if the target venv is not already prepared.
4. Create or edit .env on the target host; do not paste secrets into chat.
5. Run pytest -q.
6. Run python -m stock_monitor operator-status --json.
7. Run python -m stock_monitor db-verify.
8. Run python -m stock_monitor db-backup --tag post-restore so the target host has its own first backup.
9. Run python -m stock_monitor operator-settings set operation_profile mini-pc --reason mini_pc_always_on_profile --confirm, then python -m stock_monitor mini-pc-preflight --require-backup --require-env --require-mini-pc-profile.
10. Run python -m stock_monitor web-view-value-qa --recent-business-days 4 --stock-limit 20 and python -m stock_monitor web-view-browser-smoke --stock-limit 20.
11. Or run powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\verify_mini_pc_readiness.ps1 from an administrator PowerShell to execute the main verification set. Before scheduler registration, use -SkipOperatorStatus or rely on setup_mini_pc_environment.ps1, which already skips env, backup, and operator-status checks by default.
12. If scheduler tasks are missing, prefer powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\register_mini_pc_scheduler_tasks.ps1 -PythonExe .\.venv\Scripts\python.exe.
13. After registering, run powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\verify_task_scheduler_registration.ps1 -PythonExe .\.venv\Scripts\python.exe.
14. Confirm StockMonitor-Shutdown is not registered or is disabled for always-on mini PC operation.
15. If external sharing is needed, expose only Next web-view after verifying the provider Access/allow-list policy.
```

## Open Migration Questions

| Question | Current Default |
| --- | --- |
| Should `StockMonitor-Shutdown` stay enabled on mini PC? | Probably no for always-on operation. |
| Should DB be copied with all history? | Yes, unless a clean start is explicitly desired. |
| Should `.env` be copied directly? | Acceptable only if the zip is treated as sensitive. |
| Should KRX/KIS keys be added before migration? | KRX key exists locally; copy only through a sensitive `.env` handoff. KIS remains future work. |
| Should web-view be exposed remotely? | Possible later through Cloudflare Tunnel, but only the GET-only `web-view`, not `admin-gui`. |


<!-- Merged from: docs/codex/weekly-sync/WEEKLY_SYNC_GUIDE.md -->
## Weekly Mini PC Sync Guide

미니PC에서 생긴 코드/문서/테스트 변경을 본컴 소스 기준으로 주간 동기화하기 위한 행동지침입니다.

## 목적

- 미니PC는 실운영 기준이다.
- 본컴은 소스 정리, 검토, 백업, 다음 개발 기준이다.
- 미니PC 변경은 주 1회 또는 큰 수정 후 본컴으로 가져와 검토 반영한다.
- 운영 데이터와 비밀값은 코드 동기화 대상이 아니다.
- 이 채팅/작업 위치가 미니PC일 때 `handoff/mini_pc_changes/`는 본컴으로 넘길 변경 묶음을 정리하는 outbound 위치다.

## 미니PC에서 매주 작성할 파일

권장 파일명:

```text
mini-pc-sync-YYYY-MM-DD.md
```

권장 위치:

```text
handoff/mini_pc_changes/
```

## 작성 양식

```markdown
## Mini PC Sync - YYYY-MM-DD

## 1. 요약

- 이번 주 변경 목적:
- 운영 중 발견한 문제:
- 최종 상태:

## 2. 일자별 변경 내역

| 날짜 | 변경 내용 | 이유 |
| --- | --- | --- |
| YYYY-MM-DD |  |  |

## 3. 일자별 변경 파일

| 날짜 | 파일 | 변경 성격 |
| --- | --- | --- |
| YYYY-MM-DD | `src/...` | 코드 / 테스트 / 문서 / 스크립트 |

## 4. 예상했던 조치 후 나아진 점

| 조치 | 기대 효과 | 실제 확인 |
| --- | --- | --- |
|  |  |  |

## 5. 패치 후 생길 수 있을 법한 문제

| 위험 | 영향 | 확인/완화 방법 |
| --- | --- | --- |
|  |  |  |

## 6. 검증 결과

| 명령 | 결과 |
| --- | --- |
| `python -m pytest -q` |  |
| `python -m stock_monitor db-verify` |  |
| `python -m stock_monitor operator-status --json --health-exit` |  |
| `python -m stock_monitor web-view-value-qa --recent-business-days 4 --stock-limit 20` |  |

## 7. 본컴 반영 필요 파일

```text
AGENTS.md
README.md
CHANGELOG.md
docs/codex/...
src/stock_monitor/...
tests/...
scripts/...
```

## 8. 본컴 반영 제외

```text
.env
data/access_code.json
data/stock_monitor.db
data/backups/*.db
.venv/
.pytest_cache/
Stock_Moniter_migration_*.zip
Stock_Moniter_migration_*.zip.sha256
```

## 9. 특이사항

- access-code, Telegram token, KRX key, password, cookie, DB backup 원본은 기록하지 않는다.
- DB 상태를 전달해야 하면 row count, 날짜 범위, backup 파일명, SHA256만 기록한다.
```

## 압축 파일 기준

미니PC에서 본컴으로 가져올 zip은 source/code/test/docs/script 변경만 포함합니다.

포함 가능:

- `AGENTS.md`
- `README.md`
- `CHANGELOG.md`
- `.env.example`
- `pyproject.toml`
- `docs/`
- `src/`
- `tests/`
- `scripts/`
- `example/Cycle.jpg`
- `data/rotation_*.json`
- `handoff/mini_pc_changes/mini-pc-sync-YYYY-MM-DD.md`

제외:

- `.env`
- `data/access_code.json`
- `data/stock_monitor.db`
- `data/backups/`
- `data/restore-smoke/`
- `*.log`
- `.venv/`
- `.pytest_cache/`
- `Stock_Moniter_migration_*.zip`
- `Stock_Moniter_migration_*.zip.sha256`
- Telegram/KRX/access-code/password/cookie 같은 비밀값

## 본컴에서 받을 때 처리 순서

1. `handoff/mini_pc_changes/`에 zip과 sync markdown을 둔다.
2. 압축을 임시 폴더에 푼다.
3. 파일별 diff를 확인한다.
4. 실제 본문 파일에 선택 반영한다.
5. focused tests를 먼저 돌린다.
6. 전체 `python -m pytest -q`를 돌린다.
7. canonical 문서와 `CHANGELOG.md`를 현행화한다.
8. 필요하면 본컴에서 다시 미니PC 반영용 patch zip을 만든다.

## 판단 기준

- 미니PC 운영 중 수정된 내용이 항상 정답은 아니다. 본컴 반영 전 테스트와 canonical 문서 기준으로 검토한다.
- DB/운영 데이터는 source sync가 아니라 별도 backup/restore 정책으로 다룬다.
- 외부공유, access-code, admin-gui 노출, KRX broad ingest, public numeric 점수화, 투자등급, 매수·매도 신호, 매매 추천 관련 변경은 본컴 반영 전 별도 검토가 필요하다. `오늘의 관찰 후보`, `우선 확인`, `관찰 우선순위` 같은 관찰 후보 추천 문구는 canonical 허용 경계에 맞는지 확인한다.


<!-- Merged from: docs/codex/weekly-sync/WEEKLY_SYNC_PROMPT.md -->
## Weekly Mini PC Sync Prompt

아래 프롬프트를 미니PC 쪽 Codex 세션에 붙여 넣어 주간 변경 묶음을 만들 때 사용한다.

```text
{PROJECT_ROOT}만 기준으로 작업해줘.

AGENTS.md와 docs/codex/documentation-index.md를 먼저 읽고, 현재 canonical 문서 기준으로만 판단해줘.
이 폴더 밖의 다른 프로젝트나 과거 문서는 참조하지 마.

이번 작업 목표는 “이번 주 미니PC에서 생긴 변경점을 본컴 소스와 맞추기 위한 sync 묶음으로 정리”하는 것이다.

먼저 handoff/mini_pc_changes/WEEKLY_SYNC_GUIDE.md를 읽고, 그 양식에 맞춰 아래 파일을 작성해줘.

작성 파일:
handoff/mini_pc_changes/mini-pc-sync-YYYY-MM-DD.md

반드시 포함할 내용:
1. 일자별 변경 내역
2. 일자별 변경 파일
3. 예상했던 조치 후 나아진 점
4. 패치 후 생길 수 있을 법한 문제
5. 검증 결과
6. 본컴 반영 필요 파일
7. 본컴 반영 제외 파일

변경 파일 판단 기준:
- source/code/test/docs/script 변경만 포함
- 운영 DB, backup, .env, access-code, token/key/password/cookie는 제외
- DB 상태를 설명해야 하면 row count, 날짜 범위, backup 파일명, SHA256만 기록

가능하면 아래 명령으로 현재 상태를 확인해줘.

python -m pytest -q
python -m stock_monitor db-verify
python -m stock_monitor operator-status --json --health-exit
python -m stock_monitor web-view-value-qa --recent-business-days 4 --stock-limit 20

그 다음 mini-pc-sync-YYYY-MM-DD.md의 “본컴 반영 필요 파일” 목록 기준으로 source/code/test/docs/script 파일만 zip으로 묶어줘.

압축 파일명:
handoff/mini_pc_changes/mini_pc_sync_YYYY-MM-DD.zip

SHA256 파일명:
handoff/mini_pc_changes/mini_pc_sync_YYYY-MM-DD.zip.sha256

zip 포함 가능:
- AGENTS.md
- README.md
- CHANGELOG.md
- .env.example
- pyproject.toml
- docs/
- src/
- tests/
- scripts/
- example/Cycle.jpg
- data/rotation_*.json
- handoff/mini_pc_changes/mini-pc-sync-YYYY-MM-DD.md

zip 제외:
- .env
- data/access_code.json
- data/stock_monitor.db
- data/backups/
- data/restore-smoke/
- *.log
- .venv/
- .pytest_cache/
- Stock_Moniter_migration_*.zip
- Stock_Moniter_migration_*.zip.sha256
- Telegram token
- KRX key
- password
- cookie
- access-code material

주의:
- public numeric 점수/투자등급/매수·매도 신호/매매 추천이 섞인 변경은 별도 위험으로 표시해. `오늘의 관찰 후보`, `우선 확인`, `관찰 우선순위` 같은 관찰 후보 추천 문구는 허용 경계 안에서 검토해.
- admin-gui 외부 노출, 0.0.0.0 바인딩, Cloudflare tunnel target 변경은 별도 위험으로 표시해.
- KRX Data Marketplace broad ingest 관련 변경은 별도 위험으로 표시해.
- 미니PC 운영 중 임시로 고친 내용이라도 본컴 반영 전 검토가 필요하므로 “왜 바꿨는지”를 반드시 적어.

최종 보고:
핵심 변경:
- 작성한 sync 문서
- 생성한 zip/sha256 경로

검증:
- 실행한 명령과 결과

남은 작업:
- 본컴에서 확인해야 할 diff/주의사항
```


## Public source release boundary
The public branch deliberately excludes machine-specific authority, provider receipts, owner policies, runtime data, keys and scheduler registrations. Review public-release-safety.md before separately preparing any private deployment. A clean public source checkout does not establish operation or authorize production changes.

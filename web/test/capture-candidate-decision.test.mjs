import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { backup, DatabaseSync } from "node:sqlite";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { once } from "node:events";
import os from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  captureCandidateDecision,
  captureTriggerReference,
  openCandidateDecisionSnapshot,
  parseCaptureArguments,
  validateCapturedCandidateSource,
  withCandidateDecisionCaptureLock,
  writeCaptureAttempt,
} from "../scripts/capture-candidate-decision.mjs";
import { readCandidateDecision, readCandidateDecisionForTrigger, readCandidateDecisionTimeline, sealCandidateDecision, writeCandidateDecision } from "../src/server/candidate-decision-ledger.ts";

const valid = ["--db", "data/stock_monitor.db", "--ledger", ".candidate-decisions", "--date", "2026-12-02", "--phase", "INITIAL"];

test("zero-summary INITIAL readiness needs the empty marker on the matching Poll event", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE operation_events (id INTEGER, event_time TEXT, component TEXT, event_type TEXT, status TEXT, business_date TEXT, detail TEXT)");
    const insert = db.prepare("INSERT INTO operation_events VALUES (?, ?, ?, ?, ?, ?, ?)");
    const token = "a".repeat(32);
    const sourceTime = "2026-12-02T09:00:00+09:00";
    const triggerTime = "2026-12-02T09:00:01+09:00";
    insert.run(1, sourceTime, "poll", "manual-poll", "success", null, "candidate_capture_token=" + token);
    insert.run(2, triggerTime, "poll", "candidate-decision-ready", "success", "2026-12-02", JSON.stringify({
      source_event_id: 1, source_event_time: sourceTime, source_status: "success", source_capture_token: token,
      api_item_parse_errors: 0, summary_count: 0, empty_population_confirmed: true, api_response_unverified: false,
    }));
    const options = { requireEvent: true, eventId: 2, date: "2026-12-02", phase: "INITIAL" };
    assert.throws(() => captureTriggerReference(db, options, triggerTime), /correlated Poll result/);
    db.exec("UPDATE operation_events SET detail = detail || '; empty_population_confirmed=1' WHERE id = 1");
    assert.equal(captureTriggerReference(db, options, triggerTime).detail.empty_population_confirmed, true);
    db.exec("UPDATE operation_events SET detail = detail || '; api_response_unverified=1' WHERE id = 1");
    assert.throws(() => captureTriggerReference(db, options, triggerTime), /unverified report response/);
  } finally {
    db.close();
  }
});

test("INITIAL accepts zero, one, or two selections from verified inputs", () => {
  const population = [{ stock_code: "000001" }, { stock_code: "000002" }];
  const events = { detail: { summary_count: 2, api_item_parse_errors: 0, api_response_unverified: false } };
  for (const top2 of [[], ["000001"], ["000001", "000002"]]) {
    const source = { population, top2, excluded_missing_code_count: 0 };
    assert.deepEqual(validateCapturedCandidateSource(source, "INITIAL", events), source);
  }
  const zero = { population: [], top2: [], excluded_missing_code_count: 0 };
  const empty = { detail: { summary_count: 0, api_item_parse_errors: 0, empty_population_confirmed: true, api_response_unverified: false } };
  assert.deepEqual(validateCapturedCandidateSource(zero, "INITIAL", empty), zero);
  assert.throws(() => validateCapturedCandidateSource(zero, "INITIAL", events), /population/i);
  assert.throws(() => validateCapturedCandidateSource(zero, "INITIAL", { detail: { ...empty.detail, empty_population_confirmed: false } }), /empty/i);
  assert.throws(() => validateCapturedCandidateSource({ population, top2: [], excluded_missing_code_count: 0 }, "INITIAL",
    { detail: { ...events.detail, api_item_parse_errors: 1 } }), /incomplete/i);
  assert.throws(() => validateCapturedCandidateSource({ population, top2: [], excluded_missing_code_count: 0 }, "INITIAL",
    { detail: { summary_count: 2, api_item_parse_errors: 0 } }), /incomplete/i);
  const uncoded = { ...zero, excluded_missing_code_count: 1 };
  assert.deepEqual(validateCapturedCandidateSource(uncoded, "INITIAL", { detail: { ...events.detail, summary_count: 1 } }), uncoded);
});

test("CLOSE preserves a verified zero but rejects unavailable reassessment", () => {
  const empty = { population: [], top2: [], close_top2: null, excluded_missing_code_count: 0 };
  const events = { detail: { summary_count: 0 }, source: { detail: "candidate_targets=0; candidate_missing=0; missing_domains=stock_universe" } };
  const initial = { ...empty, origin: "CAPTURED", data_completeness: { reports: "COMPLETE" } };
  assert.deepEqual(validateCapturedCandidateSource(empty, "CLOSE", events, initial).close_top2, []);
  assert.throws(() => validateCapturedCandidateSource(empty, "CLOSE", events), /empty/i);
  const population = [{ stock_code: "000001", receipts: [
    { reference: "toss-baseline:2026-12-02:000001" },
    { reference: "toss-flow:2026-12-02:000001:외국인" },
    { reference: "toss-flow:2026-12-02:000001:기관" },
  ] }];
  const complete = { detail: { summary_count: 1 }, source: { detail: "candidate_targets=1; candidate_missing=0" } };
  const unavailable = { ...empty, population };
  assert.throws(() => validateCapturedCandidateSource(unavailable, "CLOSE", complete), /reassessment/i);
  const calculated = { ...unavailable, close_top2: [] };
  assert.deepEqual(validateCapturedCandidateSource(calculated, "CLOSE", complete).close_top2, []);
  assert.throws(() => validateCapturedCandidateSource({
    ...calculated, population: [{ stock_code: "000001", receipts: population[0].receipts.slice(0, 2) }],
  }, "CLOSE", complete), /reassessment/i);
  assert.throws(() => validateCapturedCandidateSource(calculated, "CLOSE",
    { ...complete, source: { detail: "candidate_targets=1; candidate_missing=1" } }), /reassessment/i);
  const partial = { ...calculated, top2: ["000001"], close_top2: ["000001"] };
  assert.deepEqual(validateCapturedCandidateSource(partial, "CLOSE",
    { ...complete, source: { detail: "candidate_targets=1; candidate_missing=1" } }), partial);
  assert.throws(() => validateCapturedCandidateSource({
    ...partial, population: [{ stock_code: "000001", receipts: population[0].receipts.slice(0, 2) }],
  }, "CLOSE", complete), /committed coverage/i);
});

test("capture CLI requires explicit database, ledger, date and phase", () => {
  assert.deepEqual(parseCaptureArguments(valid), {
    db: "data/stock_monitor.db", ledger: ".candidate-decisions", date: "2026-12-02", phase: "INITIAL", record: false,
    requireEvent: false, eventId: null, closedObservations: [],
  });
  assert.equal(parseCaptureArguments([...valid, "--record"]).record, true);
  assert.throws(() => parseCaptureArguments([...valid, "--require-event", "--event-id", "1"]), /requires --record/);
  assert.equal(parseCaptureArguments([
    ...valid.map((value) => value === "2026-12-02" ? "2027-01-04" : value),
    "--record", "--require-event", "--event-id", "1",
  ]).date, "2027-01-04");
  assert.equal(parseCaptureArguments(["--help"]).help, true);
  assert.deepEqual(parseCaptureArguments([
    ...valid.map((value) => value === "INITIAL" ? "CLOSE" : value),
    "--record", "--close-observation", "A005930", "--closure-reason", "자료 수집 종료",
  ]).closedObservations, [{ stock_code: "A005930", reason: "자료 수집 종료" }]);
});

test("capture CLI rejects implicit, invalid, duplicate and unknown inputs", () => {
  assert.throws(() => parseCaptureArguments([]), /Usage/);
  assert.throws(() => parseCaptureArguments(valid.slice(0, -2)), /Usage/);
  assert.throws(() => parseCaptureArguments(valid.map((value) => value === "2026-12-02" ? "2027-01-04" : value)), /Usage/);
  assert.throws(() => parseCaptureArguments(valid.map((value) => value === "2026-12-02" ? "2026-08-17" : value)), /Usage/);
  assert.throws(() => parseCaptureArguments([...valid, "--date", "2026-12-02"]), /only once/);
  assert.throws(() => parseCaptureArguments([...valid, "--send"]), /Unknown argument/);
  assert.throws(() => parseCaptureArguments([...valid, "--closure-reason", "missing code"]), /must follow/);
  assert.throws(() => parseCaptureArguments([...valid, "--close-observation", "000001", "--closure-reason"]), /requires CODE/);
});

test("record capture refuses a non-development database before opening it", async () => {
  await assert.rejects(() => captureCandidateDecision([
    "--db", "data/not-development.db", "--ledger", ".candidate-decisions", "--date", "2026-12-02", "--phase", "INITIAL", "--record",
  ]), /DESK development database/);
});

test("worker records explicit calendar blocks before opening the DB", async () => {
  const ledger = mkdtempSync(join(os.tmpdir(), "candidate-calendar-"));
  const previous = process.env.STOCK_MONITOR_HOLIDAYS;
  process.env.STOCK_MONITOR_HOLIDAYS = "2026-12-02,2027-01-04";
  try {
    for (const [date, message] of [["2026-12-02", /market closure/], ["2027-01-05", /year is unapproved/]]) {
      const result = await captureCandidateDecision([
        "--db", "data/stock_monitor.db", "--ledger", ledger, "--date", date,
        "--phase", "INITIAL", "--record", "--require-event", "--event-id", "1",
      ]);
      assert.equal(result.outcome.status, "BLOCKED_CALENDAR");
      assert.match(result.outcome.reason, message);
    }
    const sealed = capturedDecision();
    const { path } = writeCandidateDecision(ledger, sealed);
    const stored = readFileSync(path, "utf8");
    const retry = await captureCandidateDecision([
      "--db", "data/stock_monitor.db", "--ledger", ledger, "--date", sealed.business_date,
      "--phase", sealed.phase, "--record", "--require-event", "--event-id", "7",
    ]);
    assert.equal(retry.status, "existing");
    assert.equal(readFileSync(path, "utf8"), stored);
  } finally {
    if (previous === undefined) delete process.env.STOCK_MONITOR_HOLIDAYS;
    else process.env.STOCK_MONITOR_HOLIDAYS = previous;
    rmSync(ledger, { recursive: true, force: true });
  }
});

test("capture pins committed WAL rows without blocking a concurrent writer", () => {
  const root = mkdtempSync(join(os.tmpdir(), "candidate-capture-wal-"));
  const databasePath = join(root, "stock_monitor.db");
  const writer = new DatabaseSync(databasePath);
  let reader;
  try {
    writer.exec("PRAGMA journal_mode = WAL; PRAGMA user_version = 13; CREATE TABLE probe (value TEXT);");
    writer.prepare("INSERT INTO probe VALUES (?)").run("before");
    assert.ok(statSync(`${databasePath}-wal`).size > 0);

    reader = openCandidateDecisionSnapshot(databasePath);
    assert.equal(reader.db.prepare("SELECT value FROM probe").get().value, "before");
    writer.prepare("INSERT INTO probe VALUES (?)").run("after");
    assert.equal(writer.prepare("SELECT COUNT(*) AS count FROM probe").get().count, 2);
    assert.equal(reader.db.prepare("SELECT COUNT(*) AS count FROM probe").get().count, 1);
    assert.throws(() => reader.db.exec("INSERT INTO probe VALUES ('blocked')"));
  } finally {
    if (reader) {
      reader.db.exec("ROLLBACK");
      reader.db.close();
    }
    writer.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function capturedDecision() {
  const capturedAt = "2026-12-02T09:05:00.000+09:00";
  return sealCandidateDecision({
    business_date: "2026-12-02",
    phase: "INITIAL",
    origin: "CAPTURED",
    captured_at: capturedAt,
    decision_as_of: capturedAt,
    policy_version: "stored-candidate-evidence-v1",
    selector_revision: "test-revision",
    capture_event_reference: {
      event_id: 7,
      component: "poll",
      event_type: "candidate-decision-ready",
      status: "success",
      event_time: capturedAt,
    },
    capture_outcome: "COMPLETE",
    data_completeness: {
      reports: "COMPLETE", news: "NOT_RECORDED", toss_price: "NOT_RECORDED",
      toss_flow: "NOT_RECORDED", close_snapshot: "NOT_RECORDED",
    },
    selection_basis: "stored_candidate_evidence",
    selection_event_at: null,
    top2: ["000001"],
    close_top2: ["000001"],
    capture_trigger_event_reference: {
      event_id: 7,
      component: "poll",
      event_type: "candidate-decision-ready",
      status: "success",
      event_time: capturedAt,
    },
    population: [{
      stock_code: "000001",
      stock_name: "삼성전자",
      fallback_rank: 1,
      sort_tuple: {
        eligible: true, value_signal: 1, signal: 1, density: 1,
        report_count: 1, broker_count: 1, turnover: 1, stock_code: "000001",
      },
      why_notable: ["리포트"],
      missing_information: [],
      report_count: 1,
      broker_count: 1,
      broker_targets: [],
      adverse_news: [],
      news_complete: false,
      receipts: [{ kind: "REPORT", reference: "report:1", received_at: "2026-12-02T09:00:00+09:00" }],
    }],
    excluded_missing_code_count: 0,
    closed_observations: [],
  });
}

test("empty INITIAL and CLOSE remain separate and idempotent when the ledger is reopened", () => {
  const root = mkdtempSync(join(os.tmpdir(), "candidate-capture-empty-"));
  try {
    const { schema_version, decision_id, input_hash, result_hash, observations, ...input } = capturedDecision();
    const initial = sealCandidateDecision({ ...input, population: [], top2: [], close_top2: null });
    const close = sealCandidateDecision({
      ...input, phase: "CLOSE", population: [], top2: [], close_top2: [],
      capture_outcome: "PARTIAL",
      data_completeness: { ...input.data_completeness, close_snapshot: "PARTIAL" },
      capture_event_reference: {
        event_id: 8, component: "toss-market-context", event_type: "capture", status: "partial",
        event_time: input.decision_as_of,
      },
      capture_trigger_event_reference: {
        event_id: 9, component: "candidate-decision", event_type: "capture-ready", status: "success",
        event_time: input.decision_as_of,
      },
      initial_comparison: {
        initial_decision_id: initial.decision_id, status: "COMPARED", initial_top2: [], close_top2: [],
        added: [], removed: [], order_changed: false,
      },
    });
    assert.equal(writeCandidateDecision(root, initial).status, "written");
    assert.equal(writeCandidateDecision(root, close).status, "written");
    assert.equal(writeCandidateDecision(root, initial).status, "existing");
    assert.equal(writeCandidateDecision(root, close).status, "existing");
    assert.deepEqual(readCandidateDecisionForTrigger(root, input.business_date, "INITIAL", 7)?.top2, []);
    assert.deepEqual(readCandidateDecisionForTrigger(root, input.business_date, "CLOSE", 9)?.close_top2, []);
    assert.equal(readCandidateDecisionForTrigger(root, input.business_date, "CLOSE", 7), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("real Node workers persist success, failure and independent phase outcomes", async (t) => {
  const webRoot = fileURLToPath(new URL("..", import.meta.url));
  const root = mkdtempSync(join(webRoot, ".candidate-worker-"));
  const ledger = join(root, "ledger");
  const date = "2026-12-02";
  const script = join(root, "web", "scripts", "capture-candidate-decision.mjs");
  const dbPath = join(root, "data", "stock_monitor.db");
  const workerPreload = (time, code = "") => "data:text/javascript," + encodeURIComponent(`
    import { mock } from "node:test";
    mock.timers.enable({ apis: ["Date"], now: new Date(${JSON.stringify(time)}) });
    ${code}
  `);
  const frozenTime = workerPreload(date + "T21:00:00+09:00");
  const runWorker = async (phase, eventId, ledgerPath = ledger, preload = frozenTime, workerDate = date) => {
    const child = spawn(process.execPath, [
      "--conditions=react-server", "--experimental-strip-types", "--import", preload, script,
      "--db", dbPath, "--ledger", ledgerPath, "--date", workerDate, "--phase", phase, "--record", "--require-event", "--event-id", String(eventId),
    ], { cwd: root, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, STOCK_MONITOR_HOLIDAYS: "" } });
    let output = "";
    let errors = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { errors += chunk; });
    const [exitCode] = await once(child, "close");
    assert.match(errors, /capture worker started/);
    return { exitCode, errors, result: output ? JSON.parse(output) : null };
  };
  const receipt = (phase, id, ledgerPath = ledger, workerDate = date) => JSON.parse(readFileSync(join(ledgerPath, ".attempts", workerDate, phase, `${id}.json`), "utf8"));
  const recordInitialReady = (ledgerPath, token, readyDate = date) => {
    const python = spawnSync("python", ["-c", `
from datetime import date, datetime
from pathlib import Path
from time import perf_counter
from unittest.mock import patch
import json, sys
from stock_monitor import cli
from stock_monitor.config import RuntimeConfig
from stock_monitor.db.repository import StockMonitorRepository
ready_date = date.fromisoformat(sys.argv[3])
class FrozenTime(datetime):
    @classmethod
    def now(cls, tz=None):
        return datetime.fromisoformat(ready_date.isoformat() + "T09:05:00+09:00")
root = Path(sys.argv[1])
config = RuntimeConfig.from_env(root_dir=root, db_path=root / "data/stock_monitor.db")
repository = StockMonitorRepository(config.db_path)
started = perf_counter()
with patch.object(cli, "datetime", FrozenTime):
    ready = cli._record_candidate_decision_ready(
        config, repository, business_date=ready_date, phase="INITIAL",
        not_before=datetime.fromisoformat(ready_date.isoformat() + "T09:00:00+09:00"),
        source_event_token=sys.argv[2],
    )
print(json.dumps({"ready": ready, "preparation_elapsed_ms": (perf_counter() - started) * 1000}))
`, root, token, readyDate], {
      env: { ...process.env, PYTHONPATH: resolve(webRoot, "..", "src"), STOCK_MONITOR_HOLIDAYS: "",
        STOCK_MONITOR_CANDIDATE_TRACKING_LEDGER: ledgerPath, STOCK_MONITOR_CANDIDATE_LIFECYCLE_CAPTURE: "1" },
      encoding: "utf8",
    });
    if (python.status !== 0) throw new Error(python.error?.message ?? python.stderr);
    return { ...JSON.parse(python.stdout), stderr: python.stderr };
  };
  const recordCloseReady = (ledgerPath, token) => {
    const python = spawnSync("python", ["-c", `
from datetime import date, datetime
from pathlib import Path
from unittest.mock import patch
import json, sys
from stock_monitor import cli
from stock_monitor.config import RuntimeConfig
from stock_monitor.db.repository import StockMonitorRepository
class FrozenTime(datetime):
    @classmethod
    def now(cls, tz=None):
        return datetime.fromisoformat("2026-12-02T20:06:01+09:00")
root = Path(sys.argv[1])
config = RuntimeConfig.from_env(root_dir=root, db_path=root / "data/stock_monitor.db")
repository = StockMonitorRepository(config.db_path)
with patch.object(cli, "datetime", FrozenTime):
    print(json.dumps(cli._record_candidate_decision_ready(
        config, repository, business_date=date(2026, 12, 2), phase="CLOSE", source_event_token=sys.argv[2],
    )))
`, root, token], {
      env: { ...process.env, PYTHONPATH: resolve(webRoot, "..", "src"), STOCK_MONITOR_HOLIDAYS: "",
        STOCK_MONITOR_CANDIDATE_TRACKING_LEDGER: ledgerPath, STOCK_MONITOR_CANDIDATE_LIFECYCLE_CAPTURE: "1" },
      encoding: "utf8",
    });
    if (python.status !== 0) throw new Error(python.error?.message ?? python.stderr);
    const ready = JSON.parse(python.stdout);
    assert.match(JSON.parse(ready.detail).close_input_proof.sha256, /^[a-f0-9]{64}$/);
    return ready.id;
  };
  try {
    mkdirSync(resolve(script, ".."), { recursive: true });
    cpSync(join(webRoot, "scripts", "capture-candidate-decision.mjs"), script);
    cpSync(join(webRoot, "src"), join(root, "web", "src"), { recursive: true });
    const python = spawnSync("python", ["-c", `
from pathlib import Path
import sys
from stock_monitor.db.repository import StockMonitorRepository
repository = StockMonitorRepository(Path(sys.argv[1]))
repository.initialize()
repository.enable_wal_mode()
`, dbPath], { env: { ...process.env, PYTHONPATH: resolve(webRoot, "..", "src") }, encoding: "utf8" });
    assert.equal(python.status, 0, python.error?.message ?? python.stderr);
    const producer = new DatabaseSync(dbPath);
    try {
      const insert = producer.prepare("INSERT INTO operation_events (id, event_time, component, event_type, status, business_date, detail) VALUES (?, ?, ?, ?, ?, ?, ?)");
      const token = "d".repeat(32);
      const pollAt = date + "T09:00:00+09:00";
      const closeAt = date + "T20:06:00+09:00";
      insert.run(1, pollAt, "poll", "manual-poll", "success", date,
        `candidate_capture_token=${token}; api_item_parse_errors=0; api_raw_item_count=0; api_empty_response_confirmed=1; api_response_unverified=0; empty_population_confirmed=1; candidate_rows_count=0`);
      insert.run(3, closeAt, "toss-market-context", "capture", "partial", date,
        "candidate_capture_token=empty-capture; candidate_targets=0; candidate_missing=0; candidate_field_receipts={}");
      insert.run(4, closeAt, "toss-market-context", "capture", "partial", date,
        "candidate_capture_token=empty-capture-2; candidate_targets=0; candidate_missing=0; candidate_field_receipts={}");
      const initialReady = recordInitialReady(ledger, token);
      assert.ok(initialReady.ready, initialReady.stderr);
      const initialReadyDetail = JSON.parse(initialReady.ready.detail);
      assert.match(initialReadyDetail.initial_input_proof.sha256, /^[a-f0-9]{64}$/);
      if (process.env.STOCK_MONITOR_TEST_DIAGNOSTICS === "1") {
        t.diagnostic(`Synthetic INITIAL proof preparation: ${initialReady.preparation_elapsed_ms.toFixed(2)} ms`);
      }
      const missing = await runWorker("INITIAL", 99);
      assert.equal(missing.exitCode, 1);
      assert.match(receipt("INITIAL", 99).error, /readiness event is missing/);
      assert.equal(receipt("INITIAL", 99).status, "FAILED");

      const duplicate = await Promise.all([runWorker("INITIAL", initialReady.ready.id), runWorker("INITIAL", initialReady.ready.id)]);
      for (const worker of duplicate) assert.equal(worker.exitCode, 0, worker.errors);
      assert.deepEqual(duplicate.map(({ result }) => result.status).sort(), ["existing", "written"]);
      assert.equal(receipt("INITIAL", initialReady.ready.id).status, "COMPLETE");
      assert.deepEqual(readCandidateDecision(ledger, date, "INITIAL").top2, []);
      assert.equal(readdirSync(join(ledger, date, "INITIAL")).length, 1);

      const emptyIds = [recordCloseReady(ledger, "empty-capture"), recordCloseReady(ledger, "empty-capture-2")];
      const different = await Promise.all(emptyIds.map((id) => runWorker("CLOSE", id)));
      for (const worker of different) assert.equal(worker.exitCode, 0, worker.errors);
      assert.deepEqual(different.map(({ result }) => result.status).sort(), ["skipped", "written"]);
      assert.deepEqual(emptyIds.map((id) => receipt("CLOSE", id).status).sort(), ["PARTIAL", "SKIPPED_ALREADY_CAPTURED"]);
      assert.deepEqual(readCandidateDecision(ledger, date, "CLOSE").close_top2, []);
      assert.equal(readdirSync(join(ledger, date, "CLOSE")).length, 1);

      const restoredDatabase = join(root, "restored.db");
      const restoredLedger = join(root, "restored-ledger");
      await backup(producer, restoredDatabase);
      cpSync(ledger, restoredLedger, { recursive: true });
      const restored = openCandidateDecisionSnapshot(restoredDatabase, { requireWal: false });
      try {
        const [day] = readCandidateDecisionTimeline(restoredLedger, date);
        assert.deepEqual(day, readCandidateDecisionTimeline(ledger, date)[0]);
        for (const decision of [day.initial, day.close]) {
          const trigger = decision.capture_trigger_event_reference;
          assert.equal(restored.db.prepare("SELECT event_time FROM operation_events WHERE id = ?")
            .get(trigger.event_id).event_time, trigger.event_time);
        }
      } finally {
        restored.db.close();
      }

      const codes = ["000001", "000002", "000003"];
      const receiptTime = date + "T20:05:00+09:00";
      const field = (value) => ({ value, received_at: receiptTime, source: "toss_openapi", source_observed_at: null });
      const manifest = {};
      for (const [index, code] of codes.entries()) {
        producer.prepare(`INSERT INTO daily_stock_summaries
          (business_date, stock_name, stock_code, mention_count, broker_display, target_price_min, target_price_max, dominant_opinion, generated_at)
          VALUES (?, ?, ?, 2, 'A, B', 120, 120, 'N/A', ?)`).run(date, code, code, receiptTime);
        for (const broker of ["A", "B"]) {
          producer.prepare(`INSERT INTO reports
            (business_date, identity_key, stock_name, stock_code, title, broker_name, published_at, collected_at, opinion_normalized, target_price_value)
            VALUES (?, ?, ?, ?, 'Stored report', ?, ?, ?, 'N/A', 120)`).run(date, code + broker, code, code, broker, pollAt, pollAt);
        }
        producer.prepare(`INSERT INTO stock_market_daily
          (business_date, stock_code, stock_name, market, close_price, turnover, fetched_at, source)
          VALUES (?, ?, ?, 'KOSPI', 100, ?, ?, 'toss_openapi')`).run(date, code, code, 3000 - index * 1000, receiptTime);
        producer.prepare(`INSERT INTO toss_priority_quote_baselines
          (business_date, stock_code, baseline_time, last_price, currency, source, fetched_at)
          VALUES (?, ?, '20:00', 100, 'KRW', 'toss_openapi', ?)`).run(date, code, receiptTime);
        for (const investor of ["외국인", "기관"]) {
          producer.prepare(`INSERT INTO stock_investor_flow_daily
            (business_date, stock_code, investor_type, net_buy_volume, fetched_at, source)
            VALUES (?, ?, ?, 10, ?, 'toss_openapi')`).run(date, code, investor, receiptTime);
        }
        manifest[code] = {
          market_price: field(100), turnover: field(3000 - index * 1000), baseline: field(100),
          foreigner_flow: field(10), institution_flow: field(10),
        };
      }
      const addTossSource = (token, coverage, missing) => insert.run(null, closeAt, "toss-market-context", "capture", "partial", date,
        `candidate_capture_token=${token}; candidate_targets=3; candidate_missing=${missing}; candidate_field_receipts=${JSON.stringify(coverage)}`);
      addTossSource("three-candidates", manifest, 0);
      const original = join(root, "original");
      const eventId = recordCloseReady(original, "three-candidates");
      const first = await runWorker("CLOSE", eventId, original);
      assert.equal(first.exitCode, 0, first.errors);
      assert.deepEqual(first.result.close_top2, codes.slice(0, 2));
      const rawDetail = producer.prepare("SELECT detail FROM operation_events WHERE id = ?").get(eventId).detail;
      const verifiedDetail = JSON.parse(rawDetail);
      assert.equal(readCandidateDecision(original, date, "CLOSE").close_input_sha256, verifiedDetail.close_input_proof.sha256);
      const { close_input_proof, ...unboundDetail } = verifiedDetail;
      const legacyId = Number(insert.run(null, date + "T20:06:01+09:00", "candidate-decision", "capture-ready", "success", date,
        JSON.stringify(unboundDetail)).lastInsertRowid);
      const legacyLedger = join(root, "unbound-ready-event");
      const legacy = await runWorker("CLOSE", legacyId, legacyLedger);
      assert.equal(legacy.exitCode, 1);
      assert.match(legacy.errors, /lacks a valid producer input proof/);
      assert.equal(readCandidateDecision(legacyLedger, date, "CLOSE"), null);
      const delayedLedger = join(root, "delayed");
      writeCandidateDecision(delayedLedger, capturedDecision());
      const delayed = await runWorker("CLOSE", eventId, delayedLedger, workerPreload(date + "T23:50:00+09:00"));
      assert.equal(delayed.exitCode, 0, delayed.errors);
      assert.deepEqual(readFileSync(delayed.result.path), readFileSync(first.result.path));
      assert.equal(readCandidateDecision(delayedLedger, date, "CLOSE").initial_comparison.status, "INITIAL_MISSING");

      const crashLedger = join(root, "crash-after-publication");
      const crashed = await runWorker("CLOSE", eventId, crashLedger, workerPreload(date + "T21:00:00+09:00", `
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        const link = fs.linkSync;
        fs.linkSync = (source, target) => {
          link(source, target);
          if (target.endsWith(".json")) process.exit(17);
        };
        syncBuiltinESMExports();
      `));
      assert.equal(crashed.exitCode, 17);
      assert.equal(receipt("CLOSE", eventId, crashLedger).status, "RUNNING");
      assert.equal(readCandidateDecisionForTrigger(crashLedger, date, "CLOSE", eventId).decision_id, first.result.decision_id);
      const recovered = await runWorker("CLOSE", eventId, crashLedger);
      assert.equal(recovered.result.status, "existing");
      assert.equal(receipt("CLOSE", eventId, crashLedger).previous_status, "INTERRUPTED");

      const cleanupLedger = join(root, "cleanup-failure");
      const cleanup = await runWorker("CLOSE", eventId, cleanupLedger, workerPreload(date + "T21:00:00+09:00", `
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        const unlink = fs.unlinkSync;
        fs.unlinkSync = (path) => {
          if (path.endsWith(".tmp") && !path.includes(".attempts")) throw Object.assign(new Error("simulated cleanup error"), { code: "EPERM" });
          unlink(path);
        };
        syncBuiltinESMExports();
      `));
      assert.equal(cleanup.exitCode, 0, cleanup.errors);
      assert.equal(cleanup.result.cleanup_error, "EPERM");
      assert.equal(receipt("CLOSE", eventId, cleanupLedger).status, "PARTIAL");
      assert.deepEqual(readFileSync(cleanup.result.path), readFileSync(first.result.path));

      const finalLedger = join(root, "final-receipt-failure");
      const final = await runWorker("CLOSE", eventId, finalLedger, workerPreload(date + "T21:00:00+09:00", `
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        const rename = fs.renameSync;
        fs.renameSync = (source, destination) => {
          if (destination.includes(".attempts") && JSON.parse(fs.readFileSync(source, "utf8")).status === "PARTIAL") {
            throw Object.assign(new Error("simulated final receipt error"), { code: "EPERM" });
          }
          rename(source, destination);
        };
        syncBuiltinESMExports();
      `));
      assert.equal(final.exitCode, 0, final.errors);
      assert.match(final.result.attempt_error, /simulated final receipt error/);
      assert.match(final.errors, /is published\. Final attempt receipt failed/);
      assert.equal(receipt("CLOSE", eventId, finalLedger).status, "RUNNING");
      assert.deepEqual(readFileSync(final.result.path), readFileSync(first.result.path));
      const reconciled = await runWorker("CLOSE", eventId, finalLedger);
      assert.equal(reconciled.result.status, "existing");
      assert.equal(reconciled.result.decision_id, first.result.decision_id);
      assert.equal(receipt("CLOSE", eventId, finalLedger).status, "PARTIAL");

      const lateReceipt = date + "T20:08:00+09:00";
      const mutate = async (label, change, restore) => {
        const changedLedger = join(root, label);
        producer.exec(change);
        try {
          const changed = await runWorker("CLOSE", eventId, changedLedger);
          assert.equal(changed.exitCode, 1, JSON.stringify(changed.result));
          assert.equal(receipt("CLOSE", eventId, changedLedger).status, "FAILED");
          assert.match(changed.errors, /CLOSE input/);
          assert.equal(readCandidateDecision(changedLedger, date, "CLOSE"), null);
          const retry = await runWorker("CLOSE", eventId, original);
          assert.equal(retry.result.decision_id, first.result.decision_id);
          assert.equal(retry.result.status, "existing");
        } finally {
          producer.exec(restore);
        }
      };
      await mutate("selected-turnover", `UPDATE stock_market_daily SET turnover=9000, fetched_at='${lateReceipt}' WHERE stock_code='000001'`,
        `UPDATE stock_market_daily SET turnover=3000, fetched_at='${receiptTime}' WHERE stock_code='000001'`);
      await mutate("unselected-turnover", "UPDATE stock_market_daily SET turnover=9000 WHERE stock_code='000003'",
        "UPDATE stock_market_daily SET turnover=1000 WHERE stock_code='000003'");
      await mutate("price", "UPDATE stock_market_daily SET close_price=101 WHERE stock_code='000001'",
        "UPDATE stock_market_daily SET close_price=100 WHERE stock_code='000001'");
      await mutate("baseline-price", "UPDATE toss_priority_quote_baselines SET last_price=101 WHERE stock_code='000002'",
        "UPDATE toss_priority_quote_baselines SET last_price=100 WHERE stock_code='000002'");
      await mutate("foreign-flow", "UPDATE stock_investor_flow_daily SET net_buy_volume=11 WHERE stock_code='000002' AND investor_type='외국인'",
        "UPDATE stock_investor_flow_daily SET net_buy_volume=10 WHERE stock_code='000002' AND investor_type='외국인'");
      await mutate("institution-flow", "UPDATE stock_investor_flow_daily SET net_buy_volume=11 WHERE stock_code='000003' AND investor_type='기관'",
        "UPDATE stock_investor_flow_daily SET net_buy_volume=10 WHERE stock_code='000003' AND investor_type='기관'");
      await mutate("other-selector-input", "UPDATE stock_market_daily SET volume=200 WHERE stock_code='000001'",
        "UPDATE stock_market_daily SET volume=NULL WHERE stock_code='000001'");
      await mutate("deleted-baseline", "DELETE FROM toss_priority_quote_baselines WHERE stock_code='000003'",
        `INSERT INTO toss_priority_quote_baselines (business_date, stock_code, baseline_time, last_price, currency, source, fetched_at)
         VALUES ('${date}', '000003', '20:00', 100, 'KRW', 'toss_openapi', '${receiptTime}')`);

      manifest["000003"].institution_flow = null;
      addTossSource("partial-capture", manifest, 1);
      const partialLedger = join(root, "genuine-partial");
      const readinessCount = () => producer.prepare("SELECT COUNT(*) AS count FROM operation_events WHERE event_type = 'capture-ready'").get().count;
      const countBefore = readinessCount();
      assert.throws(() => recordCloseReady(partialLedger, "partial-capture"), /producer receipt for 000003 institution_flow/);
      assert.equal(readinessCount(), countBefore);
      producer.exec("DELETE FROM stock_investor_flow_daily WHERE stock_code='000003' AND investor_type='기관'");
      const partialId = recordCloseReady(partialLedger, "partial-capture");
      const partial = await runWorker("CLOSE", partialId, partialLedger);
      assert.equal(partial.exitCode, 0, partial.errors);
      assert.equal(partial.result.capture_outcome, "PARTIAL");
      assert.deepEqual(partial.result.close_top2, codes.slice(0, 2));

      const initialDate = "2026-12-03";
      const initialCodes = ["000001", "000002", "000003"];
      const reportCounts = [3, 3, 3];
      const initialTime = initialDate + "T09:00:00+09:00";
      const summaryTime = initialDate + "T09:04:00+09:00";
      const reportTime = initialDate + "T09:02:00+09:00";
      const initialToken = "e".repeat(32);
      const addInitialPoll = (captureToken, parseErrors = 0, pollTime = initialTime) => {
        const rawItemCount = reportCounts.reduce((total, count) => total + count, 0);
        const detail = [
          `candidate_capture_token=${captureToken}`,
          `api_item_parse_errors=${parseErrors}`,
          `api_raw_item_count=${rawItemCount}`,
          "api_empty_response_confirmed=0",
          "api_response_unverified=0",
          "empty_population_confirmed=0",
          "candidate_rows_count=3",
        ].join("; ");
        return Number(insert.run(null, pollTime, "poll", "manual-poll", "success", initialDate, detail).lastInsertRowid);
      };
      const addInitialRows = () => {
        const addSummary = producer.prepare(`INSERT INTO daily_stock_summaries
          (business_date, stock_name, stock_code, mention_count, broker_display, target_price_min, target_price_max, dominant_opinion, generated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'N/A', ?)`);
        const addReport = producer.prepare(`INSERT INTO reports
          (business_date, identity_key, stock_name, stock_code, title, broker_name, published_at, collected_at, opinion_normalized, target_price_value)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'N/A', ?)`);
        for (const [index, code] of initialCodes.entries()) {
          const target = 120000;
          const brokers = index === 0 ? ["Broker A", "Broker A", "Broker A"]
            : index === 1 ? ["Broker A", "Broker B", "Broker A"]
              : ["Broker B", "Broker C", "Broker B"];
          const brokerDisplay = index === 0 ? "Broker A (3)"
            : index === 1 ? "Broker A (2), Broker B (1)" : "Broker B (2), Broker C (1)";
          addSummary.run(initialDate, `Initial ${code}`, code, reportCounts[index], brokerDisplay, target, target, summaryTime);
          for (let reportIndex = 0; reportIndex < reportCounts[index]; reportIndex += 1) {
            const broker = brokers[reportIndex];
            addReport.run(initialDate, `${code}-report-${reportIndex}`, `Initial ${code}`, code,
              `Initial synthetic report ${code} ${reportIndex}`, broker,
              `${initialDate}T08:30:00+09:00`, reportTime, target);
          }
        }
      };
      const emptyInitialFiles = (ledgerPath) => {
        const directory = join(ledgerPath, initialDate, "INITIAL");
        return existsSync(directory) ? readdirSync(directory).filter((name) => name.endsWith(".json")).length : 0;
      };
      const eventCountBefore = producer.prepare("SELECT COUNT(*) AS count FROM operation_events WHERE event_type = 'candidate-decision-ready'").get().count;
      addInitialPoll(initialToken);
      addInitialRows();
      const populatedInitialReady = recordInitialReady(ledger, initialToken, initialDate);
      assert.ok(populatedInitialReady.ready);
      const initialProof = JSON.parse(populatedInitialReady.ready.detail).initial_input_proof;
      assert.match(initialProof.sha256, /^[a-f0-9]{64}$/);
      assert.equal(producer.prepare("SELECT COUNT(*) AS count FROM operation_events WHERE event_type = 'candidate-decision-ready'").get().count,
        eventCountBefore + 1);
      if (process.env.STOCK_MONITOR_TEST_DIAGNOSTICS === "1") {
        t.diagnostic(`Synthetic populated INITIAL proof preparation: ${populatedInitialReady.preparation_elapsed_ms.toFixed(2)} ms`);
      }

      const initialReadyId = populatedInitialReady.ready.id;
      const earlyLedger = join(root, "initial-early");
      const early = await runWorker("INITIAL", initialReadyId, earlyLedger,
        workerPreload(initialDate + "T09:11:00+09:00"), initialDate);
      assert.equal(early.exitCode, 0, early.errors);
      const earlyDecision = readCandidateDecision(earlyLedger, initialDate, "INITIAL");
      const earlyDecisionBytes = readFileSync(early.result.path);
      assert.equal(earlyDecision.initial_input_sha256, initialProof.sha256);
      assert.deepEqual(earlyDecision.top2, ["000003", "000002"]);
      assert.deepEqual(early.result.top2, earlyDecision.top2);

      const delayedInitialLedger = join(root, "initial-delayed");
      const delayedInitial = await runWorker("INITIAL", initialReadyId, delayedInitialLedger,
        workerPreload(initialDate + "T21:00:00+09:00"), initialDate);
      assert.equal(delayedInitial.exitCode, 0, delayedInitial.errors);
      assert.deepEqual(readFileSync(delayedInitial.result.path), readFileSync(early.result.path));
      const earlyReceipt = receipt("INITIAL", initialReadyId, earlyLedger, initialDate);
      const delayedReceipt = receipt("INITIAL", initialReadyId, delayedInitialLedger, initialDate);
      assert.notEqual(delayedReceipt.started_at, earlyReceipt.started_at);
      assert.notEqual(delayedReceipt.completed_at, earlyReceipt.completed_at);
      const beforeExisting = readFileSync(delayedInitial.result.path);
      const existing = await runWorker("INITIAL", initialReadyId, delayedInitialLedger,
        workerPreload(initialDate + "T21:05:00+09:00"), initialDate);
      assert.equal(existing.exitCode, 0, existing.errors);
      assert.equal(existing.result.status, "existing");
      assert.deepEqual(readFileSync(delayedInitial.result.path), beforeExisting);

      const initialRaceLedger = join(root, "initial-same-event-race");
      const sameEventRace = await Promise.all([
        runWorker("INITIAL", initialReadyId, initialRaceLedger, workerPreload(initialDate + "T21:01:00+09:00"), initialDate),
        runWorker("INITIAL", initialReadyId, initialRaceLedger, workerPreload(initialDate + "T21:01:00+09:00"), initialDate),
      ]);
      for (const worker of sameEventRace) assert.equal(worker.exitCode, 0, worker.errors);
      assert.deepEqual(sameEventRace.map(({ result }) => result.status).sort(), ["existing", "written"]);
      assert.equal(emptyInitialFiles(initialRaceLedger), 1);

      const partialToken = "f".repeat(32);
      addInitialPoll(partialToken, 1, initialDate + "T09:01:00+09:00");
      const partialInitialReady = recordInitialReady(ledger, partialToken, initialDate);
      assert.ok(partialInitialReady.ready);
      const partialInitialLedger = join(root, "initial-partial");
      const partialInitial = await runWorker("INITIAL", partialInitialReady.ready.id, partialInitialLedger,
        workerPreload(initialDate + "T21:00:00+09:00"), initialDate);
      assert.equal(partialInitial.exitCode, 0, partialInitial.errors);
      assert.equal(partialInitial.result.capture_outcome, "PARTIAL");
      assert.equal(readCandidateDecision(partialInitialLedger, initialDate, "INITIAL").data_completeness.reports, "PARTIAL");

      const distinctToken = "a".repeat(32);
      addInitialPoll(distinctToken);
      const distinctReady = recordInitialReady(ledger, distinctToken, initialDate);
      assert.ok(distinctReady.ready);
      assert.notEqual(distinctReady.ready.id, initialReadyId);
      const distinctLedger = join(root, "initial-distinct-event-race");
      const distinctEventRace = await Promise.all([
        runWorker("INITIAL", initialReadyId, distinctLedger, workerPreload(initialDate + "T21:02:00+09:00"), initialDate),
        runWorker("INITIAL", distinctReady.ready.id, distinctLedger, workerPreload(initialDate + "T21:02:00+09:00"), initialDate),
      ]);
      for (const worker of distinctEventRace) assert.equal(worker.exitCode, 0, worker.errors);
      assert.deepEqual(distinctEventRace.map(({ result }) => result.status).sort(), ["skipped", "written"]);
      assert.equal(emptyInitialFiles(distinctLedger), 1);

      const removedReportId = producer.prepare("SELECT id FROM reports WHERE business_date = ? AND identity_key = ?")
        .get(initialDate, "000003-report-0").id;
      const changedInitial = async (label, mutate, restore, checkTop2 = false) => {
        const changedLedger = join(root, `initial-mismatch-${label}`);
        producer.exec(mutate);
        try {
          if (checkTop2) {
            const replay = await captureCandidateDecision([
              "--db", dbPath, "--ledger", join(root, `initial-replay-${label}`), "--date", initialDate, "--phase", "INITIAL",
            ]);
            if (checkTop2 === "reordered") assert.deepEqual(replay.top2, ["000001", "000003"]);
            else assert.deepEqual(replay.top2, earlyDecision.top2);
          }
          const changed = await runWorker("INITIAL", initialReadyId, changedLedger,
            workerPreload(initialDate + "T21:10:00+09:00"), initialDate);
          assert.equal(changed.exitCode, 1);
          assert.match(changed.errors, /INITIAL inputs differ from the producer readiness proof/);
          assert.equal(receipt("INITIAL", initialReadyId, changedLedger, initialDate).status, "FAILED");
          assert.equal(readCandidateDecision(changedLedger, initialDate, "INITIAL"), null);
          assert.equal(emptyInitialFiles(changedLedger), 0);

          const existing = await runWorker("INITIAL", initialReadyId, earlyLedger,
            workerPreload(initialDate + "T21:11:00+09:00"), initialDate);
          assert.equal(existing.exitCode, 0, existing.errors);
          assert.equal(existing.result.status, "existing");
          assert.equal(existing.result.decision_id, earlyDecision.decision_id);
          assert.deepEqual(readFileSync(early.result.path), earlyDecisionBytes);
        } finally {
          producer.exec(restore);
        }
      };
      await changedInitial("broker-reorders-top2-at-same-receipt-time",
        `UPDATE reports SET broker_name=CASE identity_key WHEN '000001-report-1' THEN 'Broker B' ELSE 'Broker C' END
         WHERE business_date='${initialDate}' AND identity_key IN ('000001-report-1','000001-report-2');
         UPDATE daily_stock_summaries SET broker_display='Broker A (1), Broker B (1), Broker C (1)'
         WHERE business_date='${initialDate}' AND stock_code='000001'`,
        `UPDATE reports SET broker_name='Broker A' WHERE business_date='${initialDate}' AND identity_key IN ('000001-report-1','000001-report-2');
         UPDATE daily_stock_summaries SET broker_display='Broker A (3)'
         WHERE business_date='${initialDate}' AND stock_code='000001'`, "reordered");
      await changedInitial("selected-target-same-receipt-time",
        `UPDATE reports SET target_price_value=target_price_value+100 WHERE business_date='${initialDate}' AND identity_key='000003-report-0'`,
        `UPDATE reports SET target_price_value=120000 WHERE business_date='${initialDate}' AND identity_key='000003-report-0'`, true);
      await changedInitial("summary-same-receipt-time",
        `UPDATE daily_stock_summaries SET mention_count=mention_count+1 WHERE business_date='${initialDate}' AND stock_code='000003'`,
        `UPDATE daily_stock_summaries SET mention_count=3 WHERE business_date='${initialDate}' AND stock_code='000003'`);
      await changedInitial("removed-report",
        `DELETE FROM reports WHERE business_date='${initialDate}' AND identity_key='000003-report-0'`,
        `INSERT INTO reports (id, business_date, identity_key, stock_name, stock_code, title, broker_name, published_at, collected_at, opinion_normalized, target_price_value)
         VALUES (${removedReportId}, '${initialDate}', '000003-report-0', 'Initial 000003', '000003', 'Initial synthetic report 000003 0', 'Broker B', '${initialDate}T08:30:00+09:00', '${reportTime}', 'N/A', 120000)`);
      await changedInitial("unselected-row-same-receipt-time",
        `UPDATE reports SET target_price_value=target_price_value+100 WHERE business_date='${initialDate}' AND identity_key='000001-report-0'`,
        `UPDATE reports SET target_price_value=120000 WHERE business_date='${initialDate}' AND identity_key='000001-report-0'`, true);

      const failedNoReadiness = join(root, "initial-no-readiness");
      const missingInitial = await runWorker("INITIAL", 999999, failedNoReadiness,
        workerPreload(initialDate + "T21:00:00+09:00"), initialDate);
      assert.equal(missingInitial.exitCode, 1);
      assert.equal(readCandidateDecision(failedNoReadiness, initialDate, "INITIAL"), null);
      assert.equal(emptyInitialFiles(failedNoReadiness), 0);
    } finally {
      producer.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a retry after publish returns the existing record without rebuilding", async () => {
  const root = mkdtempSync(join(os.tmpdir(), "candidate-capture-retry-"));
  const ledger = join(root, "ledger");
  try {
    await assert.rejects(() => withCandidateDecisionCaptureLock(ledger, "2026-12-02", "INITIAL", async () => {
      writeCandidateDecision(ledger, capturedDecision());
      throw new Error("interrupted after publish");
    }), /interrupted after publish/);

    writeCaptureAttempt(ledger, "2026-12-02", "INITIAL", 7, "RUNNING", "interrupted-attempt");
    const result = await captureCandidateDecision([
      "--db", "data/stock_monitor.db", "--ledger", ledger, "--date", "2026-12-02", "--phase", "INITIAL",
      "--record", "--require-event", "--event-id", "7",
    ]);
    assert.equal(result.status, "existing");
    const receipt = JSON.parse(readFileSync(join(ledger, ".attempts", "2026-12-02", "INITIAL", "7.json"), "utf8"));
    assert.equal(receipt.status, "COMPLETE");
    assert.equal(receipt.previous_status, "INTERRUPTED");
    assert.equal(receipt.decision_id, capturedDecision().decision_id);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("forced termination leaves a RUNNING receipt and releases the phase lock", { timeout: 5000 }, async () => {
  const root = mkdtempSync(join(os.tmpdir(), "candidate-capture-crash-"));
  const ledger = join(root, "ledger");
  const captureScript = new URL("../scripts/capture-candidate-decision.mjs", import.meta.url).href;
  const childCode = `
    import { withCandidateDecisionCaptureLock, writeCaptureAttempt } from ${JSON.stringify(captureScript)};
    const [ledgerRoot] = process.argv.slice(1);
    await withCandidateDecisionCaptureLock(ledgerRoot, "2026-12-02", "INITIAL", async () => {
      writeCaptureAttempt(ledgerRoot, "2026-12-02", "INITIAL", 7, "RUNNING", "killed-worker");
      console.log("phase lock acquired");
      await new Promise((resolve) => setTimeout(resolve, 10000));
    });
  `;
  try {
    const child = spawn(process.execPath, [
      "--conditions=react-server", "--experimental-strip-types", "--input-type=module", "-e", childCode, ledger,
    ], { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["ignore", "pipe", "inherit"] });
    await once(child.stdout, "data");
    const closed = once(child, "close");
    assert.equal(child.kill("SIGKILL"), true);
    const [childExitCode, signal] = await closed;
    assert.equal(childExitCode, null);
    assert.equal(signal, "SIGKILL");
    const receiptPath = join(ledger, ".attempts", "2026-12-02", "INITIAL", "7.json");
    assert.equal(JSON.parse(readFileSync(receiptPath, "utf8")).status, "RUNNING");

    await withCandidateDecisionCaptureLock(ledger, "2026-12-02", "INITIAL", () => writeCandidateDecision(ledger, capturedDecision()));
    const result = await captureCandidateDecision([
      "--db", "data/stock_monitor.db", "--ledger", ledger, "--date", "2026-12-02", "--phase", "INITIAL",
      "--record", "--require-event", "--event-id", "7",
    ]);
    assert.equal(result.status, "existing");
    assert.equal(JSON.parse(readFileSync(receiptPath, "utf8")).previous_status, "INTERRUPTED");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

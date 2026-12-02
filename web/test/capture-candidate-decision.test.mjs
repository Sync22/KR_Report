import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { backup, DatabaseSync } from "node:sqlite";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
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

test("real Node workers persist success, failure and independent phase outcomes", async () => {
  const webRoot = fileURLToPath(new URL("..", import.meta.url));
  const root = mkdtempSync(join(webRoot, ".candidate-worker-"));
  const ledger = join(root, "ledger");
  const date = "2026-12-02";
  const script = join(root, "web", "scripts", "capture-candidate-decision.mjs");
  const dbPath = join(root, "data", "stock_monitor.db");
  const frozenTime = "data:text/javascript," + encodeURIComponent(`
    import { mock } from "node:test";
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-02T21:00:00+09:00") });
  `);
  const runWorker = async (phase, eventId) => {
    const child = spawn(process.execPath, [
      "--conditions=react-server", "--experimental-strip-types", "--import", frozenTime, script,
      "--db", dbPath, "--ledger", ledger, "--date", date, "--phase", phase, "--record", "--require-event", "--event-id", String(eventId),
    ], { cwd: root, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, STOCK_MONITOR_HOLIDAYS: "" } });
    let output = "";
    let errors = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { errors += chunk; });
    const [exitCode] = await once(child, "close");
    assert.match(errors, /capture worker started/);
    return { exitCode, errors, result: output ? JSON.parse(output) : null };
  };
  const receipt = (phase, id) => JSON.parse(readFileSync(join(ledger, ".attempts", date, phase, `${id}.json`), "utf8"));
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
      insert.run(1, pollAt, "poll", "manual-poll", "success", date, `candidate_capture_token=${token}; empty_population_confirmed=1`);
      insert.run(2, date + "T09:00:01+09:00", "poll", "candidate-decision-ready", "success", date, JSON.stringify({
        source_event_id: 1, source_event_time: pollAt, source_status: "success", source_capture_token: token,
        api_item_parse_errors: 0, summary_count: 0, empty_population_confirmed: true, api_response_unverified: false,
      }));
      insert.run(3, closeAt, "toss-market-context", "capture", "partial", date, "candidate_targets=0; candidate_missing=0");
      for (const eventId of [4, 5]) {
        insert.run(eventId, date + "T20:06:01+09:00", "candidate-decision", "capture-ready", "success", date, JSON.stringify({
          source_event_id: 3, source_event_time: closeAt, source_status: "partial", summary_count: 0,
        }));
      }
      const missing = await runWorker("INITIAL", 99);
      assert.equal(missing.exitCode, 1);
      assert.match(receipt("INITIAL", 99).error, /readiness event is missing/);
      assert.equal(receipt("INITIAL", 99).status, "FAILED");

      const duplicate = await Promise.all([runWorker("INITIAL", 2), runWorker("INITIAL", 2)]);
      for (const worker of duplicate) assert.equal(worker.exitCode, 0, worker.errors);
      assert.deepEqual(duplicate.map(({ result }) => result.status).sort(), ["existing", "written"]);
      assert.equal(receipt("INITIAL", 2).status, "COMPLETE");
      assert.deepEqual(readCandidateDecision(ledger, date, "INITIAL").top2, []);
      assert.equal(readdirSync(join(ledger, date, "INITIAL")).length, 1);

      const different = await Promise.all([runWorker("CLOSE", 4), runWorker("CLOSE", 5)]);
      for (const worker of different) assert.equal(worker.exitCode, 0, worker.errors);
      assert.deepEqual(different.map(({ result }) => result.status).sort(), ["skipped", "written"]);
      assert.deepEqual([receipt("CLOSE", 4).status, receipt("CLOSE", 5).status].sort(), ["PARTIAL", "SKIPPED_ALREADY_CAPTURED"]);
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

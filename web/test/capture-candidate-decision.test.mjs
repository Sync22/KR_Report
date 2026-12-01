import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { once } from "node:events";
import os from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  captureCandidateDecision,
  captureTriggerReference,
  openCandidateDecisionSnapshot,
  parseCaptureArguments,
  withCandidateDecisionCaptureLock,
  writeCaptureAttempt,
} from "../scripts/capture-candidate-decision.mjs";
import { readCandidateDecision, sealCandidateDecision, writeCandidateDecision } from "../src/server/candidate-decision-ledger.ts";

const valid = ["--db", "data/stock_monitor.db", "--ledger", ".candidate-decisions", "--date", "2026-12-02", "--phase", "INITIAL"];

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

test("concurrent duplicate dispatches publish one captured decision", async () => {
  const root = mkdtempSync(join(os.tmpdir(), "candidate-capture-once-"));
  const ledger = join(root, "ledger");
  const buildCountPath = join(root, "build-count.txt");
  const captureScript = new URL("../scripts/capture-candidate-decision.mjs", import.meta.url).href;
  const ledgerScript = new URL("../src/server/candidate-decision-ledger.ts", import.meta.url).href;
  const childCode = `
    import { withCandidateDecisionCaptureLock } from ${JSON.stringify(captureScript)};
    import { writeCandidateDecision } from ${JSON.stringify(ledgerScript)};
    import { readCandidateDecision } from ${JSON.stringify(ledgerScript)};
    import { writeFileSync } from "node:fs";
    const [decisionText, ledgerRoot, buildCountPath] = process.argv.slice(1);
    await withCandidateDecisionCaptureLock(ledgerRoot, "2026-12-02", "INITIAL", async () => {
      if (readCandidateDecision(ledgerRoot, "2026-12-02", "INITIAL")?.origin === "CAPTURED") return;
      writeFileSync(buildCountPath, "build\\n", { flag: "a" });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      return writeCandidateDecision(ledgerRoot, JSON.parse(decisionText));
    });
  `;
  const runChild = async () => {
    const child = spawn(process.execPath, [
      "--conditions=react-server", "--experimental-strip-types", "--input-type=module", "-e", childCode,
      JSON.stringify(capturedDecision()), ledger, buildCountPath,
    ], { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["ignore", "ignore", "pipe"] });
    const errors = [];
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => errors.push(chunk));
    const [exitCode] = await once(child, "exit");
    assert.equal(exitCode, 0, errors.join(""));
  };
  try {
    await Promise.all([runChild(), runChild()]);
    assert.equal(readFileSync(buildCountPath, "utf8"), "build\n");
    assert.equal(readdirSync(join(ledger, "2026-12-02", "INITIAL")).length, 1);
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

    let builds = 0;
    const result = await withCandidateDecisionCaptureLock(ledger, "2026-12-02", "INITIAL", async () => {
      if (readCandidateDecision(ledger, "2026-12-02", "INITIAL")?.origin === "CAPTURED") return { status: "existing" };
      builds += 1;
      throw new Error("existing decision must be returned");
    });
    assert.equal(result.status, "existing");
    assert.equal(builds, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("capture recovers its phase lock after a worker process exits", async () => {
  const root = mkdtempSync(join(os.tmpdir(), "candidate-capture-crash-"));
  const ledger = join(root, "ledger");
  const captureScript = new URL("../scripts/capture-candidate-decision.mjs", import.meta.url).href;
  const childCode = `
    import { withCandidateDecisionCaptureLock } from ${JSON.stringify(captureScript)};
    const [ledgerRoot] = process.argv.slice(1);
    await withCandidateDecisionCaptureLock(ledgerRoot, "2026-12-02", "INITIAL", async () => process.exit(17));
  `;
  try {
    const child = spawn(process.execPath, [
      "--conditions=react-server", "--experimental-strip-types", "--input-type=module", "-e", childCode, ledger,
    ], { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: "ignore" });
    const [childExitCode] = await once(child, "exit");
    assert.equal(childExitCode, 17);

    const result = await withCandidateDecisionCaptureLock(ledger, "2026-12-02", "INITIAL", async () =>
      writeCandidateDecision(ledger, capturedDecision()));
    assert.equal(result.status, "written");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

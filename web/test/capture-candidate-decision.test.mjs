import assert from "node:assert/strict";
import test from "node:test";

import { captureCandidateDecision, parseCaptureArguments } from "../scripts/capture-candidate-decision.mjs";

const valid = ["--db", "data/stock_monitor.db", "--ledger", ".candidate-decisions", "--date", "2026-12-02", "--phase", "INITIAL"];

test("capture CLI requires explicit database, ledger, date and phase", () => {
  assert.deepEqual(parseCaptureArguments(valid), {
    db: "data/stock_monitor.db", ledger: ".candidate-decisions", date: "2026-12-02", phase: "INITIAL", record: false,
    closedObservations: [],
  });
  assert.equal(parseCaptureArguments([...valid, "--record"]).record, true);
  assert.equal(parseCaptureArguments(["--help"]).help, true);
  assert.deepEqual(parseCaptureArguments([
    ...valid, "--record", "--close-observation", "A005930", "--closure-reason", "자료 수집 종료",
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

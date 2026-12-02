import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  candidateObservationId,
  listCandidateDecisionDates,
  readCandidateDecision,
  readCandidateDecisionForTrigger,
  readCandidateObservationClosures,
  readCandidateDecisionTimeline,
  sealCandidateDecision,
  writeCandidateObservationClosure,
  writeCandidateDecision,
} from "../src/server/candidate-decision-ledger.ts";

function input({ phase = "INITIAL", capturedAt = "2026-12-01T09:05:00.000000+09:00", top2 = ["000001", "000002"] } = {}) {
  return {
    business_date: "2026-12-01",
    phase,
    origin: "CAPTURED",
    captured_at: capturedAt,
    decision_as_of: capturedAt,
    policy_version: "stored-candidate-evidence-v1",
    selector_revision: "test-revision",
    selection_basis: "regular_session_news_cohort",
    selection_event_at: "2026-12-01T09:00:00+09:00",
    top2,
    close_top2: ["000003", "000002"],
    population: [
      {
        stock_code: "000001", stock_name: "삼성전자", fallback_rank: 1,
        sort_tuple: { eligible: true, value_signal: 1, signal: 2, density: 1, report_count: 2, broker_count: 2, turnover: 3, stock_code: "000001" },
        why_notable: ["리포트 집중"], missing_information: [], report_count: 2, broker_count: 2,
        broker_targets: [{ broker: "A", target: 100, reference: "reports:1", received_at: "2026-12-01T08:55:00+09:00" }],
        adverse_news: [], news_complete: false,
        receipts: [{ kind: "REPORT", reference: "reports:1", received_at: "2026-12-01T08:55:00+09:00" }],
      },
      {
        stock_code: "000002", stock_name: "SK하이닉스", fallback_rank: 2,
        sort_tuple: { eligible: true, value_signal: 1, signal: 1, density: 1, report_count: 2, broker_count: 2, turnover: 2, stock_code: "000002" },
        why_notable: ["브로커 폭"], missing_information: [], report_count: 2, broker_count: 2,
        broker_targets: [{ broker: "B", target: 200, reference: "reports:2", received_at: "2026-12-01T08:57:00+09:00" }],
        adverse_news: [], news_complete: false,
        receipts: [{ kind: "REPORT", reference: "reports:2", received_at: "2026-12-01T08:57:00+09:00" }],
      },
      {
        stock_code: "000003", stock_name: "NAVER", fallback_rank: 3,
        sort_tuple: { eligible: true, value_signal: 1, signal: 0, density: 0, report_count: 1, broker_count: 1, turnover: 1, stock_code: "000003" },
        why_notable: [], missing_information: ["종목별 수급 저장값 없음"], report_count: 1, broker_count: 1,
        broker_targets: [], adverse_news: [], news_complete: false,
        receipts: [{ kind: "REPORT", reference: "reports:3", received_at: "2026-12-01T08:58:00+09:00" }],
      },
    ],
    excluded_missing_code_count: 1,
    closed_observations: [],
  };
}

function temporaryLedger(run) {
  const root = mkdtempSync(join(os.tmpdir(), "candidate-decision-ledger-"));
  try {
    run(join(root, "ledger"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("decision hashes ignore object key order and authenticate the selected result", () => {
  const first = sealCandidateDecision(input());
  const reordered = sealCandidateDecision({
    closed_observations: [],
    excluded_missing_code_count: 1,
    population: input().population,
    close_top2: ["000003", "000002"],
    selection_event_at: "2026-12-01T09:00:00+09:00",
    selection_basis: "regular_session_news_cohort",
    top2: ["000001", "000002"],
    selector_revision: "test-revision",
    policy_version: "stored-candidate-evidence-v1",
    decision_as_of: "2026-12-01T09:05:00.000000+09:00",
    captured_at: "2026-12-01T09:05:00.000000+09:00",
    origin: "CAPTURED",
    phase: "INITIAL",
    business_date: "2026-12-01",
  });

  assert.deepEqual(reordered, first);
  assert.match(first.input_hash, /^[a-f0-9]{64}$/);
  assert.match(first.result_hash, /^[a-f0-9]{64}$/);
  assert.match(first.decision_id, /^[a-f0-9]{64}$/);
  assert.equal(first.origin, "CAPTURED");
  assert.deepEqual(first.top2, ["000001", "000002"]);
  assert.deepEqual(first.close_top2, ["000003", "000002"]);
  assert.deepEqual(first.observations, first.top2.map((stock_code) => ({
    stock_code, observation_id: candidateObservationId(first.decision_id, stock_code),
  })));
});

test("schema 2 authenticates capture outcome and source completeness while schema 1 remains valid", () => {
  const capturedInput = {
    ...input(),
    capture_outcome: "PARTIAL",
    capture_event_reference: {
      event_id: 1, component: "poll", event_type: "candidate-decision-ready", status: "success",
      event_time: "2026-12-01T09:05:00+09:00",
    },
    capture_trigger_event_reference: {
      event_id: 1, component: "poll", event_type: "candidate-decision-ready", status: "success",
      event_time: "2026-12-01T09:05:00+09:00",
    },
    data_completeness: {
      reports: "COMPLETE", news: "PARTIAL", toss_price: "NOT_RECORDED",
      toss_flow: "NOT_RECORDED", close_snapshot: "NOT_RECORDED",
    },
  };
  const decision = sealCandidateDecision(capturedInput);
  assert.equal(decision.schema_version, 2);
  assert.equal(sealCandidateDecision(input()).schema_version, 1);
  temporaryLedger((directory) => {
    writeCandidateDecision(directory, decision);
    const retried = sealCandidateDecision({ ...capturedInput, captured_at: "2026-12-01T09:05:10.000000+09:00" });
    assert.notEqual(retried.decision_id, decision.decision_id);
    assert.equal(readCandidateDecisionForTrigger(directory, "2026-12-01", "INITIAL", 1)?.decision_id, decision.decision_id);
  });
  assert.throws(() => sealCandidateDecision({
    ...input(),
    capture_outcome: "COMPLETE",
    data_completeness: { reports: "COMPLETE" },
  }), /outcome and data completeness/);
});

test("schema 2 CLOSE binds its producer event and initial candidate difference", () => {
  const inputClose = input({ phase: "CLOSE", capturedAt: "2026-12-01T20:05:00+09:00" });
  inputClose.capture_outcome = "PARTIAL";
  inputClose.captured_at = "2026-12-01T20:06:00+09:00";
  inputClose.decision_as_of = "2026-12-01T20:06:00+09:00";
  inputClose.capture_event_reference = {
    event_id: 4, component: "toss-market-context", event_type: "capture", status: "partial",
    event_time: "2026-12-01T20:05:00+09:00",
  };
  inputClose.capture_trigger_event_reference = {
    event_id: 5, component: "candidate-decision", event_type: "capture-ready", status: "success",
    event_time: "2026-12-01T20:06:00+09:00",
  };
  inputClose.data_completeness = {
    reports: "COMPLETE", news: "COMPLETE", toss_price: "PARTIAL", toss_flow: "NOT_RECORDED", close_snapshot: "PARTIAL",
  };
  inputClose.initial_comparison = {
    initial_decision_id: "a".repeat(64), status: "COMPARED", initial_top2: ["000001", "000002"],
    close_top2: ["000003", "000002"], added: ["000003"], removed: ["000001"], order_changed: false,
  };
  const decision = sealCandidateDecision(inputClose);
  assert.equal(decision.schema_version, 2);
  assert.deepEqual(decision.initial_comparison.added, ["000003"]);
  assert.deepEqual(decision.observations, []);
  assert.throws(() => sealCandidateDecision({ ...inputClose, captured_at: "2026-12-01T20:05:30+09:00" }), /cannot follow captured_at/);
  assert.throws(() => sealCandidateDecision({ ...inputClose, initial_comparison: { ...inputClose.initial_comparison, removed: [] } }), /candidate difference/);
});

test("ledger writes content-addressed immutable files and repeated captures are idempotent", () => {
  temporaryLedger((ledgerDirectory) => {
    const decision = sealCandidateDecision(input());
    const first = writeCandidateDecision(ledgerDirectory, decision);
    const written = readdirSync(ledgerDirectory, { recursive: true });

    assert.equal(first.status, "written");
    assert.deepEqual(written.map((path) => path.replaceAll("\\", "/")), [
      "2026-12-01", "2026-12-01/INITIAL", `2026-12-01/INITIAL/${decision.decision_id}.json`,
    ]);
    const decisionPath = resolve(ledgerDirectory, "2026-12-01", "INITIAL", `${decision.decision_id}.json`);
    const originalBytes = readFileSync(decisionPath);
    const originalStat = statSync(decisionPath);

    const repeated = writeCandidateDecision(ledgerDirectory, sealCandidateDecision(input()));

    assert.equal(repeated.status, "existing");
    assert.deepEqual(readFileSync(decisionPath), originalBytes);
    assert.equal(statSync(decisionPath).mtimeMs, originalStat.mtimeMs);
    assert.deepEqual(readCandidateDecision(ledgerDirectory, "2026-12-01", "INITIAL"), decision);
  });
});

test("published ledger content stays successful when temporary-link cleanup fails", () => {
  temporaryLedger((ledgerDirectory) => {
    const decision = sealCandidateDecision(input());
    const originalUnlink = fs.unlinkSync;
    let cleanupFailed = false;
    fs.unlinkSync = (path, ...args) => {
      if (String(path).endsWith(".tmp")) {
        cleanupFailed = true;
        const error = new Error("simulated EPERM after publication");
        error.code = "EPERM";
        throw error;
      }
      return originalUnlink(path, ...args);
    };
    syncBuiltinESMExports();
    let written;
    try {
      written = writeCandidateDecision(ledgerDirectory, decision);
    } finally {
      fs.unlinkSync = originalUnlink;
      syncBuiltinESMExports();
    }

    assert.equal(cleanupFailed, true);
    assert.equal(written.status, "written");
    assert.match(written.cleanup_error, /EPERM/);
    assert.equal(readCandidateDecision(ledgerDirectory, "2026-12-01", "INITIAL")?.decision_id, decision.decision_id);
    assert.equal(writeCandidateDecision(ledgerDirectory, decision).status, "existing");
  });
});

test("temporary cleanup failure preserves the original prepublication error", () => {
  temporaryLedger((ledgerDirectory) => {
    const decision = sealCandidateDecision(input());
    const originalLink = fs.linkSync;
    const originalUnlink = fs.unlinkSync;
    fs.linkSync = () => {
      const error = new Error("simulated link failure");
      error.code = "EIO";
      throw error;
    };
    fs.unlinkSync = (path, ...args) => {
      if (String(path).endsWith(".tmp")) {
        const error = new Error("simulated EPERM during cleanup");
        error.code = "EPERM";
        throw error;
      }
      return originalUnlink(path, ...args);
    };
    syncBuiltinESMExports();
    try {
      assert.throws(
        () => writeCandidateDecision(ledgerDirectory, decision),
        (error) => error.code === "EIO" && error.message === "simulated link failure",
      );
    } finally {
      fs.linkSync = originalLink;
      fs.unlinkSync = originalUnlink;
      syncBuiltinESMExports();
    }

    assert.equal(readCandidateDecision(ledgerDirectory, "2026-12-01", "INITIAL"), null);
  });
});

test("ledger preserves earlier captures and resolves latest initial and close separately", () => {
  temporaryLedger((ledgerDirectory) => {
    const earlier = sealCandidateDecision(input({ capturedAt: "2026-12-01T09:05:00+09:00" }));
    const later = sealCandidateDecision(input({ capturedAt: "2026-12-01T10:05:00+09:00", top2: ["000003", "000002"] }));
    const close = sealCandidateDecision(input({ phase: "CLOSE", capturedAt: "2026-12-01T20:05:00+09:00" }));

    assert.equal(writeCandidateDecision(ledgerDirectory, earlier).status, "written");
    assert.equal(writeCandidateDecision(ledgerDirectory, later).status, "written");
    assert.equal(writeCandidateDecision(ledgerDirectory, close).status, "written");
    assert.notEqual(earlier.result_hash, close.result_hash);
    assert.equal(readCandidateDecision(ledgerDirectory, "2026-12-01", "INITIAL").decision_id, earlier.decision_id);
    assert.equal(readCandidateDecision(ledgerDirectory, "2026-12-01", "CLOSE").decision_id, close.decision_id);
  });
});

test("recorded decisions take precedence over later reconstruction and preserve original phase capture", () => {
  temporaryLedger((ledgerDirectory) => {
    const captured = sealCandidateDecision(input({ capturedAt: "2026-12-01T09:05:00+09:00" }));
    const reconstructed = sealCandidateDecision({
      ...input({ capturedAt: "2026-12-01T20:05:00+09:00", top2: ["000003", "000002"] }),
      origin: "RECONSTRUCTED", decision_as_of: null,
    });
    writeCandidateDecision(ledgerDirectory, captured);
    writeCandidateDecision(ledgerDirectory, reconstructed);

    assert.equal(readCandidateDecision(ledgerDirectory, "2026-12-01", "INITIAL").decision_id, captured.decision_id);
  });
});

test("recorded closures stay visible after an initial decision has been sealed", () => {
  temporaryLedger((directory) => {
    const initial = sealCandidateDecision(input());
    const closing = input({ phase: "CLOSE", capturedAt: "2026-12-01T20:05:00+09:00" });
    closing.closed_observations = [{ stock_code: "000001", reason: "관찰 종료 확인", received_at: closing.captured_at }];
    writeCandidateDecision(directory, initial);
    writeCandidateDecision(directory, sealCandidateDecision(closing));
    assert.deepEqual(readCandidateDecision(directory, "2026-12-01", "INITIAL"), initial);
    assert.deepEqual(readCandidateObservationClosures(directory, "2026-12-01"), closing.closed_observations);
  });
});

test("decision dates include close-only days and validate every listed record", () => {
  temporaryLedger((directory) => {
    const initial = sealCandidateDecision(input());
    const close = sealCandidateDecision({
      ...input({ phase: "CLOSE", capturedAt: "2026-12-02T20:05:00+09:00" }),
      business_date: "2026-12-02",
      closed_observations: [{ stock_code: "000001", reason: "관찰 종료 확인", received_at: "2026-12-02T20:05:00+09:00" }],
    });
    writeCandidateDecision(directory, initial);
    writeCandidateDecision(directory, close);
    const closure = {
      business_date: "2026-12-03", stock_code: "000001", reason: "별도 관찰 종료 확인",
      received_at: "2026-12-03T09:00:00+09:00",
    };
    const closureWrite = writeCandidateObservationClosure(directory, closure);
    assert.equal(closureWrite.status, "written");
    assert.equal(writeCandidateObservationClosure(directory, closure).status, "existing");

    assert.deepEqual(listCandidateDecisionDates(directory), ["2026-12-01", "2026-12-02", "2026-12-03"]);
    assert.deepEqual(readCandidateDecisionTimeline(directory, "2026-12-02").map(({ business_date, initial: first, close: closing }) => [
      business_date, first?.decision_id ?? null, closing?.decision_id ?? null,
    ]), [
      ["2026-12-01", initial.decision_id, null], ["2026-12-02", null, close.decision_id],
    ]);
    assert.deepEqual(readCandidateDecisionTimeline(directory, "2026-12-03").at(-1).closures, [
      { stock_code: "000001", reason: "별도 관찰 종료 확인", received_at: "2026-12-03T09:00:00+09:00" },
    ]);
    assert.equal(readCandidateDecision(directory, "2026-12-03", "INITIAL"), null);
    assert.throws(() => listCandidateDecisionDates(join(directory, "missing")), /root does not exist/);

    const closurePath = resolve(directory, "observation-closures", "2026-12-03", readdirSync(resolve(directory, "observation-closures", "2026-12-03"))[0]);
    writeFileSync(closurePath, readFileSync(closurePath, "utf8").replace("별도 관찰 종료 확인", "변조된 내용"));
    assert.throws(() => listCandidateDecisionDates(directory), /hash|digest|seal/i);
  });
});

test("a capture cannot turn an undated evidence receipt into known evidence", () => {
  const undated = input();
  undated.population[0].receipts[0].received_at = null;
  assert.throws(() => sealCandidateDecision(undated), /received_at/);
  assert.doesNotThrow(() => sealCandidateDecision({ ...undated, origin: "RECONSTRUCTED", decision_as_of: null }));
});

test("captured decisions reject invalid receipts and preserve date-only publication precision", () => {
  const invalidReceipt = input();
  invalidReceipt.population[0].receipts[0].received_at = "not-a-timestamp";
  assert.throws(() => sealCandidateDecision(invalidReceipt), /timestamp|offset/i);

  const inaccuratePrecision = input();
  inaccuratePrecision.population[0].receipts[0].published_at = "2026-12-01T08:55:00+09:00";
  inaccuratePrecision.population[0].receipts[0].publication_time_precision = "DATE_ONLY";
  assert.throws(() => sealCandidateDecision(inaccuratePrecision), /precision/);

  const dateOnlyPublication = input();
  dateOnlyPublication.population[0].receipts[0].published_at = "2026-12-01T00:00:00+09:00";
  dateOnlyPublication.population[0].receipts[0].publication_time_precision = "DATE_ONLY";
  assert.doesNotThrow(() => sealCandidateDecision(dateOnlyPublication));

  const impossibleChronology = input();
  impossibleChronology.population[0].receipts[0].published_at = "2026-12-01T08:55:00+09:00";
  impossibleChronology.population[0].receipts[0].publication_time_precision = "SOURCE_TIMESTAMP";
  impossibleChronology.population[0].receipts[0].received_at = "2026-12-01T08:54:00+09:00";
  assert.throws(() => sealCandidateDecision(impossibleChronology), /follows its receipt/);
});

test("legacy schema 1 reads derive observation IDs without rewriting the stored record", () => {
  temporaryLedger((directory) => {
    const decision = sealCandidateDecision(input());
    writeCandidateDecision(directory, decision);
    const path = resolve(directory, "2026-12-01", "INITIAL", `${decision.decision_id}.json`);
    const { observations: _observations, ...legacy } = decision;
    writeFileSync(path, JSON.stringify(legacy));

    assert.deepEqual(readCandidateDecision(directory, "2026-12-01", "INITIAL"), decision);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).observations, undefined);
  });
});

test("result seal hashes the cohort used by the selected phase", () => {
  const initial = sealCandidateDecision(input());
  const close = sealCandidateDecision({
    ...input({ phase: "CLOSE" }),
    top2: ["000003", "000002"],
    close_top2: ["000001", "000002"],
  });

  assert.notEqual(initial.result_hash, close.result_hash);
  assert.notEqual(initial.decision_id, close.decision_id);
});

test("reader rejects changed content, unsupported phases, dates and capture claims", () => {
  temporaryLedger((ledgerDirectory) => {
    const decision = sealCandidateDecision(input());
    writeCandidateDecision(ledgerDirectory, decision);
    const path = resolve(ledgerDirectory, "2026-12-01", "INITIAL", `${decision.decision_id}.json`);
    writeFileSync(path, readFileSync(path, "utf8").replace("regular_session_news_cohort", "stored_candidate_evidence"));

    assert.throws(() => readCandidateDecision(ledgerDirectory, "2026-12-01", "INITIAL"), /hash|digest|seal/i);
    assert.throws(() => sealCandidateDecision(input({ phase: "PREOPEN" })), /phase/i);
    assert.throws(() => sealCandidateDecision(input({ capturedAt: "2026-12-01T09:05:00" })), /timestamp|offset/i);
    assert.throws(() => sealCandidateDecision({ ...input(), business_date: "2026-02-30" }), /date/i);
    assert.throws(() => sealCandidateDecision({
      ...input(), population: input().population.map((row, index) => index === 0
        ? { ...row, receipts: [{ kind: "REPORT", reference: "reports:1", received_at: "2026-12-01T09:06:00+09:00" }] }
        : row),
    }), /after decision_as_of/i);
    assert.throws(() => sealCandidateDecision({
      ...input(), origin: "RECONSTRUCTED", decision_as_of: "2026-12-01T09:05:00+09:00",
    }), /historical decision_as_of/i);
  });
});

test("write refuses a forged object even when its target file already exists", () => {
  temporaryLedger((ledgerDirectory) => {
    const decision = sealCandidateDecision(input());
    writeCandidateDecision(ledgerDirectory, decision);

    assert.throws(() => writeCandidateDecision(ledgerDirectory, { ...decision, top2: ["000003"] }), /hash|digest|seal/i);
  });
});

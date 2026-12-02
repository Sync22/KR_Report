import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

import {
  getPreviousCandidateTrackingPreview,
  isPreviousCandidateTrackingPreviewEnabled,
  previousCandidateTradingDate,
  verifiedTradingDatesThrough,
} from "../src/server/previous-candidate-tracking.ts";
import { CANDIDATE_SELECTION_POLICY_VERSION } from "../src/domain/candidate-decision.ts";
import { writeCandidateDecision, sealCandidateDecision, writeCandidateObservationClosure } from "../src/server/candidate-decision-ledger.ts";

test("previous candidate preview is explicit and restricted to direct loopback requests", () => {
  const original = process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW;
  const originalPort = process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW_PORT;
  try {
    delete process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW;
    delete process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW_PORT;
    assert.equal(isPreviousCandidateTrackingPreviewEnabled("127.0.0.1:3010", null), false);
    process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW = "1";
    assert.equal(isPreviousCandidateTrackingPreviewEnabled("127.0.0.1:3010", null), true);
    assert.equal(isPreviousCandidateTrackingPreviewEnabled("127.0.0.1:3010", "public.example"), false);
    assert.equal(isPreviousCandidateTrackingPreviewEnabled("public.example", "127.0.0.1:3010"), false);
    process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW_PORT = "3011";
    assert.equal(isPreviousCandidateTrackingPreviewEnabled("127.0.0.1:3011", null), true);
    assert.equal(isPreviousCandidateTrackingPreviewEnabled("localhost:3011", "localhost:3011"), true);
    assert.equal(isPreviousCandidateTrackingPreviewEnabled("127.0.0.1:3010", null), false);
    assert.equal(isPreviousCandidateTrackingPreviewEnabled("127.0.0.1:3011", "public.example"), false);
    assert.equal(isPreviousCandidateTrackingPreviewEnabled("public.example", "127.0.0.1:3011"), false);
    process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW_PORT = "03011";
    assert.equal(isPreviousCandidateTrackingPreviewEnabled("127.0.0.1:3011", null), false);
  } finally {
    if (original === undefined) delete process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW;
    else process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW = original;
    if (originalPort === undefined) delete process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW_PORT;
    else process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW_PORT = originalPort;
  }
});

test("comparison uses the immediate verified prior session and holds unsupported dates", () => {
  assert.equal(previousCandidateTradingDate("2026-08-18"), "2026-08-14");
  assert.equal(previousCandidateTradingDate("2026-11-24"), "2026-11-23");
  assert.equal(previousCandidateTradingDate("2026-08-17"), null);
  assert.equal(previousCandidateTradingDate("2027-01-04"), null);
  assert.equal(previousCandidateTradingDate("2024-01-02"), null);
});

test("session history includes missing verified sessions and skips the August 17 holiday", () => {
  const dates = verifiedTradingDatesThrough("2026-08-19");
  assert.deepEqual(dates.slice(-3), ["2026-08-14", "2026-08-18", "2026-08-19"]);
});

test("ledger-backed preview cache invalidates after an external closure write", () => {
  const root = mkdtempSync(join(tmpdir(), "candidate-tracking-preview-"));
  const databasePath = join(root, "empty.db");
  const ledgerPath = join(root, "ledger");
  const database = new DatabaseSync(databasePath);
  const previousDatabasePath = process.env.STOCK_MONITOR_DB_PATH;
  const previousLedgerPath = process.env.STOCK_MONITOR_CANDIDATE_TRACKING_LEDGER;
  database.exec("CREATE TABLE daily_stock_summaries (business_date TEXT NOT NULL)");
  database.close();
  const capturedAt = "2026-12-01T10:05:00.000000+09:00";
  const decision = sealCandidateDecision({
    business_date: "2026-12-01",
    phase: "INITIAL",
    origin: "CAPTURED",
    captured_at: capturedAt,
    decision_as_of: capturedAt,
    policy_version: CANDIDATE_SELECTION_POLICY_VERSION,
    selector_revision: "cache-invalidation-test",
    selection_basis: "stored_candidate_evidence",
    selection_event_at: null,
    top2: ["000001"],
    close_top2: ["000001"],
    population: [{
      stock_code: "000001",
      stock_name: "Synthetic A",
      fallback_rank: 1,
      sort_tuple: { eligible: true, value_signal: 1, signal: 0, density: 0, report_count: 1, broker_count: 1, turnover: 0, stock_code: "000001" },
      why_notable: [],
      missing_information: [],
      report_count: 1,
      broker_count: 1,
      broker_targets: [],
      adverse_news: [],
      news_complete: false,
      receipts: [{ kind: "SUMMARY", reference: "summary:2026-12-01:000001", received_at: "2026-12-01T10:00:00+09:00" }],
    }],
    excluded_missing_code_count: 0,
    closed_observations: [],
  });

  try {
    process.env.STOCK_MONITOR_DB_PATH = databasePath;
    process.env.STOCK_MONITOR_CANDIDATE_TRACKING_LEDGER = ledgerPath;
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-02T09:00:00+09:00") });
    assert.equal(getPreviousCandidateTrackingPreview("2027-01-04").unavailable_reason, "CALENDAR_UNSUPPORTED");
    writeCandidateDecision(ledgerPath, decision);
    const first = getPreviousCandidateTrackingPreview("2026-12-02");
    assert.equal(first.observations[0].lifecycle, "TRACKING");
    assert.strictEqual(getPreviousCandidateTrackingPreview("2026-12-02"), first);

    const databaseUpdate = new DatabaseSync(databasePath);
    databaseUpdate.exec("CREATE TABLE cache_invalidation_probe (value INTEGER)");
    databaseUpdate.close();
    const databaseUpdated = getPreviousCandidateTrackingPreview("2026-12-02");
    assert.notStrictEqual(databaseUpdated, first);
    assert.strictEqual(getPreviousCandidateTrackingPreview("2026-12-02"), databaseUpdated);

    writeCandidateObservationClosure(ledgerPath, {
      business_date: "2026-12-02",
      stock_code: "000001",
      reason: "external worker closure",
      received_at: "2026-12-02T10:00:00+09:00",
    });
    const beforeClosureTime = getPreviousCandidateTrackingPreview("2026-12-02");
    assert.notStrictEqual(beforeClosureTime, databaseUpdated);
    assert.equal(beforeClosureTime.observations[0].lifecycle, "TRACKING");
    assert.strictEqual(getPreviousCandidateTrackingPreview("2026-12-02"), beforeClosureTime);
    mock.timers.setTime(new Date("2026-12-02T10:00:00+09:00").getTime());
    const updated = getPreviousCandidateTrackingPreview("2026-12-02");
    assert.equal(updated.observations[0].lifecycle, "EXPLICITLY_ENDED");

    const closureDirectory = join(ledgerPath, "observation-closures", "2026-12-02");
    const closurePath = join(closureDirectory, readdirSync(closureDirectory)[0]);
    const originalClosure = readFileSync(closurePath, "utf8");
    const tamperedClosure = originalClosure.replace("external worker closure", "external xorker closure");
    assert.notEqual(tamperedClosure, originalClosure);
    writeFileSync(closurePath, tamperedClosure);
    assert.equal(getPreviousCandidateTrackingPreview("2026-12-02").unavailable_reason, "READ_FAILED");
    writeFileSync(closurePath, originalClosure);
    const restored = getPreviousCandidateTrackingPreview("2026-12-02");
    assert.notStrictEqual(restored, updated);
    assert.equal(restored.observations[0].lifecycle, "EXPLICITLY_ENDED");
  } finally {
    if (previousDatabasePath === undefined) delete process.env.STOCK_MONITOR_DB_PATH;
    else process.env.STOCK_MONITOR_DB_PATH = previousDatabasePath;
    if (previousLedgerPath === undefined) delete process.env.STOCK_MONITOR_CANDIDATE_TRACKING_LEDGER;
    else process.env.STOCK_MONITOR_CANDIDATE_TRACKING_LEDGER = previousLedgerPath;
    mock.timers.reset();
    rmSync(root, { recursive: true, force: true });
  }
});

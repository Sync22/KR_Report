import assert from "node:assert/strict";
import test from "node:test";

import {
  isPreviousCandidateTrackingPreviewEnabled,
  previousCandidateTradingDate,
  verifiedTradingDatesThrough,
} from "../src/server/previous-candidate-tracking.ts";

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

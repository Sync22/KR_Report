import assert from "node:assert/strict";
import test from "node:test";

import {
  isPreviousCandidateTrackingPreviewEnabled,
  previousCandidateTradingDate,
} from "../src/server/previous-candidate-tracking.ts";

test("previous candidate preview is explicit and restricted to direct loopback requests", () => {
  const original = process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW;
  try {
    delete process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW;
    assert.equal(isPreviousCandidateTrackingPreviewEnabled("127.0.0.1:3010", null), false);
    process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW = "1";
    assert.equal(isPreviousCandidateTrackingPreviewEnabled("127.0.0.1:3010", null), true);
    assert.equal(isPreviousCandidateTrackingPreviewEnabled("127.0.0.1:3010", "public.example"), false);
    assert.equal(isPreviousCandidateTrackingPreviewEnabled("public.example", "127.0.0.1:3010"), false);
  } finally {
    if (original === undefined) delete process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW;
    else process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW = original;
  }
});

test("comparison uses the immediate verified prior session and holds unsupported dates", () => {
  assert.equal(previousCandidateTradingDate("2026-08-18"), "2026-08-14");
  assert.equal(previousCandidateTradingDate("2026-11-24"), "2026-11-23");
  assert.equal(previousCandidateTradingDate("2026-08-17"), null);
  assert.equal(previousCandidateTradingDate("2027-01-04"), null);
  assert.equal(previousCandidateTradingDate("2024-01-02"), null);
});

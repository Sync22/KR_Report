import assert from "node:assert/strict";
import test from "node:test";

import { targetOutcomeLabel } from "../src/domain/target-observation.ts";

test("target outcome distinguishes observed crossings from verified first dates", () => {
  assert.match(targetOutcomeLabel({
    status: "INSUFFICIENT_DATA", evidence_level: "PROVISIONAL",
    observed_crossing_date: "2026-08-12", observed_crossing_trading_days: 2,
    first_hit_date: null, hit_trading_days: null, missing_sessions: [], observed_through: "2026-08-12",
  }), /자료 부족.*저장 가격 교차.*D\+2.*가격 근거 미확인/);
  assert.match(targetOutcomeLabel({
    status: "HIT", evidence_level: "VERIFIED",
    observed_crossing_date: "2026-08-12", observed_crossing_trading_days: 2,
    first_hit_date: null, hit_trading_days: null, missing_sessions: ["2026-08-11"], observed_through: "2026-08-12",
  }), /도달 확인.*최초 도달일 미확정/);
  assert.match(targetOutcomeLabel({
    status: "HIT", evidence_level: "VERIFIED",
    observed_crossing_date: "2026-08-10", observed_crossing_trading_days: 0,
    first_hit_date: "2026-08-10", hit_trading_days: 0, missing_sessions: [], observed_through: "2026-08-12",
  }), /최초 도달 2026-08-10 \(D0\)/);
});

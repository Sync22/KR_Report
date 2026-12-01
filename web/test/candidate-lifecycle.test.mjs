import assert from "node:assert/strict";
import test from "node:test";

import { buildCandidateObservationTimeline } from "../src/domain/candidate-lifecycle.ts";

const POLICY = "stored-candidate-evidence-v1";

function row(stockCode, fallbackRank, { reports = 2, targets = [], adverse = [], newsStatus = "COMPLETE", missing = [] } = {}) {
  return {
    stock_code: stockCode,
    stock_name: stockCode === "000001" ? "관찰종목" : `종목${stockCode}`,
    fallback_rank: fallbackRank,
    why_notable: ["저장 리포트 집중"],
    missing_information: missing,
    report_count: reports,
    broker_count: targets.length,
    broker_targets: targets,
    adverse_news: adverse,
    news_complete: newsStatus === "COMPLETE",
    news_collection_status: newsStatus,
    receipts: reports ? [{ kind: "REPORT", reference: `report:${stockCode}`, received_at: `2026-11-${String(fallbackRank + 22).padStart(2, "0")}T09:00:00+09:00` }] : [],
  };
}

function decision(date, top2, population, phase = "INITIAL", extra = {}) {
  const capturedAt = `${date}T16:00:00+09:00`;
  return {
    schema_version: 1,
    input_hash: "input",
    result_hash: "result",
    decision_id: `${date}:${phase}`,
    business_date: date,
    phase,
    origin: "CAPTURED",
    captured_at: capturedAt,
    decision_as_of: capturedAt,
    policy_version: POLICY,
    selector_revision: "selector-1",
    selection_basis: "stored_candidate_evidence",
    selection_event_at: capturedAt,
    top2,
    close_top2: phase === "CLOSE" ? top2 : null,
    population,
    excluded_missing_code_count: 0,
    closed_observations: [],
    observations: top2.map((stock_code) => ({ stock_code, observation_id: `${stock_code}:${date}` })),
    ...extra,
  };
}

function stockRow(date, target, options = {}) {
  return row("000001", 3, {
    targets: [{ broker: "A증권", target, reference: `report:${date}`, business_date: date, received_at: `${date}T15:00:00+09:00` }],
    ...options,
  });
}

function point(date, top2, stock, otherRows = [], options = {}) {
  const population = [...otherRows, ...(stock ? [stock] : [])].map((item) => ({
    ...item,
    receipts: item.receipts.map((receipt) => receipt.received_at?.slice(0, 10) === date
      ? receipt : { ...receipt, received_at: `${date}T09:00:00+09:00` }),
  }));
  return {
    business_date: date,
    initial: decision(date, top2, population),
    close: null,
    closures: [],
    ...options,
  };
}

test("one five-session observation survives reselection, Top2 removal, no-report day, and evidence changes", () => {
  const dates = ["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27"];
  const adverse = {
    reference: "news:negative-1",
    source: "뉴스사",
    stock_code: "000001",
    business_date: dates[4],
    relevance: "direct",
    lineage_type: "independent",
    published_at: `${dates[4]}T09:00:00+09:00`,
    received_at: `${dates[4]}T09:05:00+09:00`,
  };
  const firstDayStock = stockRow(dates[0], 100);
  firstDayStock.receipts.push({ kind: "NEWS", reference: "news:after-decision", received_at: `${dates[0]}T17:00:00+09:00` });
  const points = [
    point(dates[0], ["000001", "000002"], firstDayStock, [row("000002", 2)]),
    point(dates[1], ["000001", "000003"], stockRow(dates[1], 100), [row("000003", 2)]),
    point(dates[2], ["000003", "000004"], null, [row("000003", 1), row("000004", 2)], {
      initial: decision(dates[2], ["000003", "000004"], [row("000003", 1), row("000004", 2)], "INITIAL", {
        capture_outcome: "COMPLETE",
        data_completeness: { reports: "COMPLETE", news: "NOT_RECORDED", toss_price: "NOT_RECORDED", toss_flow: "NOT_RECORDED", close_snapshot: "NOT_RECORDED" },
      }),
    }),
    point(dates[3], ["000003", "000004"], stockRow(dates[3], 120), [row("000003", 1), row("000004", 2)]),
    point(dates[4], ["000003", "000004"], stockRow(dates[4], 90, { adverse: [adverse] }), [row("000003", 1), row("000004", 2)]),
  ];

  const [observation] = buildCandidateObservationTimeline(points);
  assert.equal(observation.started_on, dates[0]);
  assert.equal(observation.start_origin, "CAPTURED");
  assert.equal(observation.latest_selected_on, dates[1]);
  assert.equal(observation.last_evidence_date, dates[4]);
  assert.equal(observation.selected_date_status, "TOP2_REMOVED");
  assert.equal(observation.lifecycle, "TRACKING");
  assert.equal(observation.checkpoints.length, 5);
  assert.ok(observation.checkpoints[0].receipt_times.every((item) => item.received_at !== `${dates[0]}T17:00:00+09:00`));
  assert.deepEqual(observation.checkpoints.map((item) => item.selection_status), [
    "TOP2_RETAINED", "TOP2_RETAINED", "TOP2_REMOVED", "TOP2_REMOVED", "TOP2_REMOVED",
  ]);
  assert.match(observation.checkpoints[2].summary, /신규 리포트 없음/);
  assert.ok(observation.checkpoints[2].data_gaps.includes("CURRENT_POPULATION_ABSENT"));
  assert.ok(observation.checkpoints[3].evidence_changes.includes("TARGET_RAISED"));
  assert.ok(observation.checkpoints[4].evidence_changes.includes("TARGET_LOWERED"));
  assert.ok(observation.checkpoints[4].evidence_changes.includes("NEW_ADVERSE_EVIDENCE"));
  assert.match(observation.checkpoints[4].summary, /직접·독립/);
  assert.ok(observation.baseline_comparison.evidence_changes.includes("TARGET_LOWERED"));
});

test("a complete no-row report capture does not advance stock-specific last evidence date", () => {
  const dates = ["2026-11-23", "2026-11-24"];
  const population = [row("000002", 1), row("000003", 2)];
  const observation = buildCandidateObservationTimeline([
    point(dates[0], ["000001", "000002"], stockRow(dates[0], 100), [row("000002", 2)]),
    point(dates[1], ["000002", "000003"], null, population, {
      initial: decision(dates[1], ["000002", "000003"], population, "INITIAL", {
        capture_outcome: "COMPLETE",
        data_completeness: { reports: "COMPLETE", news: "NOT_RECORDED", toss_price: "NOT_RECORDED", toss_flow: "NOT_RECORDED", close_snapshot: "NOT_RECORDED" },
      }),
    }),
  ])[0];

  assert.equal(observation.last_evidence_date, dates[0]);
  assert.equal(observation.selected_date_status, "TOP2_REMOVED");
  assert.match(observation.checkpoints[1].summary, /신규 리포트 없음/);
});

test("a session with no decision remains unknown across the August 17 market holiday", () => {
  const dates = ["2026-08-14", "2026-08-18", "2026-08-19"];
  const observation = buildCandidateObservationTimeline([
    point(dates[0], ["000001", "000002"], stockRow(dates[0], 100), [row("000002", 2)]),
    { business_date: dates[1], initial: null, close: null, closures: [] },
    point(dates[2], ["000001", "000003"], stockRow(dates[2], 100), [row("000003", 2)]),
  ])[0];
  assert.equal(observation.checkpoints.length, 3);
  assert.equal(observation.checkpoints[1].business_date, dates[1]);
  assert.ok(!observation.checkpoints.some((item) => item.business_date === "2026-08-17"));
  assert.equal(observation.checkpoints[1].selection_status, "TOP2_UNKNOWN");
  assert.ok(observation.checkpoints[1].data_gaps.includes("CURRENT_DECISION_UNAVAILABLE"));
  assert.equal(observation.lifecycle, "TRACKING");
  assert.equal(observation.selected_date_status, "TOP2_RETAINED");
  assert.equal(observation.last_evidence_date, dates[2]);
});

test("stored observation IDs are preserved and reconstructed IDs stay stable across replays", () => {
  const date = "2026-11-23";
  const reconstructed = decision(date, ["000001"], [stockRow(date, 100)], "INITIAL", {
    origin: "RECONSTRUCTED",
    decision_as_of: null,
    observations: [{ stock_code: "000001", observation_id: "ephemeral-replay-id" }],
  });
  const stable = { stock_code: "000001", observation_id: "ledger-observation-id" };
  const ephemeral = buildCandidateObservationTimeline([
    { business_date: date, initial: reconstructed, close: null, closures: [] },
  ])[0];
  const persisted = buildCandidateObservationTimeline([
    { business_date: date, initial: reconstructed, observation_references: [stable], close: null, closures: [] },
  ])[0];
  assert.equal(ephemeral.observation_id, "000001:2026-11-23");
  assert.equal(persisted.observation_id, stable.observation_id);
  assert.equal(ephemeral.baseline_comparison, null);
  assert.equal(ephemeral.start_origin, "RECONSTRUCTED");
});

test("missing and failed collection stays uncertain, and closure starts a new episode on reselection", () => {
  const dates = ["2026-11-23", "2026-11-24", "2026-11-25"];
  const points = [
    point(dates[0], ["000001", "000002"], stockRow(dates[0], 100), [row("000002", 2)]),
    point(dates[1], ["000003", "000004"], stockRow(dates[1], 100, { newsStatus: "FAILED", missing: ["뉴스 수집 실패"] }), [row("000003", 1), row("000004", 2)], {
      closures: [{ stock_code: "000001", reason: "관찰 종료 확인", received_at: `${dates[1]}T17:00:00+09:00` }],
    }),
    point(dates[2], ["000001", "000004"], stockRow(dates[2], 100), [row("000004", 2)]),
  ];

  const observations = buildCandidateObservationTimeline(points).filter((item) => item.stock_code === "000001");
  assert.equal(observations.length, 2);
  assert.equal(observations[0].lifecycle, "EXPLICITLY_ENDED");
  assert.equal(observations[0].ended_on, dates[1]);
  assert.equal(observations[0].selected_date_status, "TOP2_RETAINED");
  assert.ok(observations[0].checkpoints[1].data_gaps.includes("COLLECTION_FAILED"));
  assert.match(observations[0].closure_reason, /관찰 종료 확인/);
  assert.equal(observations[1].started_on, dates[2]);
  assert.match(observations[1].checkpoints[0].summary, /최초 INITIAL 판단에서 Top2에 선정/);
});

test("closure before today's selection ends the old episode before creating the reselected one", () => {
  const dates = ["2026-11-23", "2026-11-24"];
  const observations = buildCandidateObservationTimeline([
    point(dates[0], ["000001", "000002"], stockRow(dates[0], 100), [row("000002", 2)]),
    point(dates[1], ["000001", "000003"], stockRow(dates[1], 100), [row("000003", 2)], {
      closures: [{ stock_code: "000001", reason: "재선정 전 종료", received_at: `${dates[1]}T08:00:00+09:00` }],
    }),
  ]).filter((item) => item.stock_code === "000001");

  assert.equal(observations.length, 2);
  assert.equal(observations[0].ended_on, dates[1]);
  assert.equal(observations[0].selected_date_status, "TOP2_RETAINED");
  assert.equal(observations[1].started_on, dates[1]);
  assert.equal(observations[1].selected_date_status, "TOP2_RETAINED");
});

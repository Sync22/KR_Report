import assert from "node:assert/strict";
import test from "node:test";

import { comparePreviousCandidates } from "../src/domain/candidate-change.ts";

const PREVIOUS_DATE = "2026-11-23";
const CURRENT_DATE = "2026-11-24";

function candidate(stockCode, options = {}) {
  return {
    stock_code: stockCode,
    stock_name: options.stock_name ?? "종목 " + stockCode,
    fallback_rank: options.fallback_rank ?? null,
    why_notable: options.why_notable ?? [],
    missing_information: options.missing_information ?? [],
    report_count: options.report_count ?? 1,
    broker_count: options.broker_count ?? 1,
    broker_targets: options.broker_targets ?? [],
    adverse_news: options.adverse_news ?? [],
    news_complete: options.news_complete ?? true,
    receipts: options.receipts ?? [],
  };
}

function decision(date, options = {}) {
  return {
    schema_version: 1,
    decision_id: date + ":" + (options.phase ?? "INITIAL"),
    business_date: date,
    phase: options.phase ?? "INITIAL",
    origin: options.origin ?? "RECONSTRUCTED",
    captured_at: date + "T20:10:00+09:00",
    decision_as_of: date + "T20:00:00+09:00",
    policy_version: options.policy_version ?? "selector-v1",
    selector_revision: options.selector_revision ?? "selector-sha",
    selection_basis: options.selection_basis ?? "stored_candidate_evidence",
    selection_event_at: options.selection_event_at ?? null,
    top2: options.top2 ?? [],
    close_top2: options.close_top2 ?? null,
    population: options.population ?? [],
    excluded_missing_code_count: options.excluded_missing_code_count ?? 0,
    closed_observations: options.closed_observations ?? [],
    input_hash: "input-" + date,
    result_hash: "result-" + date,
  };
}

function priorDecision(options = {}) {
  return decision(PREVIOUS_DATE, {
    population: [
      candidate("000001", {
        stock_name: "삼성전자",
        fallback_rank: 1,
        why_notable: ["리포트 집중"],
        broker_targets: [{ broker: "A증권", target: 70000, reference: "rpt-a-old", received_at: PREVIOUS_DATE + "T09:00:00+09:00" }],
        receipts: [{ kind: "reports", reference: "rpt-a-old", received_at: PREVIOUS_DATE + "T09:05:00+09:00" }],
      }),
      candidate("000002", {
        stock_name: "SK하이닉스",
        fallback_rank: 2,
        why_notable: ["목표가 범위"],
        broker_targets: [{ broker: "B증권", target: 200000, reference: "rpt-b-old", received_at: PREVIOUS_DATE + "T09:00:00+09:00" }],
        receipts: [{ kind: "reports", reference: "rpt-b-old", received_at: PREVIOUS_DATE + "T09:05:00+09:00" }],
      }),
      candidate("000003", { stock_name: "NAVER", fallback_rank: 3 }),
    ],
    top2: ["000001", "000002"],
    ...options,
  });
}

test("keeps lifecycle separate from Top2 and explains comparable target strengthening", () => {
  const previous = priorDecision();
  const current = decision(CURRENT_DATE, {
    top2: ["000001", "000002"],
    population: [
      candidate("000001", {
        stock_name: "삼성전자",
        fallback_rank: 1,
        why_notable: ["목표가 범위 상향"],
        broker_targets: [{ broker: "A증권", target: 75000, reference: "rpt-a-new", received_at: CURRENT_DATE + "T09:05:00+09:00" }],
        receipts: [{ kind: "reports", reference: "rpt-a-new", received_at: CURRENT_DATE + "T09:06:00+09:00" }],
      }),
      candidate("000002", {
        stock_name: "SK하이닉스",
        fallback_rank: 2,
        broker_targets: [{ broker: "B증권", target: 200000, reference: "rpt-b-same", received_at: CURRENT_DATE + "T09:05:00+09:00" }],
        receipts: [{ kind: "reports", reference: "rpt-b-same", received_at: CURRENT_DATE + "T09:06:00+09:00" }],
      }),
    ],
  });

  const changes = comparePreviousCandidates(previous, current, CURRENT_DATE);
  const samsung = changes.find((item) => item.stock_code === "000001");

  assert.equal(changes.length, 2);
  assert.equal(samsung.state, "CONTINUED");
  assert.equal(samsung.today_selected, true);
  assert.ok(samsung.reasons.includes("RETAINED"));
  assert.ok(samsung.reasons.includes("EVIDENCE_STRENGTHENED"));
  assert.equal(samsung.reasons.includes("DISPLACED_BY_NEW_CANDIDATE"), false);
  assert.deepEqual(samsung.explanations.map((line) => line.label), [
    "어제 관찰한 이유", "오늘 달라진 사실", "Top2 변화", "확인되지 않은 자료", "다음 확인",
  ]);
  assert.ok(samsung.explanations.every((line) => line.dates.length > 0));
  assert.ok(samsung.explanations.some((line) => line.text.includes("A증권") && line.text.includes("70000원 → 75000원")));
  assert.ok(samsung.explanations.every((line) => !line.text.includes("rpt-a-old") && !line.text.includes("rpt-a-new")));
});

test("calls a fallback candidate displacement only when removing a new entrant restores the prior candidate", () => {
  const previous = priorDecision({
    origin: "CAPTURED",
    population: [
      candidate("000001", { stock_name: "삼성전자", fallback_rank: 4 }),
      candidate("000002", {
        stock_name: "SK하이닉스",
        fallback_rank: 2,
        broker_targets: [{ broker: "B증권", target: 200000, reference: "rpt-b-old", received_at: PREVIOUS_DATE + "T09:00:00+09:00" }],
      }),
      candidate("000003", { stock_name: "NAVER", fallback_rank: 1 }),
    ],
    top2: ["000003", "000002"],
  });
  const current = decision(CURRENT_DATE, {
    origin: "CAPTURED",
    top2: ["000004", "000003"],
    population: [
      candidate("000004", {
        stock_name: "신규 진입",
        fallback_rank: 1,
        receipts: [{ kind: "REPORT", reference: "rpt-new-entry", received_at: CURRENT_DATE + "T08:45:00+09:00" }],
      }),
      candidate("000003", { stock_name: "NAVER", fallback_rank: 2 }),
      candidate("000002", {
        stock_name: "SK하이닉스",
        fallback_rank: 3,
        broker_targets: [{ broker: "B증권", target: 180000, reference: "rpt-b-revised", received_at: CURRENT_DATE + "T09:05:00+09:00" }],
      }),
      candidate("000001", { stock_name: "삼성전자", fallback_rank: 4 }),
    ],
  });

  const change = comparePreviousCandidates(previous, current, CURRENT_DATE)
    .find((item) => item.stock_code === "000002");

  assert.equal(change.state, "CONTINUED");
  assert.equal(change.today_selected, false);
  assert.equal(change.previous_rank, 2);
  assert.equal(change.current_rank, 3);
  assert.ok(change.reasons.includes("DISPLACED_BY_NEW_CANDIDATE"));
  assert.ok(change.reasons.includes("EVIDENCE_WEAKENED"));
  assert.ok(change.explanations.some((line) => line.text.includes("000004")));
  assert.ok(change.explanations.some((line) => line.text.includes("B증권") && line.text.includes("200000원 → 180000원")));
  assert.ok(change.explanations.every((line) => !line.text.includes("rpt-b-old") && !line.text.includes("rpt-b-revised")));
});

test("does not infer displacement from a regular-session cohort change", () => {
  const previous = priorDecision({ selection_basis: "regular_session_news_cohort" });
  const current = decision(CURRENT_DATE, {
    selection_basis: "regular_session_news_cohort",
    selection_event_at: CURRENT_DATE + "T09:00:00+09:00",
    top2: ["000001", "000003"],
    population: [
      candidate("000001", { stock_name: "삼성전자", fallback_rank: 1 }),
      candidate("000002", { stock_name: "SK하이닉스", fallback_rank: 2 }),
      candidate("000003", { stock_name: "NAVER", fallback_rank: 3 }),
    ],
  });
  const change = comparePreviousCandidates(previous, current, CURRENT_DATE)
    .find((item) => item.stock_code === "000002");

  assert.equal(change.state, "CONTINUED");
  assert.equal(change.today_selected, false);
  assert.equal(change.reasons.includes("DISPLACED_BY_NEW_CANDIDATE"), false);
  assert.ok(change.reasons.includes("UNDETERMINED"));
});

test("reports only current direct adverse evidence", () => {
  const previous = priorDecision();
  const current = decision(CURRENT_DATE, {
    top2: ["000001", "000002"],
    population: [
      candidate("000001", {
        stock_name: "삼성전자",
        fallback_rank: 1,
        why_notable: ["새 부정적 뉴스 확인"],
        adverse_news: [{ reference: "news-direct-negative", received_at: CURRENT_DATE + "T10:00:00+09:00" }],
        news_complete: true,
      }),
      candidate("000002", { stock_name: "SK하이닉스", fallback_rank: 2 }),
    ],
  });
  const change = comparePreviousCandidates(previous, current, CURRENT_DATE)
    .find((item) => item.stock_code === "000001");

  assert.ok(change.reasons.includes("NEW_ADVERSE_EVIDENCE"));
  assert.ok(change.explanations.some((line) => line.label === "오늘 달라진 사실" && line.dates.includes(CURRENT_DATE)));
  assert.ok(change.explanations.every((line) => !line.text.includes("news-direct-negative")));
});

test("does not turn absent current rows into termination or evidence weakening", () => {
  const previous = priorDecision();
  const current = decision(CURRENT_DATE, {
    population: [candidate("000003", { stock_name: "NAVER", fallback_rank: 1 })],
    top2: ["000003"],
    excluded_missing_code_count: 1,
  });
  const change = comparePreviousCandidates(previous, current, CURRENT_DATE)
    .find((item) => item.stock_code === "000001");

  assert.equal(change.state, "UNDETERMINED");
  assert.equal(change.today_selected, false);
  assert.ok(change.reasons.includes("DATA_INCOMPLETE"));
  assert.ok(change.reasons.includes("UNDETERMINED"));
  assert.equal(change.reasons.includes("EVIDENCE_WEAKENED"), false);
  assert.equal(change.reasons.includes("OBSERVATION_ENDED"), false);
});

test("keeps the prior observation unresolved when today's decision is unavailable", () => {
  const changes = comparePreviousCandidates(priorDecision(), null, CURRENT_DATE);
  assert.equal(changes.length, 2);
  assert.ok(changes.every((change) => change.state === "UNDETERMINED"));
  assert.ok(changes.every((change) => change.today_selected === null));
  assert.ok(changes.every((change) => change.current_date === CURRENT_DATE));
  assert.ok(changes.every((change) => change.reasons.includes("DATA_INCOMPLETE")));
});

test("only explicit timestamped closure ends an observation", () => {
  const previous = priorDecision();
  const current = decision(CURRENT_DATE, {
    origin: "CAPTURED",
    population: [candidate("000002", { stock_name: "SK하이닉스", fallback_rank: 1 })],
    top2: ["000002"],
    closed_observations: [{ stock_code: "000001", reason: "operator-confirmed-complete", received_at: CURRENT_DATE + "T18:00:00+09:00" }],
  });
  const change = comparePreviousCandidates(previous, current, CURRENT_DATE)
    .find((item) => item.stock_code === "000001");

  assert.equal(change.state, "ENDED");
  assert.ok(change.reasons.includes("OBSERVATION_ENDED"));
  assert.ok(change.explanations.some((line) => line.text.includes("operator-confirmed-complete")));
});

test("an older target received later does not replace the latest dated broker target", () => {
  const previous = priorDecision();
  const current = decision(CURRENT_DATE, {
    top2: ["000001"],
    population: [candidate("000001", { broker_targets: [
      { broker: "A증권", target: 75000, business_date: CURRENT_DATE, reference: "today-target", received_at: CURRENT_DATE + "T09:00:00+09:00" },
      { broker: "A증권", target: 69000, business_date: PREVIOUS_DATE, reference: "old-target-late", received_at: CURRENT_DATE + "T10:00:00+09:00" },
    ] })],
  });
  const [change] = comparePreviousCandidates(previous, current, CURRENT_DATE);
  assert.ok(change.reasons.includes("EVIDENCE_STRENGTHENED"));
  assert.ok(!change.reasons.includes("EVIDENCE_WEAKENED"));
});

test("a later verified closure ends only the observation and leaves the initial Top2 intact", () => {
  const previous = priorDecision();
  const current = decision(CURRENT_DATE, {
    population: [candidate("000002", { stock_name: "SK하이닉스", fallback_rank: 1 })], top2: ["000002"],
  });
  const closure = { stock_code: "000001", reason: "관찰 종료 확인", received_at: CURRENT_DATE + "T21:00:00+09:00" };
  const change = comparePreviousCandidates(previous, current, CURRENT_DATE, [closure]).find((item) => item.stock_code === "000001");
  assert.equal(change.state, "ENDED");
  assert.equal(change.today_selected, false);
  assert.deepEqual(current.top2, ["000002"]);
  const unverified = comparePreviousCandidates(previous, { ...current, closed_observations: [closure] }, CURRENT_DATE);
  assert.equal(unverified.find((item) => item.stock_code === "000001").state, "UNDETERMINED");
});

test("marks rebuilt history as reconstructed and connects explanation to five dated facts", () => {
  const previous = priorDecision({ origin: "RECONSTRUCTED" });
  const current = decision(CURRENT_DATE, {
    origin: "RECONSTRUCTED",
    top2: ["000001", "000002"],
    population: [
      candidate("000001", { stock_name: "삼성전자", fallback_rank: 1 }),
      candidate("000002", { stock_name: "SK하이닉스", fallback_rank: 2 }),
    ],
  });
  const result = comparePreviousCandidates(previous, current, CURRENT_DATE);

  assert.equal(result.every((item) => item.explanations.length === 5), true);
  assert.equal(result.every((item) => item.explanations[0].text.includes("재구성")), true);
  const datedLinesAreScoped = result.every((item) => item.explanations.every((line) =>
    line.dates.length > 0 && line.dates.every((date) => [PREVIOUS_DATE, CURRENT_DATE].includes(date))));
  assert.equal(datedLinesAreScoped, true);
});

test("keeps multiple causes and treats unavailable evidence as a gap", () => {
  const previous = priorDecision();
  const current = decision(CURRENT_DATE, {
    selection_basis: "stored_candidate_evidence",
    top2: ["000004", "000003"],
    population: [
      candidate("000004", { stock_name: "신규 후보", fallback_rank: 1 }),
      candidate("000003", { stock_name: "NAVER", fallback_rank: 2 }),
      candidate("000002", {
        stock_name: "SK하이닉스",
        fallback_rank: 3,
        broker_targets: [{ broker: "B증권", target: null, reference: "future-report", received_at: CURRENT_DATE + "T22:00:00+09:00" }],
        missing_information: ["종목 수급 저장값 없음"],
        receipts: [{ kind: "flow", reference: "flow-not-yet-ready", received_at: null }],
        news_complete: false,
      }),
    ],
  });
  const change = comparePreviousCandidates(previous, current, CURRENT_DATE)
    .find((item) => item.stock_code === "000002");

  assert.ok(change.reasons.includes("DATA_INCOMPLETE"));
  assert.equal(change.reasons.includes("NEW_ADVERSE_EVIDENCE"), false);
  assert.equal(change.reasons.includes("DISPLACED_BY_NEW_CANDIDATE"), false);
  assert.ok(change.explanations.some((line) => line.label === "확인되지 않은 자료"));
});

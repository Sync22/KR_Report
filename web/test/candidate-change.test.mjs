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
  assert.equal(samsung.reasons.includes("EVIDENCE_STRENGTHENED"), false);
  assert.equal(samsung.selection_status, "TOP2_RETAINED");
  assert.deepEqual(samsung.evidence_changes, ["TARGET_RAISED"]);
  assert.equal(samsung.lifecycle, "LIFECYCLE_UNDETERMINED");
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
  assert.equal(change.reasons.includes("EVIDENCE_WEAKENED"), false);
  assert.equal(change.selection_status, "TOP2_REMOVED");
  assert.deepEqual(change.evidence_changes, ["TARGET_LOWERED"]);
  assert.equal(change.lifecycle, "TRACKING");
  assert.ok(change.explanations.some((line) => line.text.includes("000004")));
  assert.ok(change.explanations.some((line) => line.text.includes("B증권") && line.text.includes("200000원 → 180000원")));
  assert.ok(change.explanations.every((line) => !line.text.includes("rpt-b-old") && !line.text.includes("rpt-b-revised")));
});

test("does not infer displacement from a regular-session cohort change", () => {
  const previous = priorDecision({ selection_basis: "stored_candidate_evidence" });
  const current = decision(CURRENT_DATE, {
    selection_basis: "regular_session_news_cohort",
    selection_event_at: CURRENT_DATE + "T09:00:00+09:00",
    top2: ["000001", "000003"],
    population: [
      candidate("000001", { stock_name: "삼성전자", fallback_rank: 1 }),
      candidate("000002", { stock_name: "SK하이닉스", fallback_rank: 2, news_complete: false }),
      candidate("000003", { stock_name: "NAVER", fallback_rank: 3 }),
    ],
  });
  const change = comparePreviousCandidates(previous, current, CURRENT_DATE)
    .find((item) => item.stock_code === "000002");

  assert.equal(change.state, "CONTINUED");
  assert.equal(change.selection_status, "TOP2_REMOVED");
  assert.ok(change.data_gaps.includes("DECISION_NOT_COMPARABLE"));
  assert.ok(change.evidence_changes.includes("EVIDENCE_COMPARISON_UNAVAILABLE"));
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
        adverse_news: [
          { reference: "news-direct-negative", source: "테스트 언론", stock_code: "000001", business_date: CURRENT_DATE,
            relevance: "direct", lineage_type: "independent", published_at: CURRENT_DATE + "T09:00:00+09:00",
            received_at: CURRENT_DATE + "T10:00:00+09:00" },
          { reference: "legacy-negative", received_at: CURRENT_DATE + "T10:15:00+09:00" },
          { reference: "other-stock-negative", source: "다른 종목 자료", stock_code: "000002", business_date: CURRENT_DATE,
            relevance: "direct", lineage_type: "independent", published_at: CURRENT_DATE + "T09:00:00+09:00",
            received_at: CURRENT_DATE + "T10:00:00+09:00" },
        ],
        news_complete: true,
      }),
      candidate("000002", { stock_name: "SK하이닉스", fallback_rank: 2 }),
    ],
  });
  const change = comparePreviousCandidates(previous, current, CURRENT_DATE)
    .find((item) => item.stock_code === "000001");

  assert.ok(change.reasons.includes("NEW_ADVERSE_EVIDENCE"));
  assert.ok(change.evidence_changes.includes("NEW_ADVERSE_EVIDENCE"));
  assert.ok(change.explanations.some((line) => line.label === "오늘 달라진 사실" && line.dates.includes(CURRENT_DATE)));
  assert.ok(change.explanations.every((line) => !line.text.includes("news-direct-negative")));
  assert.ok(change.explanations.some((line) => line.text.includes("테스트 언론") && line.text.includes("T10:00:00+09:00")));
  assert.ok(change.explanations.every((line) => !line.text.includes("다른 종목 자료")));
});

for (const { evidence, targets, fact } of [
  { evidence: "TARGET_RAISED", targets: [75000, 67000], fact: "상향" },
  { evidence: "TARGET_LOWERED", targets: [65000, 67000], fact: "하향" },
  { evidence: "TARGET_CONFLICT", targets: [75000, 64000], fact: "상향·하향 상충" },
]) {
  test(`${evidence} and verified new adverse news share one dated evidence summary`, () => {
    const previous = priorDecision({ origin: "CAPTURED" });
    previous.population[0].broker_targets.push({
      broker: "B증권", target: 67000, business_date: PREVIOUS_DATE,
      reference: "earlier-b-target", received_at: PREVIOUS_DATE + "T09:00:00+09:00",
    });
    const article = {
      reference: "new-direct-adverse", source: "테스트 언론", stock_code: "000001", business_date: CURRENT_DATE,
      relevance: "direct", lineage_type: "independent", published_at: CURRENT_DATE + "T09:00:00+09:00",
      received_at: CURRENT_DATE + "T10:00:00+09:00",
    };
    const current = decision(CURRENT_DATE, {
      origin: "CAPTURED",
      top2: ["000001", "000002"],
      population: [candidate("000001", {
        broker_targets: targets.map((target, index) => ({
          broker: ["A증권", "B증권"][index], target, business_date: CURRENT_DATE,
          reference: `current-target-${index}`, received_at: CURRENT_DATE + "T09:30:00+09:00",
        })),
        adverse_news: [article],
      }), candidate("000002")],
    });

    const [change] = comparePreviousCandidates(previous, current, CURRENT_DATE);
    assert.equal(change.selection_status, "TOP2_RETAINED");
    assert.equal(change.lifecycle, "TRACKING");
    assert.deepEqual(change.evidence_changes, [evidence, "NEW_ADVERSE_EVIDENCE"]);
    assert.equal(change.summary, `동일 증권사 목표가 ${fact}과 직접·독립 기사의 새 부정 내용이 확인됐습니다.`);
    const details = change.explanations.find((line) => line.label === "오늘 달라진 사실");
    assert.deepEqual(details.dates, [PREVIOUS_DATE, CURRENT_DATE]);
    assert.match(details.text, /테스트 언론.*T10:00:00\+09:00/);

    article.received_at = CURRENT_DATE + "T20:01:00+09:00";
    const [beforeReceipt] = comparePreviousCandidates(previous, current, CURRENT_DATE);
    assert.deepEqual(beforeReceipt.evidence_changes, [evidence]);
    assert.doesNotMatch(beforeReceipt.summary, /부정 내용/);
  });
}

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
  assert.ok(change.evidence_changes.includes("TARGET_RAISED"));
  assert.ok(!change.evidence_changes.includes("TARGET_LOWERED"));
});

test("selection, conflicting target facts and lifecycle are separate axes", () => {
  const previous = priorDecision({ origin: "CAPTURED" });
  previous.population[0].broker_targets.push({
    broker: "B증권", target: 67000, business_date: PREVIOUS_DATE,
    reference: "previous-b-target", received_at: PREVIOUS_DATE + "T09:00:00+09:00",
  });
  const current = decision(CURRENT_DATE, {
    origin: "CAPTURED",
    top2: ["000001", "000002"],
    population: [candidate("000001", { broker_targets: [
      { broker: "A증권", target: 75000, business_date: CURRENT_DATE, reference: "a-up", received_at: CURRENT_DATE + "T09:00:00+09:00" },
      { broker: "B증권", target: 64000, business_date: CURRENT_DATE, reference: "b-down", received_at: CURRENT_DATE + "T09:00:00+09:00" },
    ] }), candidate("000002")],
  });
  const [change] = comparePreviousCandidates(previous, current, CURRENT_DATE);
  assert.equal(change.selection_status, "TOP2_RETAINED");
  assert.deepEqual(change.evidence_changes, ["TARGET_CONFLICT"]);
  assert.equal(change.lifecycle, "TRACKING");
  assert.equal(change.evidence_level, "CAPTURED");
  assert.equal(change.summary, "동일 증권사 목표가 상향과 하향이 엇갈립니다.");
  assert.ok(!change.reasons.includes("EVIDENCE_STRENGTHENED"));
  assert.ok(!change.reasons.includes("EVIDENCE_WEAKENED"));
});

test("Top2 exclusion and a confirmed lower target are labeled separately", () => {
  const previous = priorDecision({ origin: "CAPTURED" });
  const current = decision(CURRENT_DATE, {
    origin: "CAPTURED",
    top2: ["000003", "000002"],
    population: [candidate("000001", { fallback_rank: 3, broker_targets: [
      { broker: "A증권", target: 65000, business_date: CURRENT_DATE, reference: "a-down", received_at: CURRENT_DATE + "T09:00:00+09:00" },
    ] }), candidate("000002"), candidate("000003")],
  });
  const [change] = comparePreviousCandidates(previous, current, CURRENT_DATE);
  assert.equal(change.selection_status, "TOP2_REMOVED");
  assert.deepEqual(change.evidence_changes, ["TARGET_LOWERED"]);
  assert.equal(change.lifecycle, "TRACKING");
  assert.equal(change.summary, "동일 증권사 목표가가 하향됐습니다.");
});

test("explicit closure is independent of current Top2 retention", () => {
  const previous = priorDecision({ origin: "CAPTURED" });
  const current = decision(CURRENT_DATE, {
    origin: "CAPTURED",
    top2: ["000001", "000002"],
    population: [candidate("000001"), candidate("000002")],
  });
  const closure = { stock_code: "000001", reason: "operator confirmed end", received_at: CURRENT_DATE + "T18:00:00+09:00" };
  const [change] = comparePreviousCandidates(previous, current, CURRENT_DATE, [closure]);
  assert.equal(change.selection_status, "TOP2_RETAINED");
  assert.equal(change.lifecycle, "EXPLICITLY_ENDED");
  assert.doesNotMatch(change.summary, /관찰 종료/);
  assert.ok(change.explanations.some((line) => line.text.includes("operator confirmed end")));
});

test("reconstructed records do not claim a preserved lifecycle and unknown collection stays unknown", () => {
  const previous = priorDecision({ origin: "RECONSTRUCTED" });
  const current = decision(CURRENT_DATE, {
    origin: "RECONSTRUCTED",
    top2: ["000001", "000002"],
    population: [candidate("000001", { news_complete: false }), candidate("000002")],
  });
  const [change] = comparePreviousCandidates(previous, current, CURRENT_DATE);
  assert.equal(change.lifecycle, "LIFECYCLE_UNDETERMINED");
  assert.equal(change.evidence_level, "RECONSTRUCTED");
  assert.deepEqual(change.evidence_changes, ["EVIDENCE_COMPARISON_UNAVAILABLE"]);
  assert.ok(change.data_gaps.includes("COLLECTION_STATUS_UNKNOWN"));
  assert.ok(!change.data_gaps.includes("COLLECTION_FAILED"));
  assert.equal(change.summary, "비교 가능한 근거 자료가 부족해 변화 여부를 확인할 수 없습니다.");
});

test("today population absence does not imply failed collection or weaker evidence", () => {
  const previous = priorDecision({ origin: "CAPTURED" });
  const current = decision(CURRENT_DATE, { origin: "CAPTURED", top2: ["000003"], population: [candidate("000003") ] });
  const [change] = comparePreviousCandidates(previous, current, CURRENT_DATE);
  assert.equal(change.selection_status, "TOP2_REMOVED");
  assert.ok(change.data_gaps.includes("CURRENT_POPULATION_ABSENT"));
  assert.ok(change.data_gaps.includes("EXCLUSION_UNEXPLAINED"));
  assert.ok(!change.data_gaps.includes("COLLECTION_FAILED"));
  assert.ok(!change.evidence_changes.includes("TARGET_LOWERED"));
});

test("missing current decision has unknown selection while prior captured lifecycle stays open", () => {
  const [change] = comparePreviousCandidates(priorDecision({ origin: "CAPTURED" }), null, CURRENT_DATE);
  assert.equal(change.selection_status, "TOP2_UNKNOWN");
  assert.equal(change.lifecycle, "TRACKING");
  assert.equal(change.evidence_level, "UNAVAILABLE");
  assert.ok(change.data_gaps.includes("CURRENT_DECISION_UNAVAILABLE"));
});

test("unchanged comparable evidence is distinct from unavailable comparison", () => {
  const previous = priorDecision({ origin: "CAPTURED" });
  const current = decision(CURRENT_DATE, {
    origin: "CAPTURED",
    population: [candidate("000001", { news_complete: true }), candidate("000002", { news_complete: true })],
    top2: ["000001", "000002"],
  });
  const [change] = comparePreviousCandidates(previous, current, CURRENT_DATE);
  assert.ok(change.evidence_changes.includes("NO_CONFIRMED_CHANGE"));
  assert.ok(!change.evidence_changes.includes("EVIDENCE_COMPARISON_UNAVAILABLE"));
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

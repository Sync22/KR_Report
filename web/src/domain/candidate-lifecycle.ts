import type { CandidateChange, CandidateChangeExplanation, CandidateEvidenceChange, CandidateObservationLifecycle, CandidateSelectionStatus, CandidateDataGap } from "./candidate-change.ts";
import type { CandidateDecision, CandidateDecisionRow, CandidateEvidenceReceipt, CandidateInitialComparison } from "./candidate-decision.ts";
import { compareCandidateObservation } from "./candidate-change.ts";

export type CandidateObservationDay = {
  business_date: string;
  initial: CandidateDecision | null;
  observation_references?: CandidateDecision["observations"];
  close: CandidateDecision | null;
  closures: CandidateDecision["closed_observations"];
};

export type CandidateCloseComparison = CandidateInitialComparison;
export type CandidateSelectedDateStatus = CandidateSelectionStatus;

export type CandidateObservationCheckpoint = {
  business_date: string;
  origin: CandidateDecision["origin"] | null;
  decision_as_of: string | null;
  selection_status: CandidateSelectionStatus;
  selection_rank: number | null;
  evidence_changes: CandidateEvidenceChange[];
  data_gaps: CandidateDataGap[];
  evidence_level: CandidateChange["evidence_level"];
  capture_outcome: CandidateDecision["capture_outcome"] | null;
  data_completeness: CandidateDecision["data_completeness"] | null;
  summary: string;
  details: CandidateChangeExplanation[];
  receipt_times: { kind: CandidateEvidenceReceipt["kind"]; received_at: string }[];
  close_origin: CandidateDecision["origin"] | null;
  close_decision_as_of: string | null;
  close_receipt_times: { kind: CandidateEvidenceReceipt["kind"]; received_at: string }[];
  report_count: number | null;
  close_capture_outcome: CandidateDecision["capture_outcome"] | null;
  close_data_completeness: CandidateDecision["data_completeness"] | null;
  close_top2_status: CandidateSelectionStatus;
  close_initial_comparison: CandidateCloseComparison | null;
};

export type CandidateObservation = {
  observation_id: string;
  stock_code: string;
  stock_name: string;
  started_on: string;
  start_origin: CandidateDecision["origin"];
  start_rank: number;
  start_reason: string[];
  latest_selected_on: string;
  latest_selected_rank: number;
  last_evidence_date: string | null;
  last_evidence_origin: CandidateDecision["origin"] | null;
  selected_date_status: CandidateSelectedDateStatus;
  baseline_comparison_date: string | null;
  baseline_comparison: {
    evidence_changes: CandidateEvidenceChange[];
    data_gaps: CandidateDataGap[];
    evidence_level: CandidateChange["evidence_level"];
    summary: string;
    details: CandidateChangeExplanation[];
  } | null;
  lifecycle: CandidateObservationLifecycle;
  ended_on: string | null;
  closure_reason: string | null;
  selection_status: CandidateSelectionStatus;
  evidence_level: CandidateChange["evidence_level"];
  summary: string;
  checkpoints: CandidateObservationCheckpoint[];
};

type OpenObservation = CandidateObservation & {
  initial_evidence_decision: CandidateDecision | null;
  last_evidence_decision: CandidateDecision | null;
};

function rowFor(decision: CandidateDecision | null, stockCode: string): CandidateDecisionRow | undefined {
  return decision?.population.find((row) => row.stock_code === stockCode);
}

function decisionStatus(decision: CandidateDecision | null, stockCode: string): CandidateSelectionStatus {
  return !decision ? "TOP2_UNKNOWN" : decision.top2.includes(stockCode) ? "TOP2_RETAINED" : "TOP2_REMOVED";
}

function receiptIsAvailable(decision: CandidateDecision, receivedAt: string): boolean {
  const received = Date.parse(receivedAt);
  if (!Number.isFinite(received)) return false;
  if (decision.origin === "CAPTURED") {
    const cutoff = decision.decision_as_of ? Date.parse(decision.decision_as_of) : Number.NaN;
    return Number.isFinite(cutoff) && received <= cutoff;
  }
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(received));
  const part = (name: string) => parts.find((item) => item.type === name)?.value ?? "00";
  return [part("year"), part("month"), part("day")].join("-") <= decision.business_date;
}

function receiptTimes(decision: CandidateDecision | null, row: CandidateDecisionRow | undefined): CandidateObservationCheckpoint["receipt_times"] {
  if (!decision || !row) return [];
  const candidates = [
    ...row.receipts,
    ...row.broker_targets.map((item) => ({ kind: "REPORT" as const, reference: item.reference, received_at: item.received_at })),
    ...row.adverse_news.map((item) => ({ kind: "NEWS" as const, reference: item.reference, received_at: item.received_at })),
  ];
  const unique = new Map<string, CandidateObservationCheckpoint["receipt_times"][number]>();
  for (const item of candidates) {
    if (!item.received_at || !receiptIsAvailable(decision, item.received_at)) continue;
    unique.set(item.kind + "|" + item.received_at, { kind: item.kind, received_at: item.received_at });
  }
  return [...unique.values()].sort((left, right) => left.received_at.localeCompare(right.received_at));
}

function hasAvailableEvidence(decision: CandidateDecision, row: CandidateDecisionRow): boolean {
  return decision.origin === "RECONSTRUCTED" || receiptTimes(decision, row).length > 0;
}

function closeStatus(decision: CandidateDecision | null, stockCode: string): CandidateSelectionStatus {
  const top2 = decision?.close_top2;
  return !top2 ? "TOP2_UNKNOWN" : top2.includes(stockCode) ? "TOP2_RETAINED" : "TOP2_REMOVED";
}

function closeComparison(decision: CandidateDecision | null): CandidateCloseComparison | null {
  return decision?.initial_comparison ?? null;
}

function observationId(decision: CandidateDecision, stockCode: string, stableReferences?: CandidateDecision["observations"]): string {
  const references = stableReferences ?? (decision.origin === "CAPTURED" ? decision.observations : []);
  return references.find((item) => item.stock_code === stockCode)?.observation_id ?? `${stockCode}:${decision.business_date}`;
}

function checkpointSummary(
  decision: CandidateDecision | null,
  row: CandidateDecisionRow | undefined,
  change: CandidateChange | null,
  started: boolean,
): string {
  if (!decision) return "당일 판단 기록이 없어 Top2 포함 여부와 근거 변화를 확인할 수 없습니다.";
  if (!row) {
    return decision.origin === "CAPTURED" && decision.data_completeness?.reports === "COMPLETE"
      ? "보고서 수집 완료 기록에서 신규 리포트 없음. 후보 근거 변화를 확인할 수 없습니다."
      : "당일 저장 후보 모집단에서 종목을 확인하지 못해 근거 변화를 비교할 수 없습니다.";
  }
  const summary = started
    ? "최초 INITIAL 판단에서 Top2에 선정됐습니다."
    : change?.summary ?? "비교 기준 자료를 확인할 수 없습니다.";
  return row.report_count === 0 ? `${summary} 신규 리포트 없음.` : summary;
}

function closeBeforeInitial(closure: CandidateDecision["closed_observations"][number], decision: CandidateDecision | null): boolean {
  if (!decision || decision.origin !== "CAPTURED" || !decision.decision_as_of) return false;
  const closureAt = Date.parse(closure.received_at);
  const decisionAt = Date.parse(decision.decision_as_of);
  return Number.isFinite(closureAt) && Number.isFinite(decisionAt) && closureAt <= decisionAt;
}

function closeObservation(
  observation: OpenObservation,
  businessDate: string,
  reason: string,
  decision: CandidateDecision | null,
): void {
  const last = observation.checkpoints.at(-1);
  if (last?.business_date === businessDate) {
    last.summary += ` 관찰 종료 확인: ${reason}.`;
  } else {
    observation.checkpoints.push({
      business_date: businessDate,
      origin: decision?.origin ?? null,
      decision_as_of: decision?.decision_as_of ?? null,
      selection_status: decisionStatus(decision, observation.stock_code),
      selection_rank: null,
      evidence_changes: [],
      data_gaps: [],
      evidence_level: "UNAVAILABLE",
      capture_outcome: null,
      data_completeness: null,
      summary: `관찰 종료 확인: ${reason}.`,
      details: [],
      receipt_times: [],
      close_origin: null,
      close_decision_as_of: null,
      close_receipt_times: [],
      report_count: null,
      close_capture_outcome: null,
      close_data_completeness: null,
      close_top2_status: "TOP2_UNKNOWN",
      close_initial_comparison: null,
    });
  }
  observation.lifecycle = "EXPLICITLY_ENDED";
  observation.ended_on = businessDate;
  observation.closure_reason = reason;
  observation.selection_status = observation.checkpoints.at(-1)!.selection_status;
  observation.summary = observation.checkpoints.at(-1)!.summary;
}

function createObservation(decision: CandidateDecision, stockCode: string, stableReferences?: CandidateDecision["observations"]): OpenObservation {
  const row = rowFor(decision, stockCode);
  const rank = decision.top2.indexOf(stockCode) + 1;
  const summary = checkpointSummary(decision, row, null, true);
  return {
    observation_id: observationId(decision, stockCode, stableReferences),
    stock_code: stockCode,
    stock_name: row?.stock_name ?? stockCode,
    started_on: decision.business_date,
    start_origin: decision.origin,
    start_rank: rank,
    start_reason: row?.why_notable.slice(0, 3) ?? [],
    latest_selected_on: decision.business_date,
    latest_selected_rank: rank,
    last_evidence_date: row && hasAvailableEvidence(decision, row) ? decision.business_date : null,
    last_evidence_origin: row && hasAvailableEvidence(decision, row) ? decision.origin : null,
    selected_date_status: "TOP2_RETAINED",
    baseline_comparison_date: null,
    baseline_comparison: null,
    lifecycle: decision.origin === "CAPTURED" ? "TRACKING" : "LIFECYCLE_UNDETERMINED",
    ended_on: null,
    closure_reason: null,
    selection_status: "TOP2_RETAINED",
    evidence_level: decision.origin === "CAPTURED" ? "CAPTURED" : "RECONSTRUCTED",
    summary,
    checkpoints: [],
    initial_evidence_decision: row ? decision : null,
    last_evidence_decision: row && hasAvailableEvidence(decision, row) ? decision : null,
  };
}

function appendCheckpoint(observation: OpenObservation, day: CandidateObservationDay, started = false): void {
  const decision = day.initial;
  const row = rowFor(decision, observation.stock_code);
  const previousRow = rowFor(observation.last_evidence_decision, observation.stock_code);
  const change = !started && decision && observation.last_evidence_decision && row && previousRow
    ? compareCandidateObservation(observation.last_evidence_decision, decision, observation.stock_code, day.business_date)
    : null;
  const initialEvidenceCheck = started && decision && row
    ? compareCandidateObservation(decision, decision, observation.stock_code, day.business_date)
    : null;
  const status = decisionStatus(decision, observation.stock_code);
  const rank = status === "TOP2_RETAINED" ? decision!.top2.indexOf(observation.stock_code) + 1 : row?.fallback_rank ?? null;
  const evidenceLevel = change?.evidence_level ?? (decision?.origin === "CAPTURED" ? "CAPTURED" : decision ? "RECONSTRUCTED" : "UNAVAILABLE");
  const summary = checkpointSummary(decision, row, change, started);
  const reportCount = row?.report_count ?? (decision?.origin === "CAPTURED" && decision.data_completeness?.reports === "COMPLETE" ? 0 : null);
  if (status === "TOP2_RETAINED") {
    observation.latest_selected_on = day.business_date;
    observation.latest_selected_rank = rank ?? 0;
  }
  observation.stock_name = row?.stock_name ?? observation.stock_name;
  observation.selection_status = status;
  observation.evidence_level = evidenceLevel;
  observation.summary = summary;
  observation.checkpoints.push({
    business_date: day.business_date,
    origin: decision?.origin ?? null,
    decision_as_of: decision?.decision_as_of ?? null,
    selection_status: status,
    selection_rank: rank,
    evidence_changes: change?.evidence_changes ?? [],
    data_gaps: change?.data_gaps ?? initialEvidenceCheck?.data_gaps ??
      (decision ? row ? [] : ["CURRENT_POPULATION_ABSENT"] : ["CURRENT_DECISION_UNAVAILABLE"]),
    evidence_level: evidenceLevel,
    capture_outcome: decision?.capture_outcome ?? null,
    data_completeness: decision?.data_completeness ?? null,
    summary,
    details: change?.explanations.filter((item) => item.label === "오늘 달라진 사실") ?? [],
    receipt_times: receiptTimes(decision, row),
    close_origin: day.close?.origin ?? null,
    close_decision_as_of: day.close?.decision_as_of ?? null,
    close_receipt_times: receiptTimes(day.close, rowFor(day.close, observation.stock_code)),
    report_count: reportCount,
    close_capture_outcome: day.close?.capture_outcome ?? null,
    close_data_completeness: day.close?.data_completeness ?? null,
    close_top2_status: closeStatus(day.close, observation.stock_code),
    close_initial_comparison: closeComparison(day.close),
  });
  if (row && decision && hasAvailableEvidence(decision, row)) {
    observation.last_evidence_decision = decision;
    observation.last_evidence_date = day.business_date;
    observation.last_evidence_origin = decision.origin;
  }
  const closeRow = rowFor(day.close, observation.stock_code);
  if (day.close && closeRow && hasAvailableEvidence(day.close, closeRow)) {
    observation.last_evidence_date = day.business_date;
    observation.last_evidence_origin = day.close.origin;
  }
}

export function buildCandidateObservationTimeline(days: CandidateObservationDay[]): CandidateObservation[] {
  const observations: OpenObservation[] = [];
  const active = new Map<string, OpenObservation>();
  for (const day of days) {
    const before = day.closures.filter((closure) => closeBeforeInitial(closure, day.initial));
    for (const closure of before) {
      const observation = active.get(closure.stock_code);
      if (observation) {
        closeObservation(observation, day.business_date, closure.reason, null);
        active.delete(closure.stock_code);
      }
    }
    if (day.initial) {
      for (const stockCode of day.initial.top2) {
        if (!active.has(stockCode)) {
          const observation = createObservation(day.initial, stockCode, day.observation_references);
          observations.push(observation);
          active.set(stockCode, observation);
        }
      }
    }
    for (const observation of active.values()) {
      const started = observation.started_on === day.business_date && observation.checkpoints.length === 0;
      appendCheckpoint(observation, day, started);
    }
    for (const closure of day.closures.filter((item) => !before.includes(item))) {
      const observation = active.get(closure.stock_code);
      if (observation) {
        closeObservation(observation, day.business_date, closure.reason, day.initial);
        active.delete(closure.stock_code);
      }
    }
  }
  return observations.map((observation) => {
    const initial = observation.initial_evidence_decision;
    const latest = observation.last_evidence_decision;
    const change = initial && latest && initial.business_date !== latest.business_date
      ? compareCandidateObservation(initial, latest, observation.stock_code, latest.business_date)
      : null;
    observation.baseline_comparison_date = latest?.business_date ?? null;
    observation.baseline_comparison = change ? {
      evidence_changes: change.evidence_changes,
      data_gaps: change.data_gaps,
      evidence_level: change.evidence_level,
      summary: change.summary,
      details: change.explanations.filter((item) => item.label === "오늘 달라진 사실"),
    } : null;
    observation.selected_date_status = decisionStatus(days.at(-1)?.initial ?? null, observation.stock_code);
    const { initial_evidence_decision: _initialEvidenceDecision, last_evidence_decision: _lastEvidenceDecision, ...result } = observation;
    return result;
  });
}

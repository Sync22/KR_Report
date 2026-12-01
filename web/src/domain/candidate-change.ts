import type { CandidateAdverseNewsEvidence, CandidateDecision, CandidateDecisionRow } from "./candidate-decision.ts";

export type CandidateChangeReason =
  | "RETAINED"
  | "DISPLACED_BY_NEW_CANDIDATE"
  | "EVIDENCE_STRENGTHENED"
  | "EVIDENCE_WEAKENED"
  | "NEW_ADVERSE_EVIDENCE"
  | "DATA_INCOMPLETE"
  | "OBSERVATION_ENDED"
  | "UNDETERMINED";

export type CandidateSelectionStatus = "TOP2_RETAINED" | "TOP2_REMOVED" | "TOP2_UNKNOWN";
export type CandidateEvidenceChange = "TARGET_RAISED" | "TARGET_LOWERED" | "TARGET_CONFLICT" |
  "NEW_ADVERSE_EVIDENCE" | "NO_CONFIRMED_CHANGE" | "EVIDENCE_COMPARISON_UNAVAILABLE";
export type CandidateObservationLifecycle = "TRACKING" | "EXPLICITLY_ENDED" | "LIFECYCLE_UNDETERMINED";
export type CandidateDataGap = "CURRENT_POPULATION_ABSENT" | "SOURCE_DATA_MISSING" | "COLLECTION_STATUS_UNKNOWN" |
  "COLLECTION_NOT_COMPLETED" | "COLLECTION_FAILED" | "DECISION_NOT_COMPARABLE" | "EXCLUSION_UNEXPLAINED" |
  "CURRENT_DECISION_UNAVAILABLE";

export type CandidateChangeExplanation = {
  label: "어제 관찰한 이유" | "오늘 달라진 사실" | "Top2 변화" | "확인되지 않은 자료" | "다음 확인";
  text: string;
  dates: string[];
};

export type CandidateChange = {
  stock_code: string;
  stock_name: string;
  state: "CONTINUED" | "ENDED" | "UNDETERMINED";
  reasons: CandidateChangeReason[];
  previous_date: string;
  current_date: string;
  previous_rank: number;
  current_rank: number | null;
  today_selected: boolean | null;
  selection_status: CandidateSelectionStatus;
  evidence_changes: CandidateEvidenceChange[];
  lifecycle: CandidateObservationLifecycle;
  data_gaps: CandidateDataGap[];
  evidence_level: "CAPTURED" | "RECONSTRUCTED" | "UNAVAILABLE";
  summary: string;
  explanations: CandidateChangeExplanation[];
};

const REASON_ORDER: CandidateChangeReason[] = [
  "RETAINED",
  "DISPLACED_BY_NEW_CANDIDATE",
  "NEW_ADVERSE_EVIDENCE",
  "DATA_INCOMPLETE",
  "OBSERVATION_ENDED",
  "UNDETERMINED",
];

type TargetDelta = {
  broker: string;
  previous: number;
  current: number;
  previous_reference: string;
  current_reference: string;
};

type TargetComparison = { deltas: TargetDelta[]; comparable_brokers: number };

function offsetDate(value: string | null): number | null {
  if (typeof value !== "string" || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function kstDate(value: string): string | null {
  const instant = offsetDate(value);
  if (instant === null) return null;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(instant);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function receiptAvailable(decision: CandidateDecision, receivedAt: string | null): boolean {
  const received = offsetDate(receivedAt);
  if (received === null) return false;
  if (decision.origin === "CAPTURED") {
    const cutoff = offsetDate(decision.decision_as_of);
    return cutoff !== null && received <= cutoff;
  }
  const receiptDate = kstDate(receivedAt!);
  return receiptDate !== null && receiptDate <= decision.business_date;
}

function hasCompleteNews(row: CandidateDecisionRow | undefined): row is CandidateDecisionRow {
  return row !== undefined && (row.news_collection_status ? row.news_collection_status === "COMPLETE" : row.news_complete);
}

function confirmedNewAdverse(previous: CandidateDecision, current: CandidateDecision, previousRow: CandidateDecisionRow,
                             currentRow: CandidateDecisionRow): CandidateAdverseNewsEvidence[] {
  const priorReferences = new Set(previousRow.adverse_news
    .filter((item) => receiptAvailable(previous, item.received_at)).map((item) => item.reference));
  const priorCutoff = offsetDate(previous.origin === "CAPTURED" ? previous.decision_as_of : `${previous.business_date}T23:59:59.999999+09:00`);
  return currentRow.adverse_news.filter((item): item is CandidateAdverseNewsEvidence => {
    if (typeof item.source !== "string" || !item.source.trim() || !item.reference.trim() || priorReferences.has(item.reference) ||
        item.stock_code !== currentRow.stock_code || item.business_date !== current.business_date ||
        item.relevance !== "direct" || item.lineage_type !== "independent" || !receiptAvailable(current, item.received_at)) return false;
    const published = offsetDate(item.published_at);
    const received = offsetDate(item.received_at);
    return published !== null && received !== null && priorCutoff !== null && published > priorCutoff && published <= received;
  });
}

function latestTargets(decision: CandidateDecision, row: CandidateDecisionRow): Map<string, NonNullable<CandidateDecisionRow["broker_targets"][number]>> {
  const latest = new Map<string, NonNullable<CandidateDecisionRow["broker_targets"][number]>>();
  for (const item of row.broker_targets) {
    const broker = item.broker.trim();
    if (!broker || !item.reference.trim() || !Number.isFinite(item.target) || item.target <= 0 ||
        !receiptAvailable(decision, item.received_at)) continue;
    const reportDate = item.business_date ?? kstDate(item.received_at!)!;
    if (reportDate > decision.business_date) continue;
    const old = latest.get(broker);
    const oldDate = old ? old.business_date ?? kstDate(old.received_at!)! : "";
    const receiptDifference = (offsetDate(item.received_at) ?? 0) - (offsetDate(old?.received_at ?? null) ?? 0);
    if (!old || reportDate > oldDate || (reportDate === oldDate &&
        (receiptDifference > 0 || (receiptDifference === 0 && item.reference > old.reference)))) {
      latest.set(broker, item);
    }
  }
  return latest;
}

function targetComparison(previous: CandidateDecision, previousRow: CandidateDecisionRow,
                          current: CandidateDecision, currentRow: CandidateDecisionRow): TargetComparison {
  const earlier = latestTargets(previous, previousRow);
  const later = latestTargets(current, currentRow);
  let comparableBrokers = 0;
  const deltas = [...earlier.entries()].flatMap(([broker, before]) => {
    const after = later.get(broker);
    if (after) comparableBrokers += 1;
    return after && before.target !== after.target ? [{
      broker,
      previous: before.target,
      current: after.target,
      previous_reference: before.reference,
      current_reference: after.reference,
    }] : [];
  });
  return { deltas, comparable_brokers: comparableBrokers };
}

function explicitClosures(current: CandidateDecision | null, stockCode: string, laterClosures: CandidateDecision["closed_observations"]): string | null {
  const later = laterClosures.find((item) => item.stock_code === stockCode);
  if (later?.reason.trim()) return later.reason.trim();
  if (!current) return null;
  if (current.origin !== "CAPTURED") return null;
  const closure = current.closed_observations.find((item) =>
    item.stock_code === stockCode && !!item.reason.trim() && receiptAvailable(current, item.received_at));
  return closure?.reason.trim() || null;
}

function missingEvidence(...rows: (CandidateDecisionRow | null)[]): string[] {
  return [...new Set(rows.flatMap((row) => row?.missing_information ?? []))].sort((a, b) => a.localeCompare(b, "ko"));
}

function selectionCounterfactual(previous: CandidateDecision, current: CandidateDecision,
                                 currentRow: CandidateDecisionRow): { entrant: CandidateDecisionRow; rank: number; reference: string } | null {
  if (previous.phase !== "INITIAL" || current.phase !== "INITIAL" ||
      previous.selection_basis !== "stored_candidate_evidence" || current.selection_basis !== "stored_candidate_evidence" ||
      previous.origin !== "CAPTURED" || current.origin !== "CAPTURED" ||
      !previous.decision_as_of || !current.decision_as_of ||
      offsetDate(previous.decision_as_of) === null || offsetDate(current.decision_as_of) === null ||
      previous.policy_version !== current.policy_version || !previous.selector_revision ||
      previous.selector_revision !== current.selector_revision ||
      previous.excluded_missing_code_count !== 0 || current.excluded_missing_code_count !== 0 ||
      current.top2.includes(currentRow.stock_code) || currentRow.fallback_rank === null || currentRow.fallback_rank <= 2) return null;

  const earlier = new Map(previous.population.map((row) => [row.stock_code, row]));
  const newEntrants = current.top2.flatMap((code) => {
    if (earlier.has(code)) return [];
    const row = current.population.find((candidate) => candidate.stock_code === code);
    if (!row || row.fallback_rank === null || row.fallback_rank > 2) return [];
    const receipt = row.receipts.find((item) => {
      if (item.kind !== "REPORT" && item.kind !== "SUMMARY") return false;
      const received = offsetDate(item.received_at);
      const oldDecision = offsetDate(previous.decision_as_of);
      const newDecision = offsetDate(current.decision_as_of);
      return received !== null && oldDecision !== null && newDecision !== null &&
        received > oldDecision && received <= newDecision;
    });
    return receipt ? [{ row, reference: receipt.reference }] : [];
  });
  if (newEntrants.length === 0) return null;

  const entrantCodes = new Set(newEntrants.map(({ row }) => row.stock_code));
  const counterfactual = current.population.filter((row) => !entrantCodes.has(row.stock_code));
  if (counterfactual.some((row) => row.fallback_rank === null)) return null;
  const nextTwoWithoutEntrants = counterfactual
    .sort((a, b) => a.fallback_rank! - b.fallback_rank! || a.stock_code.localeCompare(b.stock_code))
    .slice(0, 2);
  const rank = nextTwoWithoutEntrants.findIndex((row) => row.stock_code === currentRow.stock_code);
  return rank < 0 ? null : { entrant: newEntrants[0].row, rank: rank + 1, reference: newEntrants[0].reference };
}

function dateLine(label: CandidateChangeExplanation["label"], text: string, ...dates: string[]): CandidateChangeExplanation {
  return { label, text, dates: [...new Set(dates.filter(Boolean))] };
}

function candidateChangeSummary(changes: CandidateEvidenceChange[], gaps: CandidateDataGap[],
                                comparableTargets: boolean, comparableNews: boolean): string {
  if (gaps.includes("CURRENT_DECISION_UNAVAILABLE")) return "오늘 판단 기록이 없어 비교할 수 없습니다.";
  if (gaps.includes("CURRENT_POPULATION_ABSENT")) return "오늘 저장 후보 모집단에서 종목을 찾지 못했습니다.";
  const conflict = changes.includes("TARGET_CONFLICT");
  const targetChange = conflict ? "상향·하향 상충"
    : changes.includes("TARGET_RAISED") ? "상향"
      : changes.includes("TARGET_LOWERED") ? "하향" : null;
  if (changes.includes("NEW_ADVERSE_EVIDENCE")) {
    return targetChange
      ? `동일 증권사 목표가 ${targetChange}과 직접·독립 기사의 새 부정 내용이 확인됐습니다.`
      : "직접·독립 기사에 새 부정 내용이 있습니다.";
  }
  if (targetChange) {
    return conflict ? "동일 증권사 목표가 상향과 하향이 엇갈립니다." : `동일 증권사 목표가가 ${targetChange}됐습니다.`;
  }
  if (changes.includes("NO_CONFIRMED_CHANGE")) {
    return comparableTargets && !comparableNews
      ? "비교한 동일 증권사 목표가는 달라지지 않았습니다."
      : !comparableTargets && comparableNews
        ? "직접·독립 기사에서 새 부정 내용을 찾지 못했습니다."
        : "비교 가능한 목표가와 직접·독립 뉴스에서 확인된 변화가 없습니다.";
  }
  return "비교 가능한 근거 자료가 부족해 변화 여부를 확인할 수 없습니다.";
}

function describe(previous: CandidateDecision, current: CandidateDecision | null,
                  previousRow: CandidateDecisionRow | undefined, currentRow: CandidateDecisionRow | undefined,
                  currentRank: number | null, todaySelected: boolean | null,
                  displacement: ReturnType<typeof selectionCounterfactual>, closure: string | null,
                  deltas: TargetDelta[], newAdverse: CandidateAdverseNewsEvidence[],
                  dataGaps: CandidateDataGap[], summary: string): CandidateChangeExplanation[] {
  const dates = current?.business_date ?? previous.business_date;
  const reconstructed = previous.origin === "RECONSTRUCTED" || current?.origin === "RECONSTRUCTED";
  const originLabel = reconstructed ? "재구성된 저장 자료" : "수신 시각이 보존된 판단";
  const previousReason = previousRow?.why_notable.slice(0, 3).join(" · ") || "저장된 관찰 이유가 없습니다.";
  const beforeLine = `${originLabel} ${previous.business_date} 관찰 이유: ${previousReason}.`;

  const changes = [
    ...deltas.map((item) => `${item.broker} 목표가 ${item.previous}원 → ${item.current}원`),
    ...newAdverse.map((item) => `직접·독립 기사 ${item.source} · 수신 ${item.received_at}`),
  ];
  const changedLine = changes.length
    ? `${dates} 저장 자료 · ${changes.join(" · ")}`
    : summary;

  let selectionLine: string;
  if (todaySelected === null) selectionLine = "오늘 판단 집합이 없어 Top2 유지 여부를 확인할 수 없습니다.";
  else if (todaySelected) selectionLine = `오늘 판단 기록에서 ${currentRank}위입니다.`;
  else if (displacement) selectionLine = `새 수신 후보 ${displacement.entrant.stock_code}를 제외하면 기존 후보가 ${displacement.rank}위에 남습니다.`;
  else selectionLine = "저장된 판단 자료로는 제외 이유를 확인할 수 없습니다.";

  const gaps = missingEvidence(previousRow ?? null, currentRow ?? null);
  if (dataGaps.includes("COLLECTION_FAILED")) gaps.push("실패로 기록된 해당 종목의 뉴스 수집이 있습니다");
  if (dataGaps.includes("COLLECTION_NOT_COMPLETED")) gaps.push("해당 종목의 뉴스 수집에 미완료 기록이 있습니다");
  if (dataGaps.includes("COLLECTION_STATUS_UNKNOWN")) gaps.push("뉴스 수집 상태를 확인할 수 없습니다");
  if (current?.excluded_missing_code_count) gaps.push(`종목코드 제외 ${current.excluded_missing_code_count}행`);
  const gapsLine = gaps.length
    ? `${current?.business_date ?? dates} 확인되지 않은 자료: ${[...new Set(gaps)].join(" · ")}.`
    : currentRow ? `${current?.business_date ?? dates} 저장 후보의 명시된 결측이 없습니다.`
      : `${dates} 후보 근거가 없어 판단을 보류합니다.`;
  const nextLine = closure
    ? `관찰 종료 근거 확인: ${closure}.`
    : currentRow ? "다음 영업일에 후보 포함 여부와 같은 증권사 목표가, 수집 시각을 확인합니다."
      : "다음 저장일의 후보 집합과 가격·뉴스 수신 상태를 확인합니다.";
  return [
    dateLine("어제 관찰한 이유", beforeLine, previous.business_date),
    dateLine("오늘 달라진 사실", changedLine, previous.business_date, current?.business_date ?? ""),
    dateLine("Top2 변화", selectionLine, previous.business_date, current?.business_date ?? ""),
    dateLine("확인되지 않은 자료", gapsLine, current?.business_date ?? previous.business_date),
    dateLine("다음 확인", nextLine, current?.business_date ?? previous.business_date),
  ];
}

function compareCandidates(
  previous: CandidateDecision | null,
  current: CandidateDecision | null,
  expectedCurrentDate: string,
  laterClosures: CandidateDecision["closed_observations"] = [],
  stockCodes: readonly string[] = previous?.top2 ?? [],
): CandidateChange[] {
  if (!previous) return [];
  if (current !== null && current.business_date !== expectedCurrentDate) current = null;
  const earlierRows = new Map(previous.population.map((row) => [row.stock_code, row]));
  const currentRows = new Map(current?.population.map((row) => [row.stock_code, row]) ?? []);
  return [...new Set(stockCodes)].map((stockCode) => {
    const previousRow = earlierRows.get(stockCode);
    const currentRow = currentRows.get(stockCode);
    const closure = explicitClosures(current, stockCode, laterClosures);
    const previousSelectedIndex = previous.top2.indexOf(stockCode);
    const selectedIndex = current?.top2.indexOf(stockCode) ?? -1;
    const todaySelected = current ? selectedIndex >= 0 : null;
    const displacement = current && previousSelectedIndex >= 0 && currentRow && !todaySelected
      ? selectionCounterfactual(previous, current, currentRow) : null;
    const comparableDecision = current !== null && previous.phase === current.phase && previous.policy_version === current.policy_version;
    const comparableSelection = comparableDecision && previous.selection_basis === current?.selection_basis;
    const targetResult = comparableDecision && previousRow && currentRow
      ? targetComparison(previous, previousRow, current!, currentRow)
      : { deltas: [], comparable_brokers: 0 };
    const deltas = targetResult.deltas;
    const newsComparable = comparableDecision && current !== null && hasCompleteNews(previousRow) && hasCompleteNews(currentRow);
    const newAdverse = comparableDecision && current && hasCompleteNews(previousRow) && hasCompleteNews(currentRow)
      ? confirmedNewAdverse(previous, current, previousRow, currentRow) : [];
    const currentIncomplete = !previousRow || (current !== null && !currentRow) ||
      previous.excluded_missing_code_count > 0 || (current?.excluded_missing_code_count ?? 0) > 0 ||
      !previousRow.news_complete || previousRow.missing_information.length > 0 ||
      (currentRow !== undefined && (!currentRow.news_complete || currentRow.missing_information.length > 0)) ||
      previousRow.broker_targets.some((item) => !item.reference || !receiptAvailable(previous, item.received_at)) ||
      (currentRow !== undefined && currentRow.broker_targets.some((item) => !item.reference || !receiptAvailable(current!, item.received_at)));
    const dataGaps = new Set<CandidateDataGap>();
    if (!current) dataGaps.add("CURRENT_DECISION_UNAVAILABLE");
    else if (!currentRow) {
      dataGaps.add("CURRENT_POPULATION_ABSENT");
      dataGaps.add("EXCLUSION_UNEXPLAINED");
    }
    if (previous.excluded_missing_code_count || (current?.excluded_missing_code_count ?? 0) > 0) dataGaps.add("EXCLUSION_UNEXPLAINED");
    if (previousRow?.missing_information.length || currentRow?.missing_information.length) dataGaps.add("SOURCE_DATA_MISSING");
    if (previousRow?.news_collection_status === "NOT_RECORDED" || currentRow?.news_collection_status === "NOT_RECORDED" ||
        (previousRow && !previousRow.news_collection_status && !previousRow.news_complete) ||
        (currentRow && !currentRow.news_collection_status && !currentRow.news_complete)) dataGaps.add("COLLECTION_STATUS_UNKNOWN");
    if (previousRow?.news_collection_status === "INCOMPLETE" || currentRow?.news_collection_status === "INCOMPLETE") dataGaps.add("COLLECTION_NOT_COMPLETED");
    if (previousRow?.news_collection_status === "FAILED" || currentRow?.news_collection_status === "FAILED") dataGaps.add("COLLECTION_FAILED");
    if (current && (!comparableDecision || (!todaySelected && !comparableSelection))) dataGaps.add("DECISION_NOT_COMPARABLE");
    if (currentRow && !todaySelected && !displacement) dataGaps.add("EXCLUSION_UNEXPLAINED");
    if ((previousRow && previousRow.broker_targets.some((item) => !item.reference || !receiptAvailable(previous, item.received_at))) ||
      (currentRow && currentRow.broker_targets.some((item) => !item.reference || !receiptAvailable(current!, item.received_at)))) {
      dataGaps.add("SOURCE_DATA_MISSING");
    }
    const evidenceComparisonAvailable = targetResult.comparable_brokers > 0 || newsComparable;
    const evidenceChanges = new Set<CandidateEvidenceChange>();
    const targetRaised = deltas.some((delta) => delta.current > delta.previous);
    const targetLowered = deltas.some((delta) => delta.current < delta.previous);
    if (targetRaised && targetLowered) evidenceChanges.add("TARGET_CONFLICT");
    else if (targetRaised) evidenceChanges.add("TARGET_RAISED");
    else if (targetLowered) evidenceChanges.add("TARGET_LOWERED");
    if (newAdverse.length) evidenceChanges.add("NEW_ADVERSE_EVIDENCE");
    if (!evidenceChanges.size) evidenceChanges.add(evidenceComparisonAvailable
      ? "NO_CONFIRMED_CHANGE" : "EVIDENCE_COMPARISON_UNAVAILABLE");

    const selectionStatus: CandidateSelectionStatus = !current ? "TOP2_UNKNOWN"
      : todaySelected ? "TOP2_RETAINED" : "TOP2_REMOVED";
    const lifecycle: CandidateObservationLifecycle = closure ? "EXPLICITLY_ENDED"
      : previous.origin === "CAPTURED" && previous.phase === "INITIAL" && previous.decision_as_of
        ? "TRACKING" : "LIFECYCLE_UNDETERMINED";
    const evidenceLevel: CandidateChange["evidence_level"] = !current || !comparableDecision || !previousRow || !currentRow ? "UNAVAILABLE"
      : previous.origin === "CAPTURED" && current?.origin === "CAPTURED" ? "CAPTURED" : "RECONSTRUCTED";

    const reasons = new Set<CandidateChangeReason>();
    let state: CandidateChange["state"];

    if (closure && !todaySelected) {
      state = "ENDED";
      reasons.add("OBSERVATION_ENDED");
    } else if (closure && todaySelected) {
      state = "UNDETERMINED";
      reasons.add("DATA_INCOMPLETE");
      reasons.add("UNDETERMINED");
    } else if (!current || !currentRow) {
      state = "UNDETERMINED";
      reasons.add("DATA_INCOMPLETE");
      reasons.add("UNDETERMINED");
    } else {
      state = "CONTINUED";
      if (todaySelected) reasons.add("RETAINED");
      if (displacement) reasons.add("DISPLACED_BY_NEW_CANDIDATE");
      if (newAdverse.length) reasons.add("NEW_ADVERSE_EVIDENCE");
      if (currentIncomplete || currentRow.missing_information.length) reasons.add("DATA_INCOMPLETE");
      if (!todaySelected && !displacement) reasons.add("UNDETERMINED");
    }

    const currentRank = selectedIndex >= 0 ? selectedIndex + 1
      : current?.selection_basis === "stored_candidate_evidence" ? currentRow?.fallback_rank ?? null : null;
    const orderedReasons = REASON_ORDER.filter((reason) => reasons.has(reason));
    const orderedEvidenceChanges = (["TARGET_CONFLICT", "TARGET_RAISED", "TARGET_LOWERED", "NEW_ADVERSE_EVIDENCE",
      "NO_CONFIRMED_CHANGE", "EVIDENCE_COMPARISON_UNAVAILABLE"] as CandidateEvidenceChange[])
      .filter((change) => evidenceChanges.has(change));
    const gaps = [...dataGaps].sort();
    const summary = candidateChangeSummary(orderedEvidenceChanges, gaps, targetResult.comparable_brokers > 0, newsComparable);
    return {
      stock_code: stockCode,
      stock_name: currentRow?.stock_name ?? previousRow?.stock_name ?? stockCode,
      state,
      reasons: orderedReasons,
      previous_date: previous.business_date,
      current_date: current?.business_date ?? expectedCurrentDate,
      previous_rank: previousSelectedIndex >= 0 ? previousSelectedIndex + 1 : previousRow?.fallback_rank ?? 0,
      current_rank: currentRank,
      today_selected: todaySelected,
      selection_status: selectionStatus,
      evidence_changes: orderedEvidenceChanges,
      lifecycle,
      data_gaps: gaps,
      evidence_level: evidenceLevel,
      summary,
      explanations: describe(previous, current, previousRow, currentRow, currentRank, todaySelected,
        displacement, closure, deltas, newAdverse, gaps, summary),
    };
  });
}

export function comparePreviousCandidates(
  previous: CandidateDecision | null,
  current: CandidateDecision | null,
  expectedCurrentDate: string,
  laterClosures: CandidateDecision["closed_observations"] = [],
): CandidateChange[] {
  return compareCandidates(previous, current, expectedCurrentDate, laterClosures);
}

export function compareCandidateObservation(
  previous: CandidateDecision,
  current: CandidateDecision | null,
  stockCode: string,
  expectedCurrentDate: string,
): CandidateChange | null {
  return compareCandidates(previous, current, expectedCurrentDate, [], [stockCode])[0] ?? null;
}

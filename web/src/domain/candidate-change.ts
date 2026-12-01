import type { CandidateDecision, CandidateDecisionRow } from "./candidate-decision.ts";

export type CandidateChangeReason =
  | "RETAINED"
  | "DISPLACED_BY_NEW_CANDIDATE"
  | "EVIDENCE_STRENGTHENED"
  | "EVIDENCE_WEAKENED"
  | "NEW_ADVERSE_EVIDENCE"
  | "DATA_INCOMPLETE"
  | "OBSERVATION_ENDED"
  | "UNDETERMINED";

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
  explanations: CandidateChangeExplanation[];
};

const REASON_ORDER: CandidateChangeReason[] = [
  "RETAINED",
  "DISPLACED_BY_NEW_CANDIDATE",
  "EVIDENCE_STRENGTHENED",
  "EVIDENCE_WEAKENED",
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

function targetDeltas(previous: CandidateDecision, previousRow: CandidateDecisionRow,
                     current: CandidateDecision, currentRow: CandidateDecisionRow): TargetDelta[] {
  const earlier = latestTargets(previous, previousRow);
  const later = latestTargets(current, currentRow);
  return [...earlier.entries()].flatMap(([broker, before]) => {
    const after = later.get(broker);
    return after && before.target !== after.target ? [{
      broker,
      previous: before.target,
      current: after.target,
      previous_reference: before.reference,
      current_reference: after.reference,
    }] : [];
  });
}

function explicitClosures(current: CandidateDecision | null, stockCode: string, laterClosures: CandidateDecision["closed_observations"]): string | null {
  if (!current) return null;
  const later = laterClosures.find((item) => item.stock_code === stockCode && kstDate(item.received_at) === current.business_date);
  if (later?.reason.trim()) return later.reason.trim();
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

function describe(previous: CandidateDecision, current: CandidateDecision | null,
                  previousRow: CandidateDecisionRow | undefined, currentRow: CandidateDecisionRow | undefined,
                  previousRank: number, currentRank: number | null, todaySelected: boolean | null,
                  reasons: CandidateChangeReason[], closure: string | null,
                  deltas: TargetDelta[], newAdverse: CandidateDecisionRow["adverse_news"]) : CandidateChangeExplanation[] {
  const dates = current?.business_date ?? previous.business_date;
  const reconstructed = previous.origin === "RECONSTRUCTED" || current?.origin === "RECONSTRUCTED";
  const originLabel = reconstructed ? "재구성된 저장 자료" : "수신 시각이 보존된 판단";
  const previousReason = previousRow?.why_notable.slice(0, 3).join(" · ") || "저장된 관찰 이유가 없습니다.";
  const beforeLine = `${originLabel} ${previous.business_date} 관찰 이유: ${previousReason}.`;

  const changes = [
    ...deltas.map((item) => `${item.broker} 목표가 ${item.previous}원 → ${item.current}원`),
    ...newAdverse.map(() => "새 직접 부정 뉴스 근거 저장"),
  ];
  const changedLine = changes.length
    ? `${current?.business_date ?? dates} 저장 근거 변화: ${changes.join(" · ")}.`
    : currentRow ? `${current?.business_date ?? dates} 두 날짜에서 비교할 수 있는 동일 증권사 목표가 변화와 신규 직접 부정 근거를 확인하지 못했습니다.`
      : `${dates} 현재 후보 행을 찾지 못해 근거 변화는 판정할 수 없습니다.`;

  let selectionLine: string;
  if (todaySelected === null) selectionLine = "오늘 판단 집합이 없어 Top2 유지 여부를 확인할 수 없습니다.";
  else if (todaySelected) selectionLine = `오늘 ${current?.business_date ?? dates} Top2에 포함, ${currentRank ?? previousRank}위.`;
  else if (reasons.includes("DISPLACED_BY_NEW_CANDIDATE") && currentRow) {
    const displacement = selectionCounterfactual(previous, current!, currentRow);
    selectionLine = displacement
      ? `오늘 Top2 제외. 새 수신 후보 ${displacement.entrant.stock_code}를 제외하면 기존 후보가 ${displacement.rank}위에 남습니다.`
      : `오늘 Top2에서 제외됐으나 경쟁 후보와의 순위 원인을 확정하지 못했습니다.`;
  } else {
    selectionLine = currentRow && current?.selection_basis === "regular_session_news_cohort"
      ? `오늘 정규장 수집 후보 집단이 달라 Top2에서 제외됐습니다. 근거 약화와는 구분합니다.`
      : `오늘 Top2에 포함되지 않았습니다. 제외 이유는 확인되지 않았습니다.`;
  }

  const gaps = missingEvidence(previousRow ?? null, currentRow ?? null);
  const incomplete = previous.excluded_missing_code_count > 0 || (current?.excluded_missing_code_count ?? 0) > 0 ||
    !previousRow || (current !== null && !currentRow) || !previousRow.news_complete || previousRow.missing_information.length > 0 ||
    (currentRow && (!currentRow.news_complete || currentRow.missing_information.length > 0));
  if (incomplete && currentRow && !currentRow.news_complete) gaps.push("뉴스 수집 미완료");
  if (incomplete && current?.excluded_missing_code_count) gaps.push(`종목코드 제외 ${current.excluded_missing_code_count}행`);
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

export function comparePreviousCandidates(
  previous: CandidateDecision | null,
  current: CandidateDecision | null,
  expectedCurrentDate: string,
  laterClosures: CandidateDecision["closed_observations"] = [],
): CandidateChange[] {
  if (!previous) return [];
  if (current !== null && current.business_date !== expectedCurrentDate) current = null;
  const earlierRows = new Map(previous.population.map((row) => [row.stock_code, row]));
  const currentRows = new Map(current?.population.map((row) => [row.stock_code, row]) ?? []);
  return previous.top2.map((stockCode, index) => {
    const previousRow = earlierRows.get(stockCode);
    const currentRow = currentRows.get(stockCode);
    const closure = explicitClosures(current, stockCode, laterClosures);
    const selectedIndex = current?.top2.indexOf(stockCode) ?? -1;
    const todaySelected = current ? selectedIndex >= 0 : null;
    const displacement = current && currentRow && !todaySelected
      ? selectionCounterfactual(previous, current, currentRow) : null;
    const deltas = current && previousRow && currentRow && previous.phase === current.phase &&
      previous.policy_version === current.policy_version
      ? targetDeltas(previous, previousRow, current, currentRow) : [];
    const previousNewsComplete = previousRow?.news_complete === true;
    const currentNewsComplete = currentRow?.news_complete === true;
    const previousAdverse = new Set(previousNewsComplete
      ? previousRow.adverse_news.filter((item) => receiptAvailable(previous, item.received_at)).map((item) => item.reference)
      : []);
    const newAdverse = previousNewsComplete && currentNewsComplete
      ? (currentRow?.adverse_news ?? []).filter((item) =>
        item.reference && !previousAdverse.has(item.reference) && receiptAvailable(current!, item.received_at))
      : [];
    const currentIncomplete = !previousRow || (current !== null && !currentRow) ||
      previous.excluded_missing_code_count > 0 || (current?.excluded_missing_code_count ?? 0) > 0 ||
      !previousRow.news_complete || previousRow.missing_information.length > 0 ||
      (currentRow !== undefined && (!currentRow.news_complete || currentRow.missing_information.length > 0)) ||
      previousRow.broker_targets.some((item) => !item.reference || !receiptAvailable(previous, item.received_at)) ||
      (currentRow !== undefined && currentRow.broker_targets.some((item) => !item.reference || !receiptAvailable(current!, item.received_at)));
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
      if (deltas.some((delta) => delta.current > delta.previous)) reasons.add("EVIDENCE_STRENGTHENED");
      if (deltas.some((delta) => delta.current < delta.previous)) reasons.add("EVIDENCE_WEAKENED");
      if (newAdverse.length) reasons.add("NEW_ADVERSE_EVIDENCE");
      if (currentIncomplete || currentRow.missing_information.length) reasons.add("DATA_INCOMPLETE");
      if (!todaySelected && !displacement) reasons.add("UNDETERMINED");
    }

    const currentRank = selectedIndex >= 0 ? selectedIndex + 1
      : current?.selection_basis === "stored_candidate_evidence" ? currentRow?.fallback_rank ?? null : null;
    const orderedReasons = REASON_ORDER.filter((reason) => reasons.has(reason));
    return {
      stock_code: stockCode,
      stock_name: currentRow?.stock_name ?? previousRow?.stock_name ?? stockCode,
      state,
      reasons: orderedReasons,
      previous_date: previous.business_date,
      current_date: current?.business_date ?? expectedCurrentDate,
      previous_rank: index + 1,
      current_rank: currentRank,
      today_selected: todaySelected,
      explanations: describe(previous, current, previousRow, currentRow, index + 1, currentRank, todaySelected,
        orderedReasons, closure, deltas, newAdverse),
    };
  });
}

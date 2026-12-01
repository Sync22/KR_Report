import "server-only";

import Link from "next/link";
import type { CandidateTrackingPreview } from "@/server/previous-candidate-tracking";

type Tracking = CandidateTrackingPreview;

const selectionLabels: Record<Tracking["changes"][number]["selection_status"], string> = {
  TOP2_RETAINED: "오늘 Top2 유지",
  TOP2_REMOVED: "오늘 Top2 제외",
  TOP2_UNKNOWN: "오늘 Top2 미확인",
};

const changeLabels: Record<Tracking["changes"][number]["evidence_changes"][number], string> = {
  TARGET_RAISED: "목표가 상향",
  TARGET_LOWERED: "목표가 하향",
  TARGET_CONFLICT: "목표가 상충",
  NEW_ADVERSE_EVIDENCE: "새 직접 부정 근거",
  NO_CONFIRMED_CHANGE: "확인된 근거 변화 없음",
  EVIDENCE_COMPARISON_UNAVAILABLE: "근거 비교 불가",
};

const gapLabels: Record<Tracking["changes"][number]["data_gaps"][number], string> = {
  CURRENT_POPULATION_ABSENT: "오늘 신규 후보 집합에서 종목 미확인",
  SOURCE_DATA_MISSING: "원천 자료 누락",
  COLLECTION_STATUS_UNKNOWN: "수집 상태 미확인",
  COLLECTION_NOT_COMPLETED: "수집 미완료",
  COLLECTION_FAILED: "수집 실패",
  DECISION_NOT_COMPARABLE: "판정 기준 상이",
  EXCLUSION_UNEXPLAINED: "선정 제외 원인 미확인",
  CURRENT_DECISION_UNAVAILABLE: "오늘 판단 기록 없음",
};

const lifecycleLabels: Record<Tracking["changes"][number]["lifecycle"], string> = {
  TRACKING: "추적 중 · 종료 미확인",
  EXPLICITLY_ENDED: "명시적 관찰 종료",
  LIFECYCLE_UNDETERMINED: "종료 여부 미확정",
};

const episodeSelectionLabels: Record<Tracking["observations"][number]["selected_date_status"], string> = {
  TOP2_RETAINED: "포함",
  TOP2_REMOVED: "제외",
  TOP2_UNKNOWN: "미확인",
};

const checkpointSelectionLabels: Record<Tracking["changes"][number]["selection_status"], string> = {
  TOP2_RETAINED: "포함",
  TOP2_REMOVED: "제외",
  TOP2_UNKNOWN: "미확인",
};

const receiptKindLabels: Record<Observation["checkpoints"][number]["receipt_times"][number]["kind"], string> = {
  REPORT: "보고서",
  SUMMARY: "요약",
  NEWS: "뉴스",
  PRICE: "가격",
  FLOW: "수급",
  COHORT: "선정 자료",
};

function originLabel(origin: Tracking["current_origin"]): string {
  return origin === "CAPTURED" ? "기록 당시 자료" : origin === "RECONSTRUCTED" ? "저장 자료로 재구성" : "결정 자료 없음";
}

function evidenceLevelLabel(level: Tracking["changes"][number]["evidence_level"]): string {
  return level === "CAPTURED" ? "수신 시각 검증" : level === "RECONSTRUCTED" ? "저장 자료 재구성" : "비교 불가";
}

function keyUncertainty(item: Tracking["changes"][number]): string | null {
  const gaps = new Set(item.data_gaps);
  if (item.selection_status === "TOP2_REMOVED" &&
      (gaps.has("EXCLUSION_UNEXPLAINED") || gaps.has("CURRENT_POPULATION_ABSENT"))) return "선정 제외 원인 미확인";
  if (gaps.has("CURRENT_DECISION_UNAVAILABLE")) return "오늘 판단 기록 없음";
  if (gaps.has("COLLECTION_FAILED")) return "수집 실패";
  if (gaps.has("COLLECTION_NOT_COMPLETED")) return "수집 미완료";
  if (gaps.has("COLLECTION_STATUS_UNKNOWN")) return "수집 상태 미확인";
  if (gaps.has("SOURCE_DATA_MISSING")) return "일부 원천 자료 미확인";
  if (gaps.has("CURRENT_POPULATION_ABSENT")) return "오늘 신규 후보 집합에서 미확인";
  if (gaps.has("EXCLUSION_UNEXPLAINED")) return "선정 제외 원인 미확인";
  if (gaps.has("DECISION_NOT_COMPARABLE")) return "판정 기준 상이";
  return null;
}

function unavailableLabel(reason: string | null): string {
  if (reason === "MISSING_PRIOR_DECISION") return "전일 판단 기록 없음 · 기준 자료 부재를 약화로 처리하지 않음";
  if (reason === "MISSING_CURRENT_DECISION") return "오늘 판단 자료 없음 · 현재 Top2와의 비교를 보류합니다.";
  if (reason === "CALENDAR_UNSUPPORTED") return "거래일 달력 미지원 · 상태 판정을 보류합니다.";
  return "비교 자료를 확인할 수 없습니다. 근거 없는 원인은 표시하지 않습니다.";
}

function stockHref(date: string, code: string): string | null {
  return /^\d{6}$/.test(code) ? `/daily/${date}/stocks/${code}` : null;
}

function StockLink({ date, code, name }: Readonly<{ date: string; code: string; name: string }>) {
  const href = stockHref(date, code);
  return href ? <Link href={href} prefetch={false}>{name} ({code})</Link> : <span>{name}</span>;
}

type Observation = Tracking["observations"][number];
type CompletenessStatus = NonNullable<Observation["checkpoints"][number]["data_completeness"]>["reports"];

function observationHref(date: string, observationId: string, stockCode: string | null): string {
  const query = new URLSearchParams({ observation: observationId });
  if (stockCode) query.set("stock", stockCode);
  return "/daily/" + date + "/candidates?" + query;
}

function shortDate(date: string): string {
  return date.slice(5).replace("-", ".");
}

function observationSummary(item: Observation, selectedDate: string): string {
  const latest = item.checkpoints.at(-1);
  const baselineChanges = item.baseline_comparison?.evidence_changes ?? [];
  const comparison = baselineChanges.map((change) => changeLabels[change]).join(" · ") || "비교 자료 부족";
  const latestChanges = latest?.evidence_changes.filter((change) =>
    change !== "NO_CONFIRMED_CHANGE" && change !== "EVIDENCE_COMPARISON_UNAVAILABLE" && !baselineChanges.includes(change)) ?? [];
  const recent = latestChanges.length ? " · 최근 " + latestChanges.map((change) => changeLabels[change]).join(" · ") : "";
  const lastEvidence = item.last_evidence_date
    ? (item.last_evidence_origin === "RECONSTRUCTED" ? "마지막 저장 근거일 " : "마지막 근거일 ") + shortDate(item.last_evidence_date)
    : "근거일 미확인";
  const comparisonDate = item.baseline_comparison_date ? " (비교 " + shortDate(item.baseline_comparison_date) + ")" : "";
  const endDate = item.ended_on ? " · 종료 확인 " + shortDate(item.ended_on) : "";
  return shortDate(item.started_on) + " 시작 · 최초 선정 " + originLabel(item.start_origin) +
    " · 사유 " + (item.start_reason[0] ?? "자료 없음") +
    " · 최근 Top2 포함 " + shortDate(item.latest_selected_on) +
    " · 선택일 " + shortDate(selectedDate) + " Top2 " + episodeSelectionLabels[item.selected_date_status] +
    " · " + lastEvidence + " · 선정 당시 대비 " + comparison + comparisonDate + recent +
    " · " + lifecycleLabels[item.lifecycle] + endDate + ".";
}

function receivedAt(value: string): string {
  return new Intl.DateTimeFormat("ko-KR", {
    dateStyle: "short", timeStyle: "short", timeZone: "Asia/Seoul",
  }).format(new Date(value));
}

function completenessLabel(status: CompletenessStatus): string {
  return status === "COMPLETE" ? "완료" : status === "PARTIAL" ? "부분 완료" : "미기록";
}

function completenessSummary(data: Observation["checkpoints"][number]["data_completeness"]): string {
  if (!data) return "";
  return "보고서 " + completenessLabel(data.reports) + " · 뉴스 " + completenessLabel(data.news) +
    " · Toss 가격 " + completenessLabel(data.toss_price) + " · Toss 수급 " + completenessLabel(data.toss_flow) +
    " · 마감 " + completenessLabel(data.close_snapshot);
}

function closeCaptureLabel(origin: Observation["checkpoints"][number]["close_origin"], outcome: Observation["checkpoints"][number]["close_capture_outcome"]): string {
  const source = origin === "RECONSTRUCTED" ? "CLOSE 저장 자료 재구성" : origin === "CAPTURED" ? "CLOSE 당시 기록" : "CLOSE 결과 기록";
  return outcome === "COMPLETE" ? source + " · 완료" : outcome === "PARTIAL" ? source + " · 부분 완료" : source;
}

function ObservationTimeline({ item }: Readonly<{ item: Observation }>) {
  return (
    <div className="previous-candidate-timeline">
      <ol className="previous-candidate-days">
        {[...item.checkpoints].reverse().map((checkpoint) => {
          const close = checkpoint.close_capture_outcome != null ||
            checkpoint.close_data_completeness != null || checkpoint.close_origin != null ||
            (checkpoint.close_top2_status !== undefined && checkpoint.close_top2_status !== "TOP2_UNKNOWN");
          const comparison = checkpoint.close_initial_comparison;
          return <li key={checkpoint.business_date}>
            <header>
              <time dateTime={checkpoint.business_date}>{checkpoint.business_date}</time>
              <span>{checkpoint.origin ? "INITIAL · " + originLabel(checkpoint.origin) : "INITIAL 판단 자료 없음"}</span>
              <span>INITIAL Top2 {checkpointSelectionLabels[checkpoint.selection_status]}</span>
              <span><StockLink date={checkpoint.business_date} code={item.stock_code} name="해당일 근거 보기" /></span>
            </header>
            {checkpoint.decision_as_of ? <p>판단 기준 <time dateTime={checkpoint.decision_as_of}>{receivedAt(checkpoint.decision_as_of)}</time></p> : null}
            <p>{checkpoint.summary}</p>
            {checkpoint.capture_outcome || checkpoint.data_completeness ? <p className="previous-candidate-close">
              INITIAL {checkpoint.capture_outcome === "COMPLETE" ? "완료" : checkpoint.capture_outcome === "PARTIAL" ? "부분 완료" : "결과 기록"}
              {checkpoint.data_completeness ? " · " + completenessSummary(checkpoint.data_completeness) : ""}
            </p> : null}
            {checkpoint.evidence_changes.length ? <p className="previous-candidate-change-labels">
              {checkpoint.evidence_changes.map((change) => <span key={change}>{changeLabels[change]}</span>)}
            </p> : null}
            {checkpoint.data_gaps.length ? <p className="previous-candidate-gap-labels">
              {checkpoint.data_gaps.map((gap) => <span key={gap}>{gapLabels[gap]}</span>)}
            </p> : null}
            {checkpoint.details.length ? <ul className="previous-candidate-facts">
              {checkpoint.details.map((fact, index) => <li key={fact.label + index}><span>{fact.text}</span></li>)}
            </ul> : null}
            {checkpoint.receipt_times.length ? <ul className="previous-candidate-receipt-times">
              {checkpoint.receipt_times.map((receipt) => <li key={receipt.kind + receipt.received_at}>
                <span>{receiptKindLabels[receipt.kind]} 수신</span>
                <time dateTime={receipt.received_at}>{receivedAt(receipt.received_at)}</time>
              </li>)}
            </ul> : null}
            {close ? <p className="previous-candidate-close">
              {closeCaptureLabel(checkpoint.close_origin, checkpoint.close_capture_outcome)} · 종가 Top2 {checkpointSelectionLabels[checkpoint.close_top2_status]}
              {checkpoint.close_decision_as_of ? " · CLOSE 판단 기준 " + receivedAt(checkpoint.close_decision_as_of) : ""}
              {checkpoint.close_data_completeness ? " · " + completenessSummary(checkpoint.close_data_completeness) : ""}
            </p> : null}
            {checkpoint.close_receipt_times.length ? <ul className="previous-candidate-receipt-times">
              {checkpoint.close_receipt_times.map((receipt) => <li key={"CLOSE" + receipt.kind + receipt.received_at}>
                <span>CLOSE {receiptKindLabels[receipt.kind]} 수신</span>
                <time dateTime={receipt.received_at}>{receivedAt(receipt.received_at)}</time>
              </li>)}
            </ul> : null}
            {comparison ? <p className="previous-candidate-close">
              {comparison.status === "INITIAL_MISSING" ? "INITIAL 기록 없이 CLOSE만 캡처됨" : "INITIAL과 CLOSE 비교"}
              {comparison.added.length ? " · 종가 추가 " + comparison.added.join(", ") : ""}
              {comparison.removed.length ? " · 종가 제외 " + comparison.removed.join(", ") : ""}
              {comparison.order_changed ? " · 종가 순서 변경" : ""}
              {!comparison.added.length && !comparison.removed.length && !comparison.order_changed && comparison.status === "COMPARED" ? " · Top2 구성과 순서 동일" : ""}
            </p> : null}
          </li>;
        })}
      </ol>
      {item.ended_on ? <p className="previous-candidate-gap-labels">관찰 종료 확인 {item.ended_on} · {item.closure_reason}</p> : null}
    </div>
  );
}

function LifecycleObservations({
  tracking,
  detail,
  selectedObservationId,
  stockCode,
}: Readonly<{
  tracking: Tracking;
  detail: boolean;
  selectedObservationId: string | null;
  stockCode: string | null;
}>) {
  const observations = tracking.observations.filter((item) => item.started_on < tracking.date)
    .sort((left, right) => right.latest_selected_on.localeCompare(left.latest_selected_on) ||
      left.latest_selected_rank - right.latest_selected_rank || left.stock_code.localeCompare(right.stock_code));
  if (!observations.length) return <p className="previous-candidate-empty">연결할 이전 관찰 후보가 없습니다.</p>;
  const visible = detail ? observations : observations.slice(0, 2);
  const selected = visible.find((item) => item.observation_id === selectedObservationId) ?? visible[0]!;
  return detail ? (
    <>
      <details className="previous-candidate-observation-list">
        <summary>이전 관찰 기록 {observations.length}건</summary>
        <ul>
          {observations.map((item) => <li key={item.observation_id}>
            <Link href={observationHref(tracking.date, item.observation_id, stockCode)} prefetch={false}
              aria-current={item.observation_id === selected?.observation_id ? "page" : undefined}>
              {item.stock_name} ({item.stock_code}) · 시작 {shortDate(item.started_on)} · 최근 Top2 {shortDate(item.latest_selected_on)}
            </Link>
            <span>선택일 Top2 {episodeSelectionLabels[item.selected_date_status]} · {lifecycleLabels[item.lifecycle]}</span>
          </li>)}
        </ul>
      </details>
      <article className="previous-candidate-observation" aria-label={selected.stock_name + " 이전 관찰 이력"}>
        <header>
          <StockLink date={selected.started_on} code={selected.stock_code} name={selected.stock_name} />
        </header>
        <p className="previous-candidate-summary">{observationSummary(selected, tracking.date)}</p>
        <ObservationTimeline item={selected} />
      </article>
    </>
  ) : <ul className="previous-candidate-list">
    {visible.map((item) => <li className="previous-candidate-item" key={item.observation_id}>
      <div className="previous-candidate-stock">
        <StockLink date={item.started_on} code={item.stock_code} name={item.stock_name} />
      </div>
      <p className={"previous-candidate-summary previous-candidate-evidence-" + (item.baseline_comparison?.evidence_level.toLowerCase() ?? "unavailable")}>
        {observationSummary(item, tracking.date)}
        <span className="previous-candidate-evidence-level">
          {"선정 당시 비교 · " + (item.baseline_comparison?.evidence_level
            ? evidenceLevelLabel(item.baseline_comparison.evidence_level) : "비교 자료 없음")}
        </span>
      </p>
      <p className="previous-candidate-watch-link">
        <Link href={observationHref(tracking.date, item.observation_id, stockCode)} prefetch={false}>Watch에서 전체 이력 보기 →</Link>
      </p>
    </li>)}
  </ul>;
}

export default function PreviousCandidatePanel({
  tracking,
  headingId = "previous-candidate-heading",
  detail = true,
  selectedObservationId = null,
  stockCode = null,
}: Readonly<{ tracking: Tracking | null; headingId?: string; detail?: boolean; selectedObservationId?: string | null; stockCode?: string | null }>) {
  if (!tracking) return null;
  return (
    <section className="previous-candidate-panel" data-detail={detail ? "full" : "compact"} aria-labelledby={headingId}>
      <header className="previous-candidate-header">
        <h2 id={headingId}>이전 관찰 후보의 변화</h2>
        <span>{tracking.previous_date ? `${tracking.previous_date} → ${tracking.date}` : tracking.date}</span>
      </header>
      <p className="data-note">이전 자료 · {originLabel(tracking.previous_origin)} · 오늘 자료 · {originLabel(tracking.current_origin)}</p>
      {tracking.unavailable_reason ? (
        <p className="previous-candidate-empty" role="status">{unavailableLabel(tracking.unavailable_reason)}</p>
      ) : null}
      {tracking.observations?.length ? (
        <LifecycleObservations tracking={tracking} detail={detail} selectedObservationId={selectedObservationId} stockCode={stockCode} />
      ) : !tracking.previous_date ? (
        null
      ) : tracking.changes.length ? (
        <ul className="previous-candidate-list">
          {tracking.changes.slice(0, 2).map((item) => {
            const uncertainty = keyUncertainty(item);
            const detailGaps = item.data_gaps.map((gap) => gapLabels[gap]).filter((label) => label !== uncertainty);
            const facts = item.explanations.filter((fact) => fact.text !== item.summary &&
              !(fact.label === "Top2 변화" && uncertainty === gapLabels.EXCLUSION_UNEXPLAINED));
            const dates = [...new Set(item.explanations.flatMap((fact) => fact.dates))];
            return <li className="previous-candidate-item" key={item.stock_code}>
              <div className="previous-candidate-stock">
                <StockLink date={item.previous_date ?? tracking.previous_date} code={item.stock_code} name={item.stock_name} />
                <span className={"previous-candidate-selection status-" + item.selection_status.toLowerCase()}>
                  {selectionLabels[item.selection_status]}
                </span>
              </div>
              <p className={`previous-candidate-summary previous-candidate-evidence-${item.evidence_level.toLowerCase()}`}>
                <span>{item.summary}</span><span className="previous-candidate-evidence-level">
                  {"근거 확인 · " + evidenceLevelLabel(item.evidence_level) + (uncertainty ? " · " + uncertainty : "")}
                </span>
              </p>
              <details className="previous-candidate-details" open={detail || undefined}>
                <summary>{detail ? "세부 변경과 확인 자료" : "세부 근거 확인"}</summary>
                <p className="previous-candidate-gap-labels">{lifecycleLabels[item.lifecycle]}</p>
                {item.evidence_changes.length ? <p className="previous-candidate-change-labels">
                  {item.evidence_changes.map((change, index) => <span key={change + index}>{changeLabels[change]}</span>)}
                </p> : null}
                {detailGaps.length ? <p className="previous-candidate-gap-labels">
                  {detailGaps.map((label, index) => <span key={label + index}>{label}</span>)}
                </p> : null}
                {facts.length ? <ul className="previous-candidate-facts">
                  {facts.map((fact, index) => <li key={fact.label + index}>
                    <span className="previous-candidate-fact-label">{fact.label}</span><span>{fact.text}</span>
                  </li>)}
                </ul> : <p className="previous-candidate-empty">저장된 비교 근거가 없습니다.</p>}
                {dates.length ? <p className="previous-candidate-change-labels">{dates.map((date) => {
                  const href = stockHref(date, item.stock_code);
                  return <time dateTime={date} key={date}>{href
                    ? <Link href={href} prefetch={false}>{"근거 " + date}</Link>
                    : "기준 " + date}</time>;
                })}</p> : null}
              </details>
            </li>
          })}
        </ul>
      ) : <p className="previous-candidate-empty">연결할 이전 관찰 후보가 없습니다.</p>}
    </section>
  );
}

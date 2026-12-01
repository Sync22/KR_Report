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
  TRACKING: "추적 중",
  EXPLICITLY_ENDED: "명시적 관찰 종료",
  LIFECYCLE_UNDETERMINED: "관찰 생애주기 미확정",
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

export default function PreviousCandidatePanel({
  tracking,
  headingId = "previous-candidate-heading",
  detail = true,
}: Readonly<{ tracking: Tracking | null; headingId?: string; detail?: boolean }>) {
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
      {!tracking.previous_date ? (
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

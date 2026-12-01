import "server-only";

import Link from "next/link";
import type { CandidateTrackingPreview } from "@/server/previous-candidate-tracking";

type Tracking = CandidateTrackingPreview;

const stateLabels: Record<Tracking["changes"][number]["state"], string> = {
  CONTINUED: "관찰 유지",
  ENDED: "관찰 종료",
  UNDETERMINED: "원인 확인 불가",
};

const reasonLabels: Record<string, string> = {
  RETAINED: "기존 관찰 후보 확인",
  DISPLACED_BY_NEW_CANDIDATE: "선정 후보 교체",
  EVIDENCE_STRENGTHENED: "기존 근거 강화",
  EVIDENCE_WEAKENED: "기존 근거 약화",
  NEW_ADVERSE_EVIDENCE: "새로운 부정적 근거",
  DATA_INCOMPLETE: "자료 부족",
  OBSERVATION_ENDED: "관찰 종료",
  SELECTION_BASIS_CHANGED: "선정 기준 변경",
  UNDETERMINED: "원인 확인 불가",
};

function originLabel(origin: Tracking["current_origin"]): string {
  return origin === "CAPTURED" ? "기록 당시 자료" : origin === "RECONSTRUCTED" ? "저장 자료로 재구성" : "결정 자료 없음";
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
}: Readonly<{ tracking: Tracking | null; headingId?: string }>) {
  if (!tracking) return null;
  return (
    <section className="previous-candidate-panel" aria-labelledby={headingId}>
      <header className="previous-candidate-header">
        <h2 id={headingId}>이전 관찰 후보의 변화</h2>
        <span>{tracking.previous_date ? `${tracking.previous_date} → ${tracking.date}` : tracking.date}</span>
      </header>
      <p className="data-note">이전 자료 · {originLabel(tracking.previous_origin)} · 오늘 자료 · {originLabel(tracking.current_origin)}</p>
      <div className="previous-candidate-current" aria-label="오늘 판단 기록의 우선 확인 후보">
        <strong>오늘 판단 기록의 Top2</strong>
        {tracking.current_origin === null ? <span>오늘 선정 자료 없음</span> : tracking.today_top2.length ? tracking.today_top2.map((item) => (
          <StockLink key={item.stock_code} date={tracking.date} code={item.stock_code} name={item.stock_name} />
        )) : <span>오늘 Top2 없음</span>}
      </div>
      {tracking.unavailable_reason ? (
        <p className="previous-candidate-empty" role="status">{unavailableLabel(tracking.unavailable_reason)}</p>
      ) : null}
      {!tracking.previous_date ? (
        null
      ) : tracking.changes.length ? (
        <ul className="previous-candidate-list">
          {tracking.changes.slice(0, 2).map((item) => (
            <li className="previous-candidate-item" key={item.stock_code}>
              <div className="previous-candidate-stock">
                    <StockLink date={item.previous_date ?? tracking.previous_date} code={item.stock_code} name={item.stock_name} />
                <span>{stateLabels[item.state]}</span>
              </div>
              <p className="previous-candidate-rank">
                {item.previous_rank === null ? "전일 순위 미확인" : `전일 ${item.previous_rank}위`}
                {item.today_selected === null ? " · 오늘 선정 여부 미확인"
                  : item.today_selected ? ` · 오늘 Top2 ${item.current_rank}위`
                    : " · 오늘 Top2 밖"}
                {item.today_selected === false ? <span> · 선정 순위와 실제 근거 변화는 별도 상태입니다</span> : null}
              </p>
              {item.reasons.length ? <ul className="previous-candidate-reasons">
                {item.reasons.map((reason, index) => <li key={`${reason}-${index}`}>{reasonLabels[reason] ?? "판정 근거 코드 확인 필요"}</li>)}
              </ul> : null}
              {item.explanations.length ? <ul className="previous-candidate-facts">
                {item.explanations.map((fact, index) => <li key={`${fact.label}-${index}`}>
                  <span className="previous-candidate-fact-label">{fact.label}</span><span>{fact.text}</span>
                  {(fact.dates.length ? fact.dates : [item.current_date]).map((date) => <time dateTime={date} key={date}>
                    {stockHref(date, item.stock_code)
                      ? <Link href={stockHref(date, item.stock_code)!} prefetch={false}>{fact.dates.length ? `근거 ${date}` : `다음 확인 ${date}`}</Link>
                      : `기준 ${date}`}
                  </time>)}
                </li>)}
              </ul> : <p className="previous-candidate-empty">저장된 비교 근거가 없어 원인을 확정하지 않았습니다.</p>}
            </li>
          ))}
        </ul>
      ) : <p className="previous-candidate-empty">연결할 이전 관찰 후보가 없습니다.</p>}
    </section>
  );
}

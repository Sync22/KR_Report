"use client";

import type { OvernightIssues } from "@/server/overnight-issues";
import { useDailyTabs } from "@/components/client/daily-tabs";

function kst(value: string, seconds = false): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    ...(seconds ? { second: "2-digit" } : {}), hourCycle: "h23",
  }).formatToParts(new Date(value));
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value;
  return `${get("month")}/${get("day")} ${get("hour")}:${get("minute")}${seconds ? `:${get("second")}` : ""}`;
}

export default function UsOvernightIssues({ roundup }: { roundup: OvernightIssues }) {
  const { activeTab } = useDailyTabs();
  if (activeTab !== "watch") return null;

  return (
    <section className="daily-briefing us-overnight" aria-labelledby="us-overnight-heading">
      <header className="us-overnight-header">
        <h2 id="us-overnight-heading">미국 야간 이슈</h2>
        {roundup.window ? <>
          <p><time dateTime={roundup.window.closeAt}>{kst(roundup.window.closeAt)}</time> 국내장 마감 이후 · <time dateTime={roundup.window.openAt}>{kst(roundup.window.openAt)}</time> 개장 참고 (KST)</p>
          <p>확인 기준 <time dateTime={roundup.window.asOf}>{kst(roundup.window.asOf)} KST</time>
            {roundup.briefingAt ? <> · 브리핑 확인 <time dateTime={roundup.briefingAt}>{kst(roundup.briefingAt)} KST</time></> : null}
          </p>
        </> : <p>선택일의 국내장 마감과 다음 개장 일정을 확인할 수 없습니다.</p>}
      </header>

      {roundup.items.length === 0 ? <p className="us-overnight-empty">이 구간에 확인된 미국 발표나 공시가 없습니다.</p> :
        <ol className="us-overnight-list">
          {roundup.items.map(item => {
            if (item.kind === "article") return <li key={item.sourceUrl} className="us-overnight-item">
              <div>
                <div className="us-overnight-heading"><span>기업 보도</span><h3>{item.title}</h3></div>
                <p className="us-overnight-meta"><time dateTime={item.publishedAt}>{kst(item.publishedAt)} KST</time> 보도 · <a href={item.sourceUrl}>공개 출처</a></p>
                <p className="us-overnight-fact">{item.summary}</p>
              </div>
              <p className="us-overnight-check"><strong>국내 개장 때 볼 점</strong>{item.check}</p>
            </li>;
            const jobs = item.kind === "jobs";
            const jobsSign = jobs ? item.payrollChange < 0 ? "−" : item.payrollChange > 0 ? "+" : "" : "";
            return <li key={item.sourceUrl} className="us-overnight-item">
              <div>
                <div className="us-overnight-heading">
                  <span>{jobs ? "경제지표" : "기업 공시"}</span>
                  <h3>{jobs ? `미국 ${Number(item.referenceMonth.slice(5))}월 고용` : `${item.company} 분기보고서 제출 지연 신고`}</h3>
                </div>
                <p className="us-overnight-meta">
                  <time dateTime={item.publishedAt}>{kst(item.publishedAt, !jobs)} KST</time>
                  {jobs ? " 발표" : " 접수 · 미 정규장 마감 뒤"}
                  {" · "}<a href={item.sourceUrl}>{jobs ? "BLS 원문" : "SEC 접수기록"}</a>
                  {!jobs ? <>{" · "}<a href={item.documentUrl}>신고서</a></> : null}
                </p>
                <p className="us-overnight-fact">
                  {jobs ? `비농업 고용은 전월 대비 ${jobsSign}${Math.abs(item.payrollChange).toLocaleString("ko-KR")}명, 실업률은 ${item.unemploymentRate.toFixed(1)}%였다.`
                    : "지연 신고에서 재무보고 내부통제의 중대한 취약점을 공개했다."}
                </p>
              </div>
              <p className="us-overnight-check">
                <strong>국내 개장 때 볼 점</strong>
                {jobs ? "반도체 시초가와 코스피 외국인 현물 수급을 함께 확인. 두 흐름이 엇갈리면 고용 발표 영향 판단은 보류."
                  : `${item.watchStocks ?? "국내 반도체 대형주"}가 장 초반 함께 움직이는지 확인. 계약·주문 변화는 공식 공시로 확인하고, 동반 등락만 있으면 공시 영향 판단은 보류.`}
              </p>
            </li>;
          })}
        </ol>}
    </section>
  );
}

import Link from "next/link";
import { headers } from "next/headers";

import { buildNextKoreaOpenWatch, localDateTime, readLocalSemiconductorWatch, type MarketAtGlance } from "@/server/market-at-a-glance";

import type { SessionBriefing } from "@/server/session-briefing";
import type { DailyTossContext } from "@/domain/daily";
import { missingCloseMarketLabel } from "@/domain/intraday-market-summary";
import { currentTop2PriceSession } from "@/server/toss-top2-intraday-prices";
import IntradayMarketGlance from "@/components/client/intraday-market-glance";
import PreliminaryCloseRefresh from "@/components/client/preliminary-close-refresh";
import MainSectorBrief from "./main-sector-brief";
import { closeMetric, closeWrap } from "@/domain/preliminary-market-close";
import { readPreliminaryClose } from "@/server/preliminary-market-close";

function signed(value: number, digits: number): string {
  return `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value).toFixed(digits)}`;
}

function percent(value: number | null): string {
  return value === null ? "자료 없음" : `${signed(value, 2)}%`;
}

function flowAmount(value: number | null): string {
  if (value === null) return "자료 없음";
  if (Math.abs(value) >= 10_000_000_000) return `${signed(value / 1e12, 2)}조`;
  if (Math.abs(value) >= 1_000_000) return `${signed(value / 1e8, 2)}억`;
  return `${signed(value, 0)}원`;
}

function changeClass(value: number | null): string {
  if (value === null) return "market-glance-missing";
  return value > 0 ? "market-change-positive" : value < 0 ? "market-change-negative" : "";
}

function flowInterpretation(flow: number, previous: number | null, reversal: boolean): string {
  if (flow === 0) return "순매수·순매도 균형";
  const direction = flow > 0 ? "순매수" : "순매도";
  if (reversal) return `${direction} 전환`;
  if (previous !== null && Math.sign(previous) === Math.sign(flow)) return `${direction} 지속`;
  return direction;
}

function flowDirection(amount: number): string {
  return amount > 0 ? "순매수" : amount < 0 ? "순매도" : "보합";
}

function domesticReading(comparison: MarketAtGlance["indexComparison"]): string {
  if (!comparison) return "두 지수 방향 비교값 없음";
  const { direction, widerMarket, gapPp } = comparison;
  const directionLabel = {
    up: "양 시장 상승", down: "양 시장 하락", mixed: "두 지수 방향 엇갈림", flat: "두 지수 보합", one_flat: "한 지수 보합",
  }[direction];
  if (direction === "flat") return directionLabel;
  const measure = direction === "down" ? "낙폭" : direction === "up" ? "상승폭" : "등락폭";
  return widerMarket ? `${directionLabel} · ${widerMarket} ${measure} ${gapPp.toFixed(2)}%p 더 큼` : `${directionLabel} · ${measure} 같음`;
}

function kstClock(published: { date: string; time: string }): string {
  return `${published.date.slice(5).replace("-", "/")} ${published.time.slice(0, 5)}`;
}

function koreanWeekday(date: string): string {
  return new Intl.DateTimeFormat("ko-KR", { weekday: "long", timeZone: "Asia/Seoul" })
    .format(new Date(`${date}T00:00:00+09:00`));
}

export default async function MarketAtGlancePanel({ date, market, now, currentWatch, allowMarketObservation, briefing, capture, daily }: Readonly<{
  date: string;
  market: MarketAtGlance | null;
  now: Date;
  currentWatch: boolean;
  allowMarketObservation: boolean;
  briefing: SessionBriefing | null;
  capture: DailyTossContext | null;
  daily: unknown;
}>) {
  const kospi = market?.kospi ?? null;
  const kosdaq = market?.kosdaq ?? null;
  const flow = market?.foreignFlow ?? null;
  const marketDate = market?.marketDate ?? date;
  const indexDate = market?.indexDate ?? null;
  const previousReference = market?.previousFlow ?? market?.olderFlow ?? null;
  const previous = previousReference?.amount ?? null;
  const flowDate = flow !== null ? marketDate : previousReference?.date ?? null;
  const flowChange = market?.foreignFlowChange ?? null;
  const institution = market?.institutionFlow ?? null;
  const turnoverChange = market?.turnoverChangePercent ?? null;
  const flowStoredAt = market?.flowStoredAt ?? previousReference?.storedAt ?? null;
  const storedFlowTime = flowStoredAt ? new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(flowStoredAt)) : null;
  const alignedFlow = flow !== null && flow !== 0 && institution !== null && institution !== 0
    ? Math.sign(flow) === Math.sign(institution) ? "외국인과 같은 방향" : "외국인과 반대" : null;
  const previousDate = previousReference?.date ?? market?.comparisonDate ?? null;
  const stored = indexDate !== null || flowDate !== null;
  const { nextDate: fallbackDate, sox, jobs } = buildNextKoreaOpenWatch(date, now, currentWatch);
  const nextDate = briefing?.targetDate ?? fallbackDate;
  const localInput = process.env.STOCK_MONITOR_LOCAL_SEMICONDUCTOR_WATCH;
  const localWatch = !briefing && currentWatch && nextDate && localInput
    ? readLocalSemiconductorWatch(localInput, await headers(), date, nextDate) : null;
  const watchQuestion = briefing ? briefing.watch.question : localWatch && nextDate
    ? `${koreanWeekday(nextDate)} 장 초반, ${localWatch.join("·")}의 ${koreanWeekday(date)} 하락세가 이어질까?`
    : sox
      ? "개장 초반 반도체와 코스피 외국인 현물 수급이 같은 방향인가?"
      : "개장 초반 코스피와 외국인 현물 수급이 같은 방향인가?";
  const watchCheck = briefing ? briefing.watch.check : localWatch ? "두 종목이 더 밀리고 코스피 외국인 현물도 순매도면 약세 지속 쪽."
    : sox && sox.changePercent < 0 ? "반도체 시초가 약세와 외국인 현물 순매도가 겹치는지 확인."
      : sox && sox.changePercent > 0 ? "반도체 시초가 강세와 외국인 현물 순매수가 겹치는지 확인."
        : null;
  const watchHold = localWatch ? "주가나 선물이 반등해도 외국인 현물 매도가 이어지면 반등 확인은 보류."
    : sox && sox.changePercent < 0 ? "반도체가 버티거나 수급이 엇갈리면 약세 전이 판단 보류."
      : sox && sox.changePercent > 0 ? "반도체가 약하거나 수급이 엇갈리면 강세 전이 판단 보류."
        : "코스피가 반등해도 외국인 현물 순매도가 이어지면 반등 확인은 보류.";
  const hasClock = storedFlowTime || (nextDate && (briefing || sox || jobs));
  const usEvidence = sox ? `Nasdaq SOX 미 동부 ${sox.sessionDate} 정규장 · 마감 ${sox.closedAt} · 발표 ${sox.publishedAt}` : "";

  const session = allowMarketObservation ? currentTop2PriceSession(date, now) : null;
  const exactKospi = indexDate === date ? kospi : null;
  const exactKosdaq = indexDate === date ? kosdaq : null;
  const beforeCapture = now.getTime() < Date.parse(date + "T20:05:00+09:00");
  const closeDate = currentWatch ? localDateTime(now, "Asia/Seoul").date : date;
  const closeSession = allowMarketObservation ? currentTop2PriceSession(closeDate, now) : null;
  const closed = closeSession !== null && now.getTime() >= closeSession.end;
  const preliminary = closed ? readPreliminaryClose(closeDate, now) : null;
  const closeIndices = [
    { name: "코스피", item: closeMetric(indexDate === closeDate ? kospi : null, preliminary?.kospi), prior: kospi },
    { name: "코스닥", item: closeMetric(indexDate === closeDate ? kosdaq : null, preliminary?.kosdaq), prior: kosdaq },
  ];
  const closeFlow = closeMetric(flowDate === closeDate ? flow : null, preliminary?.foreignFlow);
  const wrap = closed ? closeWrap(closeIndices[0].item?.value ?? null, closeIndices[1].item?.value ?? null, closeFlow?.value ?? null) : null;
  const wrapNews = closeSession && closed && briefing?.targetDate === closeDate
    ? briefing.items.filter((item) => Date.parse(item.publishedAt) <= closeSession.end).slice(0, 2) : [];
  const wrapProvisional = closeIndices.some(({ item }) => item?.kind === "preliminary") || closeFlow?.kind === "preliminary";
  const completeClose = closeIndices.every(({ item }) => item?.kind === "saved") && closeFlow?.kind === "saved";
  const mainBasis = closed ? completeClose ? "당일 Toss 저장 기준" : "장마감 잠정·저장 기준 별도"
    : session ? "장중·저장 기준 별도" : stored ? "Toss 저장 기준" : "Toss 저장값 없음";
  const closeEvidence = (item: ReturnType<typeof closeMetric>) => {
    if (item?.kind === "saved") return <>Toss 당일 저장값 · <time dateTime={closeDate}>{closeDate}</time></>;
    if (item?.kind === "preliminary") {
      const stamp = item.sourceAt ?? item.capturedAt;
      return <>Toss 장마감 잠정 · <time dateTime={stamp}>{kstClock(localDateTime(new Date(stamp), "Asia/Seoul"))}</time> {item.sourceAt ? "기준" : "수집"}</>;
    }
    return null;
  };

  const domesticFallback = (
        <section className="market-glance-block" aria-labelledby="market-glance-domestic">
          <h3 id="market-glance-domestic">국내장 요약</h3>
          {indexDate ? <p className="market-glance-evidence">
            <time dateTime={indexDate}>{indexDate}</time> · Toss 저장값
          </p> : null}
          <dl className="market-glance-values">
            <div><dt>코스피</dt><dd className={changeClass(kospi)}>{percent(kospi)}</dd></div>
            <div><dt>코스닥</dt><dd className={changeClass(kosdaq)}>{percent(kosdaq)}</dd></div>
          </dl>
          {session && (exactKospi === null || exactKosdaq === null) ? <p className="market-glance-interpretation">
            {exactKospi === null && exactKosdaq === null ? "" : "일부 지수 · "}{missingCloseMarketLabel(capture, "market_indices", beforeCapture)}
          </p> : <p className="market-glance-interpretation">
            <strong>{domesticReading(market?.indexComparison ?? null)}</strong>
          </p>}
          {kospi !== null || kosdaq !== null ? <p className="market-glance-interpretation">
            {turnoverChange === null ? "거래대금 전 거래일 비교 미확인" : `양 시장 합산 거래대금 · 전 거래일 대비 ${signed(turnoverChange, 1)}%`}
          </p> : null}
        </section>
  );
  const flowFallback = (
        <section className="market-glance-block" aria-labelledby="market-glance-flow">
          <header className="market-glance-subhead">
            <h3 id="market-glance-flow">수급 변화</h3>
            <span>코스피 외국인 현물{flow !== null ? " · 잠정" : ""}</span>
          </header>
          <dl className="market-glance-values">
            <div>
              <dt>{market?.olderFlow ? "최근 저장" : "전 거래일"} {previousDate ? <time dateTime={previousDate}>{previousDate.slice(5).replace("-", "/")}</time> : null}</dt>
              <dd className={changeClass(previous)}>{flowAmount(previous)}</dd>
            </div>
            <div>
              <dt>{currentWatch ? "당일" : "선택일"} <time dateTime={marketDate}>{marketDate.slice(5).replace("-", "/")}</time></dt>
              <dd className={changeClass(flow)}>{previous !== null && flow !== null ? <span className="market-glance-arrow" aria-hidden="true">→</span> : null}{flowAmount(flow)}</dd>
            </div>
          </dl>
          {flow !== null && previous !== null ? <p className="market-glance-interpretation">
            <strong>{flowInterpretation(flow, previous, market?.reversal ?? false)}</strong>
            {flowChange !== null ? <span> · 순매매 변화 {flowAmount(flowChange)}</span> : null}
          </p> : flow !== null ? <p className="market-glance-interpretation">전 거래일 비교값 없음</p> : null}
          {flow !== null ? <p className="market-glance-interpretation">
            {institution === null ? "기관 동일 시점 비교값 없음" : <>
              기관 {flowDirection(institution)} <strong className={changeClass(institution)}>{flowAmount(institution)}</strong>
              {alignedFlow ? ` · ${alignedFlow}` : null}
            </>}
          </p> : null}
          {session && flow === null ? <p className="market-glance-interpretation">{missingCloseMarketLabel(capture, "market_flow", beforeCapture)}</p> : null}
          {flowDate ? <p className="market-glance-evidence">
            <time dateTime={flowDate}>{flowDate}</time> · Toss 저장값
            {storedFlowTime && flowStoredAt ? <> · <time dateTime={flowStoredAt}>{storedFlowTime}</time></> : null}
            {flowDate !== indexDate ? <> · <Link href={`/market?date=${flowDate}#flow-heading`} prefetch={false}>저장 수급 →</Link></> : null}
          </p> : null}
        </section>
  );

  return (
    <section className="market-at-glance" aria-labelledby="market-at-glance-heading">
      <header className="market-glance-header">
        <h2 id="market-at-glance-heading">시장 한눈에</h2>
        <p>선택일 <time dateTime={date}>{date}</time> · {mainBasis}{closed && closeDate !== date ? <> · 시장 기준 <time dateTime={closeDate}>{closeDate}</time></> : null}{hasClock || session || closed ? " · KST" : null}</p>
        <Link href={`/market?date=${indexDate ?? marketDate}`} prefetch={false}>저장 시장 →</Link>
      </header>
      <div className="market-glance-sections">
        {closeSession && !completeClose
          ? <PreliminaryCloseRefresh key={closeDate} date={closeDate} renderedAt={now.getTime()} /> : null}
        {closed && closeIndices.some(({ item }) => item?.kind === "preliminary") ? (
          <section className="market-glance-block" aria-labelledby="market-glance-domestic">
            <h3 id="market-glance-domestic">국내장 요약</h3>
            <dl className="market-glance-values">{closeIndices.map(({ name, item, prior }) => {
              const value = item?.value ?? prior;
              return <div key={name}><dt>{name}</dt><dd className={changeClass(value)}>{percent(value)}</dd></div>;
            })}</dl>
            {closeIndices.map(({ name, item, prior }) => <p key={name} className="market-glance-evidence">
              {name} · {item ? closeEvidence(item)
                : indexDate && prior !== null ? <>이전 저장값 · <time dateTime={indexDate}>{indexDate}</time></>
                : "당일 자료 미확인"}
            </p>)}
          </section>
        ) : closed ? domesticFallback : session ? <IntradayMarketGlance key={date} date={date} session={session} initialNow={now.getTime()}
          stored={{ kospi: exactKospi, kosdaq: exactKosdaq, foreignFlow: flow }}
          savedIndices={{ date: indexDate, kospi, kosdaq }}
          domesticFallback={domesticFallback} flowFallback={flowFallback} /> : domesticFallback}
        {closed && closeFlow?.kind === "preliminary" ? (
          <section className="market-glance-block" aria-labelledby="market-glance-flow">
            <header className="market-glance-subhead"><h3 id="market-glance-flow">수급 변화</h3><span>코스피 외국인 현물</span></header>
            <dl className="market-glance-values"><div>
              <dt>{closeFlow.value === 0 ? "순매매" : flowDirection(closeFlow.value)}</dt>
              <dd className={changeClass(closeFlow.value)}>{flowAmount(closeFlow.value)}</dd>
            </div></dl>
            <p className="market-glance-evidence">{closeEvidence(closeFlow)}</p>
          </section>
        ) : closed || !session ? flowFallback : null}
        <section className="market-glance-block" aria-labelledby="market-glance-next">
          <h3 id="market-glance-next">{currentWatch ? "다음 개장 관전" : "선택일 이후 개장 관전"}</h3>
          {nextDate ? <>
            <p className="market-glance-watch"><strong>{watchQuestion}</strong></p>
            {watchCheck ? <p className="market-glance-watch">{watchCheck}</p> : null}
            {!briefing ? <p className="market-glance-watch">{watchHold}</p> : null}
            <p className="market-glance-open">
              <span>{briefing ? "대상 한국장" : currentWatch ? "한국장" : "다음 한국장"}</span>{" "}
              <time dateTime={nextDate}>{nextDate}</time>{localWatch ? " · 로컬 관전 예시" : null}
            </p>
            <p className="market-glance-evidence">
              {briefing ? <>
                브리핑 확인 <time dateTime={briefing.completedAt}>{kstClock(localDateTime(new Date(briefing.completedAt), "Asia/Seoul"))}</time>
                {" · "}<Link href={currentWatch ? "/watch" : `/daily/${date}/candidates`} prefetch={false}>관찰 출처 →</Link>
              </> : sox ? <>
                <a href={sox.sourceUrl} aria-label={`${usEvidence} · ${percent(sox.changePercent)}`} title={usEvidence}>SOX {percent(sox.changePercent)}</a>
                {" · 미 동부 "}<time dateTime={sox.sessionDate}>{sox.sessionDate.slice(5).replace("-", "/")}</time> 정규장
                {" · "}<time dateTime={sox.publishedAt}>{kstClock(sox.publishedKst)}</time> 발표
              </> : jobs ? <>
                <a href={jobs.sourceUrl}>BLS {Number(jobs.referenceMonth.slice(5))}월 비농업 고용</a>
                {" "}{jobs.payrollChange < 0 ? "−" : jobs.payrollChange > 0 ? "+" : ""}{Math.abs(jobs.payrollChange).toLocaleString("ko-KR")}명
                {" · "}실업률 {jobs.unemploymentRate.toFixed(1)}%
                {" · "}<time dateTime={jobs.publishedAt}>{koreanWeekday(jobs.publishedKst.date)} {kstClock(jobs.publishedKst)}</time> 국내장 마감 뒤 발표
              </> : "미국장 마감·공식 발표 확인 자료 없음"}
            </p>
          </> : <p className="market-glance-open">일정 확인 필요</p>}
        </section>
      </div>
      <MainSectorBrief date={date} daily={daily} />
      {wrap || wrapNews.length ? <section className="market-glance-block" aria-labelledby="market-glance-wrap">
        <h3 id="market-glance-wrap">금일 한줄평</h3>
        {wrap ? <p className="market-glance-watch"><strong>{wrap}</strong>{wrapProvisional ? " · 잠정 자료 포함" : ""}</p> : null}
        {wrapNews.length ? <><p className="market-glance-evidence">아침 브리핑에서</p>
          {wrapNews.map((item) => <p key={item.sourceUrl} className="market-glance-watch">
            <a href={item.sourceUrl}>{item.title}</a> · {item.summary}
          </p>)}</> : null}
      </section> : null}
    </section>
  );
}

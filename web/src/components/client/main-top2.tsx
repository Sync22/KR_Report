"use client";

import { Fragment, useState } from "react";
import Link from "next/link";
import { useDailyTabs } from "@/components/client/daily-tabs";
import MainTurnoverOverlap from "@/components/client/main-turnover-overlap";
import { MarketSummaryRefresh } from "@/components/client/intraday-market-glance";
import { useTop2IntradayPrices } from "@/components/client/use-top2-intraday-prices";
import { isTop2PriceOld, isTop2PriceSessionOpen, TOP2_PRICE_INTERVAL_MS, type Top2PriceSession } from "@/domain/top2-intraday-prices";

import type { CandidateEvidenceRow } from "@/domain/candidate-evidence";
import { dailyStoredTimeLabel, type DailyStockMarketReference } from "@/domain/daily";
import { compactMarketDateTime, formatMarketTurnover } from "@/domain/market-display";
import {
  isMainTop2IndicatorsSnapshot,
  isIntradayMarketTopSnapshot,
  isPriorityCurrentQuotesSnapshot,
  isPriorityQuoteSnapshot,
  isTossMarketContextSnapshot,
  indicatorHistoryStatusLabel,
  indicatorPriceChartBars,
  mainCandidateRangeChange,
  mainCandidateReason,
  mainCandidateReasonLabels,
  priceThresholdState,
  type IndicatorChartBar,
  type MainTop2IndicatorItem,
  type MainTop2IndicatorsSnapshot,
  type MainTargetRangeText,
} from "@/domain/main-top2";

type Props = {
  businessDate: string;
  heading: string;
  briefingHeadline: string | null;
  marketAtGlance: React.ReactNode;
  reportCount: number | null;
  summaryStockCount: number | null;
  candidates: CandidateEvidenceRow[];
  marketReferences: { stock_code: string; market_reference: DailyStockMarketReference | null }[];
  priceSession: Top2PriceSession | null;
  initialNow: number;
  currentWatch: boolean;
  marketSession: Top2PriceSession | null;
  canOverlapIntradayMarketTop: boolean;
  intradayMarketTopReason: string;
};
type RecordValue = Record<string, unknown>;
type IndicatorSeries = "rsi14" | "obv" | "macd" | "atr14" | "volume" | "hidden";

function record(value: unknown): RecordValue {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
}

function text(value: unknown, fallback = "자료 없음"): string {
  return typeof value === "string" && value ? value : fallback;
}

function amount(value: unknown, suffix = "원"): string {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(number) ? `${new Intl.NumberFormat("ko-KR").format(number)}${suffix}` : "자료 없음";
}

function TargetRange({ prefix, range: [lower, upper] }: { prefix: string; range: MainTargetRangeText }) {
  return <span className="candidate-ledger-target">
    <span className="candidate-ledger-target-prefix">{prefix}</span>{" "}
    <span className="candidate-ledger-target-endpoint">{lower}</span>
    {upper ? <><wbr /><span className="candidate-ledger-target-endpoint">~{upper}</span></> : null}
  </span>;
}

function percent(value: unknown): string {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(number) ? `${number > 0 ? "+" : ""}${number.toFixed(2)}%` : "자료 없음";
}

function dateTimeLabel(value: unknown): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return "시각 자료 없음";
  return new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Seoul" }).format(new Date(value));
}

function marketStatusLabel(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return "시장 상태 자료 없음";
  const status = value.trim();
  return ({ OPEN: "장중", CLOSE: "장 마감", CLOSED: "장 마감" } as Record<string, string>)[status.toUpperCase()] ?? status;
}

function marketTradeTime(value: unknown, status?: unknown): string {
  const time = compactMarketDateTime(value);
  if (time) return time;
  return status ? `${marketStatusLabel(status)} · 시각 없음` : "시각 자료 없음";
}

function stateText(value: unknown): string {
  const map: Record<string, string> = {
    up: "상승 방향", down: "하락 방향", mixed: "혼합", neutral: "중립", insufficient_data: "자료 부족",
    provisional: "잠정", unknown: "확인 불가",
    up_aligned: "상승 방향 일치", down_aligned: "하락 방향 일치", below_threshold: "기준 미달", missing: "자료 없음",
    above_prior_20_bar_high: "직전 20봉 고가 초과", below_prior_10_bar_low: "직전 10봉 저가 하회", within_reference_band: "두 가격 기준 미도달",
    within_peak_volume_bins: "최고 거래량 구간 안", below_peak_volume_bins: "최고 거래량 구간 아래", above_peak_volume_bins: "최고 거래량 구간 위", between_peak_volume_bins: "최고 거래량 구간 사이",
    ready: "계산됨", "partial-data": "일부 자료", "insufficient-data": "자료 부족", "no-geometry": "조건에 맞는 구조 없음",
    paused: "일시 중지", unsupported: "지원하지 않음", error: "계산 오류", disabled: "비활성",
    forming: "형성 중", confirmed: "확인됨", "breakout-pending": "돌파 대기", failed: "유효하지 않음", expired: "만료", retested: "재확인",
    "volume-confirmed": "거래량 확인", "volume-insufficient": "거래량 부족",
    provider_unavailable: "Toss 자료를 가져오지 못했습니다.", provider_timeout: "Toss 응답 시간 초과", provider_http_error: "Toss 응답 오류",
    invalid_provider_response: "Toss 응답 형식 확인 필요", provider_response_mismatch: "종목 응답 확인 필요", unsupported_schema: "지원되지 않는 지표 형식",
    toss_not_configured: "Toss 연결 설정 대기", no_daily_candles: "기준 일봉 없음",
  };
  return map[String(value)] ?? text(value);
}

function structureFamilyLabel(value: unknown): string {
  return ({ horizontal: "수평 가격 기준", flag: "깃대 구조", triangle: "삼각형 구조" } as Record<string, string>)[String(value)] ?? "구조 참고";
}

function structureMeasurementLabel(measurement: RecordValue): string {
  const name = typeof measurement.name === "string" ? measurement.name : "";
  const label = typeof measurement.label === "string" ? measurement.label : "";
  if (label && label !== name) return label;
  const labels: Record<string, string> = {
    type: "구조 유형", boundary: "가격 기준", close: "기준봉 종가", atr14Previous: "이전 ATR 14",
    rvol20Previous: "이전 거래량 비율 20", volumeEvidence: "거래량 확인", adjustmentStartTime: "조정 시작일",
    poleStartTime: "깃대 시작일", poleEndTime: "깃대 종료일", poleStartPrice: "깃대 시작 가격",
    poleEndPrice: "깃대 종료 가격", poleMove: "깃대 구간 변화", poleAtr: "깃대 ATR",
    pivotHighTimes: "고점 접점 날짜", pivotLowTimes: "저점 접점 날짜", containment: "구간 포함 비율",
    adjustmentVolumeRatio: "조정 구간 거래량 비율", retracementRatio: "되돌림 비율", structureStartTime: "구조 시작일",
    contactCount: "접점 수", convergenceRatio: "폭 축소 비율", apexRemainingBars: "교점까지 남은 봉 수",
    observedThrough: "관측 종료일", "upper.slope": "상단 기울기", "upper.intercept": "상단 기준값",
    "lower.slope": "하단 기울기", "lower.intercept": "하단 기준값",
  };
  if (labels[name]) return labels[name];
  const parts: Record<string, string> = {
    geometry: "구조", points: "지점", pole: "깃대", upper: "상단 선", lower: "하단 선",
    time: "기준일", price: "가격", kind: "구조 유형", anchorTime: "기준일", logicalOffset: "기준점부터 봉 수",
  };
  return name.split(".").map((part) => /^\d+$/.test(part) ? `${part}번` : parts[part] ?? part).join(" · ") || "측정 항목";
}

function structureMeasurementValue(value: unknown, unit: unknown, name: string): string {
  const states: Record<string, string> = {
    "prior-20-high": "직전 20봉 고가 기준", "prior-10-low": "직전 10봉 저가 기준",
    "volume-confirmed": "거래량 확인", "volume-insufficient": "거래량 부족",
    channel: "채널", triangle: "삼각형", "bull-flag": "상승 깃대", "bear-flag": "하락 깃대",
    "symmetrical-triangle": "대칭 삼각형", "ascending-triangle": "상승 삼각형", "descending-triangle": "하락 삼각형",
  };
  const format = (number: number) => new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 2 }).format(number);
  if (unit === "date") return text(value);
  if (unit === "state") return states[String(value)] ?? text(value);
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(number)) return text(value);
  if (unit === "price" || unit === "projected-price") return amount(number);
  if (unit === "price-per-bar") return `${format(number)}원/봉`;
  if (unit === "volume") return `${format(number)}주`;
  if (unit === "bars" || unit === "projected-bars") return `${format(number)}봉`;
  if (unit === "count") return `${format(number)}개`;
  if (unit === "ratio") return /volume/i.test(name) ? `${number.toFixed(2)}배` : `${(number * 100).toFixed(1)}%`;
  if (name === "rvol20Previous") return `${number.toFixed(2)}배`;
  return format(number);
}

function useNoDataMessage(error: unknown): string {
  return error instanceof Error ? error.message : "조회에 실패했습니다. 다시 요청할 수 있습니다.";
}

function Message({ children }: Readonly<{ children: React.ReactNode }>) {
  return <p className="message" role="status" aria-live="polite" aria-atomic="true">{children}</p>;
}

async function jsonGet(path: string): Promise<{ response: Response; payload: unknown }> {
  const response = await fetch(path, { method: "GET", cache: "no-store" });
  let payload: unknown = null;
  try { payload = await response.json(); } catch { /* The route may return plain-text diagnostics. */ }
  return { response, payload };
}

function tossResponseError(response: Response, payload: unknown, label: string): string | null {
  if (response.status === 401 || response.status === 403) return `${label} 조회 권한을 확인해 주세요.`;
  if (response.redirected && payload === null) return `${label} 요청이 다른 페이지로 이동했습니다. 로그인 상태를 확인해 주세요.`;
  if (!response.ok) return `${label} 연결 오류 (HTTP ${response.status}${payload === null ? ", 데이터 응답 없음" : ""}).`;
  if (payload === null) return `${label}에서 데이터 응답을 받지 못했습니다.`;
  return null;
}

function shareVolume(value: number): string {
  const sign = value > 0 ? "+" : value < 0 ? "−" : "";
  return sign + Math.abs(value).toLocaleString("ko-KR") + "주";
}

function candidateDetailLabel(candidate: CandidateEvidenceRow): string {
  const labels = [
    candidate.report_summary.report_count ? `리포트 ${candidate.report_summary.report_count}건` : null,
    candidate.news_observation_badge.available && candidate.news_observation_badge.display_label.includes("재인용") ? "저장 뉴스" : null,
    candidate.target_price_revision?.available ? "목표가 변경" : (candidate.report_summary.target_price_min !== null || candidate.report_summary.target_price_max !== null ? "목표가 범위" : null),
  ].filter((value): value is string => !!value);
  return labels.join(" · ") || "저장 세부 근거";
}

function safeCandidateResearchUrl(value: string | undefined, kind: "search" | "report"): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return undefined;
    const allowed = kind === "search"
      ? url.hostname === "search.naver.com" && url.pathname === "/search.naver"
      : ["stock.naver.com", "finance.naver.com"].includes(url.hostname);
    return allowed ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export default function MainTop2Client({ businessDate, heading, briefingHeadline, marketAtGlance, reportCount, summaryStockCount, candidates, marketReferences, priceSession, initialNow, currentWatch, marketSession, canOverlapIntradayMarketTop, intradayMarketTopReason }: Props) {
  const codes = candidates.map((item) => item.stock_code);
  const { activeTab } = useDailyTabs();
  const intradayPrices = useTop2IntradayPrices(businessDate, codes, priceSession, activeTab === "main");
  const firstTop2ReadFinished = intradayPrices?.snapshot.status === "ok" || intradayPrices?.snapshot.status === "unavailable";
  const priceColumn = marketSession ? "가격 참고" : "Toss 저장값";
  const priceNow = intradayPrices?.now ?? initialNow;
  const closed = !!marketSession && priceNow >= marketSession.end;
  const priceMissingLabel = closed
    ? priceNow < Date.parse(businessDate + "T20:05:00+09:00") ? "마감값 저장 전" : "마감 저장값 미확인"
    : marketSession && priceNow >= marketSession.start
      ? priceSession && !intradayPrices ? "장중 가격 확인 중" : "장중 가격 미수신"
      : "저장값 없음";
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState("");
  const [quoteView, setQuoteView] = useState<{ source: "Toss" | "Naver"; data: RecordValue; note?: string } | null>(null);
  const [marketLoading, setMarketLoading] = useState(false);
  const [marketError, setMarketError] = useState("");
  const [marketView, setMarketView] = useState<RecordValue | null>(null);
  const [marketRefresh, setMarketRefresh] = useState(0);
  const [intradayLoading, setIntradayLoading] = useState(false);
  const [intradayError, setIntradayError] = useState("");
  const [intradayView, setIntradayView] = useState<RecordValue | null>(null);
  const [indicatorLoading, setIndicatorLoading] = useState(false);
  const [indicatorError, setIndicatorError] = useState("");
  const [indicatorView, setIndicatorView] = useState<MainTop2IndicatorsSnapshot | null>(null);
  const [indicatorRange, setIndicatorRange] = useState(200);
  const [indicatorSeries, setIndicatorSeries] = useState<IndicatorSeries>("rsi14");

  async function loadQuoteReference() {
    setQuoteLoading(true); setQuoteError(""); setQuoteView(null);
    try {
      const toss = await jsonGet(`/api/toss-priority-quotes?date=${encodeURIComponent(businessDate)}`);
      const tossData = record(toss.payload);
      if (toss.response.status === 409) throw new Error(`Toss 현재가 조회는 최신 영업일 ${text(tossData.latest_business_date)}만 가능합니다.`);
      const upstreamError = tossResponseError(toss.response, toss.payload, "Toss 현재가·수급");
      if (upstreamError && (toss.response.redirected || ![502, 503, 504].includes(toss.response.status))) throw new Error(upstreamError);
      if (!upstreamError && !isPriorityQuoteSnapshot(toss.payload, businessDate, codes)) throw new Error("Toss 현재가 응답 형식을 확인할 수 없습니다.");
      if (!upstreamError && tossData.configured === true && (tossData.quotes as RecordValue[]).length === codes.length) {
        setQuoteView({ source: "Toss", data: tossData });
        return;
      }
      const note = upstreamError ?? (tossData.configured === false ? "Toss 현재가·수급 연결 설정 없음." : "Toss 후보 전체의 현재가를 확인하지 못했습니다.");
      const naver = await jsonGet(`/api/priority-current-quotes?date=${encodeURIComponent(businessDate)}`);
      const naverData = record(naver.payload);
      if (naver.response.status === 409) throw new Error(`${note} 저장 기준일 ${text(naverData.latest_business_date)}에 한해 Naver 현재가 참고를 조회할 수 있습니다.`);
      if (!naver.response.ok || !isPriorityCurrentQuotesSnapshot(naver.payload, businessDate, codes)) throw new Error(`${note} Naver 현재가 참고도 확인하지 못했습니다.`);
      setQuoteView({ source: "Naver", data: naverData, note });
    } catch (error) { setQuoteError(useNoDataMessage(error)); }
    finally { setQuoteLoading(false); }
  }

  async function loadMarketContext() {
    setMarketLoading(true); setMarketError(""); setMarketView(null);
    try {
      const result = await jsonGet(`/api/toss-market-context?date=${encodeURIComponent(businessDate)}`);
      const payload = record(result.payload);
      if (result.response.status === 409) throw new Error(`시장 조회는 최신 영업일 ${text(payload.latest_business_date)}만 가능합니다.`);
      const responseError = tossResponseError(result.response, result.payload, "Toss 시장 참고");
      if (responseError) throw new Error(responseError);
      if (!isTossMarketContextSnapshot(result.payload, businessDate)) throw new Error("Toss 시장 참고 응답 형식을 확인할 수 없습니다.");
      if (payload.reason === "not_configured") throw new Error("Toss 시장 참고 연결 설정이 없습니다.");
      if (payload.reason === "upstream_unavailable") {
        const outsideSession = marketSession && !isTop2PriceSessionOpen(marketSession, Date.now());
        throw new Error(`Toss 시장 참고값을 불러오지 못했습니다.${outsideSession ? " 현재는 KRX 정규장 밖입니다." : ""}`);
      }
      setMarketView(payload);
    } catch (error) { setMarketError(useNoDataMessage(error)); }
    finally {
      // The compact index/flow refresh stays independent of this fuller read
      // (including its rankings) and still respects the server's cooldown.
      if (marketSession && isTop2PriceSessionOpen(marketSession, Date.now())) {
        setMarketRefresh((value) => value + 1);
      }
      setMarketLoading(false);
    }
  }

  async function loadIntradayMarketTop() {
    setIntradayLoading(true); setIntradayError(""); setIntradayView(null);
    try {
      const path = `/api/daily/${encodeURIComponent(businessDate)}?intraday_market_top=1&market_top_limit=100&market_top_page_size=20`;
      const result = await jsonGet(path);
      if (!result.response.ok || !isIntradayMarketTopSnapshot(result.payload, businessDate, codes)) throw new Error("Naver 장중 거래대금 참고 응답을 확인할 수 없습니다.");
      setIntradayView(record(record(result.payload).market_commentary));
    } catch (error) { setIntradayError(useNoDataMessage(error)); }
    finally { setIntradayLoading(false); }
  }

  async function loadIndicators() {
    setIndicatorLoading(true); setIndicatorError(""); setIndicatorView(null);
    try {
      const result = await jsonGet(`/api/priority-indicators?date=${encodeURIComponent(businessDate)}`);
      if (!result.response.ok || !isMainTop2IndicatorsSnapshot(result.payload, businessDate, codes)) throw new Error("Main Top2 기술 지표 응답을 확인할 수 없습니다.");
      setIndicatorView(result.payload);
    } catch (error) { setIndicatorError(useNoDataMessage(error)); }
    finally { setIndicatorLoading(false); }
  }

  return (
    <section className="main-priority-card">
      <header className="main-edition-heading">
        <div className="main-edition-title">
          <p className="eyebrow">MAIN / 저장 리서치</p>
          <h1>{heading}</h1>
        </div>
        <div className="main-edition-headline-row">
          <p className="main-edition-headline">{briefingHeadline || "선택 날짜의 저장 리포트 요약입니다."}</p>
          <div className="main-edition-date">
            <time dateTime={businessDate}>{businessDate}</time>
            <span>리포트 집계 {reportCount === null ? "자료 없음" : `${reportCount}건`} · 요약 종목 {summaryStockCount ?? "자료 없음"}</span>
          </div>
        </div>
      </header>
      <MarketSummaryRefresh.Provider value={marketRefresh + (firstTop2ReadFinished ? 0.5 : 0)}>
        {marketAtGlance}
      </MarketSummaryRefresh.Provider>
      <div className="candidate-ledger-wrap">
        <p className="candidate-ledger-kicker">우선 확인 / 저장 후보 근거 원장
          {marketReferences.some(({ market_reference }) => compactMarketDateTime(market_reference?.fetched_at)) ? " · 저장 시각 한국시간" : null}
        </p>
        <div className="table-wrap candidate-ledger-wrap-table">
          <table className="candidate-ledger" aria-label="Main Top2 저장 후보 근거 원장">
            <thead><tr><th scope="col">순서</th><th scope="col">종목</th><th scope="col">관찰 이유</th><th scope="col">저장 뉴스</th><th scope="col">{priceColumn}</th><th scope="col">확인 공백</th></tr></thead>
            <tbody>
        {candidates.map((candidate, index) => {
          const marketReference = marketReferences.find((item) => item.stock_code === candidate.stock_code)?.market_reference;
          const news = candidate.news_observation_badge;
          const newsLabel = news.connection_label || news.display_label || "저장 뉴스 상태 없음";
          const newsCounts = news.available
            ? `직접 ${news.direct_count ?? 0} · 주의 ${news.caution_count ?? 0} · 시장 맥락 ${news.market_context_count ?? 0}`
            : news.reason || "저장 뉴스 수집 기록 없음";
          const reason = mainCandidateReason(candidate);
          const storedTime = compactMarketDateTime(marketReference?.fetched_at);
          const savedPrice = marketReference?.close_price == null ? null : amount(marketReference.close_price);
          const quote = savedPrice ? undefined : intradayPrices?.snapshot.prices.find((price) =>
            price.symbol === candidate.stock_code && (!closed || price.providerAsOf));
          const lacksStoredFlow = candidate.missing_information.includes("종목 수급 저장값 없음");
          const flow = lacksStoredFlow ? intradayPrices?.snapshot.investorFlow?.find((item) => item.symbol === candidate.stock_code) : undefined;
          const gaps = candidate.missing_information
            .filter((gap) => !(marketSession && gap === "선택일 Toss 저장값 없음") && !(flow && gap === "종목 수급 저장값 없음"))
            .map((gap) => (currentWatch || marketSession) && gap === "종목 수급 저장값 없음" ? "종목 수급 미확인 · 별도 조회" : gap);
          const priceOld = quote && (closed || isTop2PriceOld(quote, priceNow));
          return <tr key={candidate.stock_code}>
            <td className="candidate-ledger-index" data-label="순서"><span>{String(index + 1).padStart(2, "0")}</span></td>
            <td className="candidate-ledger-stock" data-label="종목">
              <Link href={`/daily/${businessDate}/stocks?stock=${candidate.stock_code}#selected-stock`} prefetch={false}>{candidate.stock_name}<small>{candidate.stock_code}</small></Link>
              <span className="candidate-priority">{candidate.observation_priority}</span>
            </td>
            <td className="candidate-ledger-reason" data-label="관찰 이유">
              {reason.parts.map((part, partIndex) => <Fragment key={partIndex}>
                {partIndex > 0 ? " · " : ""}
                {typeof part === "string" ? part : <>
                  <TargetRange prefix="목표가" range={part.previous} />{" "}
                  <TargetRange prefix="→" range={part.current} />
                </>}
              </Fragment>)}
              {reason.basis ? <>{" "}<span className="candidate-ledger-basis">· {reason.basis}</span></> : null}
            </td>
            <td className="candidate-ledger-news" data-label="저장 뉴스"><strong>{newsLabel}</strong><small>{newsCounts}</small></td>
            <td data-label={priceColumn} title={quote ? undefined : marketReference
              ? `Toss 선택일 저장 ${savedPrice ?? "가격 없음"} · 기준 ${marketReference.business_date} · ${storedTime ? storedTime + " 저장 (한국시간)" : "저장 시각 없음"} · 등락 ${percent(marketReference.change_percent)}`
              : `Toss 선택일 저장값 없음 · 기준일 ${businessDate}`}>
              {quote ? <>
                <strong>{amount(quote.price)}</strong>
                <small>{quote.source ?? "Toss"} {closed ? "마지막 장중 관측 · 잠정" : priceOld ? "이전 장중 관측 · 지연" : "장중 가격 참고"}</small>
                {quote.providerAsOf ? <small>시세 <time dateTime={quote.providerAsOf}>{compactMarketDateTime(quote.providerAsOf)} KST</time></small>
                  : <small>시세 시각 미확인 · 조회 <time dateTime={quote.fetchedAt}>{compactMarketDateTime(quote.fetchedAt)} KST</time></small>}
                {closed ? <small>{priceMissingLabel}</small> : null}
              </> : <>
                {savedPrice ? <strong>{savedPrice}</strong> : <span className="candidate-ledger-secondary">
                  {marketSession ? priceMissingLabel : marketReference ? "저장 가격 없음" : "저장값 없음"}
                </span>}
                <small>{savedPrice && marketSession ? "Toss 저장 · " : ""}기준일 {marketReference?.business_date ?? businessDate}{marketReference ? <>{" · "}{storedTime
                  ? <time dateTime={marketReference.fetched_at}>{storedTime} 저장</time>
                  : "저장 시각 없음"}</> : null}</small>
              </>}
            </td>
            <td className="candidate-ledger-gap-cell" data-label="확인 공백">
              {flow ? <span className="candidate-ledger-secondary">
                <small>외국인 {flow.foreigner === null ? "미확인" : shareVolume(flow.foreigner)} · 기관 {flow.institution === null ? "미확인" : shareVolume(flow.institution)}</small>
                <small>Toss KRX·NXT 통합 · {closed ? "마지막 장중 관측 · 잠정" : priceNow - Date.parse(flow.updatedAt) >= TOP2_PRICE_INTERVAL_MS ? "이전 관측 · 잠정" : "당일 잠정"} · <time dateTime={flow.updatedAt}>{compactMarketDateTime(flow.updatedAt)} KST</time></small>
              </span> : null}
              {gaps.length
                ? <span className="candidate-ledger-gap">{gaps.slice(0, 2).join(" · ")}</span>
                : flow ? null : <span className="candidate-ledger-secondary">{marketSession ? "추가 확인 공백 없음" : "저장 후보 자료에 표시된 누락 항목 없음"}</span>}
            </td>
          </tr>;
        })}
            </tbody>
          </table>
        </div>
      </div>
      <section className="top-two-evidence-grid" aria-label="Main Top2 저장 근거">
        {candidates.map((candidate) => {
          const marketReference = marketReferences.find((item) => item.stock_code === candidate.stock_code)?.market_reference;
          const rangeChange = mainCandidateRangeChange(candidate);
          const primaryEvidence = mainCandidateReasonLabels(candidate, candidate.evidence_layers.primary);
          return <details className="top-two-evidence-details" key={candidate.stock_code}>
              <summary><span>{candidate.stock_name} · {candidateDetailLabel(candidate)}</span><span>기준 {businessDate}</span></summary>
              <div className="candidate-evidence-grid">
                <p><b>출처</b> · Naver 저장 리포트 · 기준일 {businessDate}</p>
                {marketReference ? <p><b>시장 기준</b> · Toss 저장 {amount(marketReference.close_price)} · {percent(marketReference.change_percent)} · 기준 {marketReference.business_date} · 저장 {dailyStoredTimeLabel(marketReference.fetched_at)}</p> : null}
                {primaryEvidence.length ? <p><b>주요 근거</b> · {primaryEvidence.join(" · ")}</p> : null}
                {candidate.evidence_layers.support.length ? <p><b>보조 근거</b> · {candidate.evidence_layers.support.join(" · ")}</p> : null}
                {candidate.evidence_layers.gap.length ? <p><b>확인 공백</b> · {candidate.evidence_layers.gap.join(" · ")}</p> : null}
                <p><b>리포트</b> · {candidate.report_summary.report_count}건 · 목표가 {amount(candidate.report_summary.target_price_min)} ~ {amount(candidate.report_summary.target_price_max)}</p>
                {candidate.target_price_revision?.available ? <p><b>목표가 변경 참고</b> · 이전 {candidate.target_price_revision.previous_date ?? "기준일 없음"} {amount(candidate.target_price_revision.previous_min)} ~ {amount(candidate.target_price_revision.previous_max)} → 현재 {amount(candidate.target_price_revision.current_min)} ~ {amount(candidate.target_price_revision.current_max)} · {rangeChange ? `범위 ${rangeChange}` : candidate.target_price_revision.direction_label ?? "변경 정보 없음"}{typeof candidate.target_price_revision.previous_report_count === "number" ? ` · 이전 목표가 포함 리포트 ${candidate.target_price_revision.previous_report_count}건` : ""}</p> : null}
                {candidate.research_focus?.items.length ? <div><b>연결된 원문 제목</b><ul className="status-list">{candidate.research_focus.items.slice(0, 3).map((item, itemIndex) => {
                  const reportUrl = item.source_kind === "리포트" ? safeCandidateResearchUrl(item.source_url, "report") : undefined;
                  const href = reportUrl ?? safeCandidateResearchUrl(item.search_url, "search");
                  return <li key={`${item.source_kind}-${item.source_title}-${itemIndex}`}>{item.source_title || item.topic}{href ? <> · <a href={href} target="_blank" rel="noopener noreferrer">{reportUrl ? "원문" : "Naver 검색"}</a></> : null}</li>;
                })}</ul></div> : null}
                <p><b>뉴스 상태</b> · {candidate.news_observation_badge.display_label || "저장 뉴스 없음"}</p>
                <p><b>누락 정보</b> · {candidate.missing_information.join(" · ") || "저장 누락 정보 없음"}</p>
              </div>
            </details>;
        })}
      </section>
      {marketSession ? <MainTurnoverOverlap key={businessDate} date={businessDate} session={marketSession} top2={codes} initialNow={initialNow} /> : null}
      <div className="main-action-rail">
        <div className="main-priority-controls">
          <div className="main-priority-control-group" aria-label="장중 참고">
            <span className="main-priority-control-label">장중 참고</span>
            <button type="button" onClick={loadQuoteReference} disabled={quoteLoading}>{quoteLoading ? "현재가 조회 중" : "Toss 현재가 · 수급"}</button>
            <button type="button" onClick={loadIntradayMarketTop} disabled={intradayLoading || !canOverlapIntradayMarketTop} title={!canOverlapIntradayMarketTop ? intradayMarketTopReason : undefined} aria-controls={intradayView ? "intraday-market-top-result" : undefined} aria-busy={intradayLoading}>{intradayLoading ? "겹침 조회 중" : "거래대금 겹침"}</button>
          </div>
          <div className="main-priority-control-group" aria-label="차트 범위와 보조 지표">
            <label htmlFor="top2-daily-range">일봉 범위
              <select id="top2-daily-range" value={indicatorRange} onChange={(event) => setIndicatorRange(Number(event.target.value))}>
                <option value={50}>50거래일</option><option value={100}>100거래일</option><option value={200}>200거래일</option>
              </select>
            </label>
            <label htmlFor="top2-indicator-series">보조 지표
              <select id="top2-indicator-series" value={indicatorSeries} onChange={(event) => setIndicatorSeries(event.target.value as IndicatorSeries)}>
                <option value="rsi14">RSI 14</option><option value="obv">OBV</option><option value="macd">MACD 12·26·9</option><option value="atr14">ATR 14</option><option value="volume">거래량</option><option value="hidden">숨김</option>
              </select>
            </label>
            <button
              className="reference-action-button"
              type="button"
              onClick={loadIndicators}
              disabled={indicatorLoading}
              data-state={indicatorLoading ? "loading" : indicatorView ? "shown" : "idle"}
              aria-controls={indicatorView ? "priority-indicators-result" : undefined}
              aria-busy={indicatorLoading}
            >{indicatorLoading ? "조회 중" : indicatorView ? "다시 확인" : "차트 · 지표 확인"}</button>
          </div>
        </div>
        <div className="main-market-reference-actions">
            <span>시장 기준</span>
            <button
              id="toss-market-refresh"
              className="reference-action-button"
              type="button"
              onClick={loadMarketContext}
              disabled={marketLoading}
              data-state={marketLoading ? "loading" : marketView ? "shown" : "idle"}
              aria-controls={marketView ? "toss-market-context-result" : undefined}
              aria-busy={marketLoading}
            >{marketLoading ? "조회 중" : marketView ? "다시 확인" : "지수 · 수급 확인"}</button>
        </div>
      </div>
      <p className="main-priority-status" aria-live="polite">조회 결과는 선택일 참고용으로 표시되며 저장 원장과 후보 순서는 바뀌지 않습니다.</p>
      {quoteError ? <Message>{quoteError}</Message> : null}
      {marketError ? <Message>{marketError}</Message> : null}
      {intradayError ? <Message>{intradayError}</Message> : null}
      {indicatorError ? <Message>{indicatorError}</Message> : null}
      {quoteView ? <>
        {quoteView.note ? <Message>{quoteView.note} 아래는 Naver 현재가 참고입니다. 종목 수급은 미확인입니다.</Message> : null}
        <QuoteReference data={quoteView.data} source={quoteView.source} codes={codes} />
      </> : null}
      {marketView ? <MarketContext data={marketView} outsideSession={!!marketSession && !isTop2PriceSessionOpen(marketSession, Date.now())} /> : null}
      {intradayView ? <IntradayMarketTop data={intradayView} codes={codes} /> : null}
      {indicatorView ? <IndicatorsView payload={indicatorView} range={indicatorRange} series={indicatorSeries} /> : null}
    </section>
  );
}

export function QuoteReference({ data, source, codes }: Readonly<{ data: RecordValue; source: "Toss" | "Naver"; codes: string[] }>) {
  const quoteMap = new Map<string, RecordValue>();
  const quotes = source === "Toss" ? data.quotes : data.items;
  if (Array.isArray(quotes)) for (const raw of quotes) {
    const item = record(raw);
    const code = String(source === "Toss" ? item.symbol ?? "" : item.stock_code ?? "");
    if (codes.includes(code)) quoteMap.set(code, item);
  }
  const investor = record(data.investor_trading);
  const investorMap = new Map<string, RecordValue>();
  if (Array.isArray(investor.items)) for (const raw of investor.items) {
    const item = record(raw); investorMap.set(String(item.symbol ?? ""), item);
  }
  const fetchedAt = compactMarketDateTime(source === "Toss" ? data.fetched_at : data.checked_at) ?? "시각 자료 없음";
  return <section className="data-section" aria-label={`${source} 현재가 참고`}>
    <p className="data-note">출처 {source} · 기준일 {text(data.priority_date)} · 확인 {fetchedAt} · {data.live_fetch === true ? "실시간 조회" : "저장/캐시 참고"} · 후보 순서 변경 없음</p>
    <div className="table-wrap"><table className={`main-reference-ledger main-mobile-ledger main-quote-ledger${source === "Naver" ? " main-naver-ledger" : ""}`}>
      <thead><tr><th scope="col">Main 후보</th><th scope="col">현재가 참고</th><th scope="col">등락</th><th scope="col">당일 수급 참고</th>{source === "Naver" ? <th scope="col">거래대금</th> : null}<th scope="col">기준 시각</th></tr></thead>
      <tbody>{codes.map((code) => {
        const item = quoteMap.get(code);
        const flow = investorMap.get(code);
        const currentPrice = source === "Toss" ? item?.lastPrice : item?.current_price;
        const change = source === "Toss" ? item?.changeRate : item?.change_percent;
        const referenceTime = source === "Toss" ? flow?.updated_at : item?.trade_time;
        return <tr key={code}><td data-label="Main 후보"><strong>{item?.stock_name ? String(item.stock_name) : code}</strong><small>{code}</small></td><td data-label="현재가 참고">{amount(currentPrice)}</td><td data-label="등락">{percent(change)}</td>
          <td data-label="당일 수급 참고">{flow ? `외국인 ${amount(flow.foreigner_net_buy_volume, "주")} · 기관 ${amount(flow.institution_net_buy_volume, "주")}` : source === "Toss" ? "수급 참고 없음" : "저장 수급 없음"}</td>
          {source === "Naver" ? <td data-label="거래대금"><strong>{formatMarketTurnover(item?.trade_amount)}</strong></td> : null}
          <td data-label="기준 시각">{marketTradeTime(referenceTime, source === "Naver" ? item?.market_status : undefined)}</td>
        </tr>;
      })}</tbody>
    </table></div>
    {source === "Toss" ? <p className="data-note">수급 기준일 {text(investor.reference_date)} · 각 행의 시각은 KST 기준 · 수급은 잠정 참고값입니다.</p> : <p className="data-note">Naver fallback 참고 · 거래대금은 만 원 단위 절삭 표시 · 거래 시각과 시장 상태를 분리해 표시합니다.</p>}
    {data.cache === "stale" ? <p className="data-note">이전 조회값 · 마지막 성공 {compactMarketDateTime(data.fetched_at) ?? "시각 자료 없음"} · 최신 조회 실패</p> : null}
  </section>;
}

export function MarketContext({ data, outsideSession }: Readonly<{ data: RecordValue; outsideSession: boolean }>) {
  const prices = Array.isArray(data.market_prices) ? data.market_prices.map(record) : [];
  const flow = record(data.investor_flow);
  const flowMarkets = ["KOSPI", "KOSDAQ"] as const;
  const investors = [
    { key: "individual", label: "개인" },
    { key: "foreigner", label: "외국인" },
    { key: "institution", label: "기관" },
  ] as const;
  const marketName = (key: string) => key === "KOSPI" ? "코스피" : "코스닥";
  return <section id="toss-market-context-result" className="data-section main-reference-result" aria-label="Toss 시장 참고 결과">
    <p className="data-note">Toss 시장 참고 · 기준일 {text(data.reference_date)} · 확인 {dateTimeLabel(data.fetched_at ?? data.ranked_at)}{outsideSession ? " · KRX 정규장 밖 조회" : ""}</p>
    <h3>시장 지수</h3>
    <div className="table-wrap"><table>
      <thead><tr><th scope="col">지수</th><th scope="col">현재 기준값</th><th scope="col">전일 대비</th></tr></thead>
      <tbody>{prices.filter((item) => ["KOSPI", "KOSDAQ"].includes(String(item.symbol))).map((item) => {
        const changes = record(data.market_price_changes); const change = record(changes[String(item.symbol)]);
        return <tr key={String(item.symbol)}><td>{marketName(String(item.symbol))}</td><td>{amount(item.lastPrice, "")}</td><td>{percent(typeof change.change_rate === "number" ? change.change_rate * 100 : null)}</td></tr>;
      })}</tbody>
    </table></div>
    <details className="reference-result-details">
      <summary>투자자별 시장 수급</summary>
      <p className="data-note">Toss 잠정 참고값입니다. 20:20 KST 이전 값은 확정 수급으로 해석하지 않습니다.</p>
      <div className="table-wrap"><table><thead><tr><th scope="col">시장</th>{investors.map((investor) => <th scope="col" key={investor.key}>{investor.label}</th>)}<th scope="col">기준 시각</th></tr></thead>
      <tbody>{flowMarkets.map((market) => {
        const row = record(flow[market]);
        return <tr key={market}><th scope="row">{marketName(market)}</th>{investors.map((investor) => {
          const amountRecord = record(row[investor.key]);
          const buy = Number(amountRecord.buyAmount); const sell = Number(amountRecord.sellAmount);
          const net = Number.isFinite(buy) && Number.isFinite(sell) ? buy - sell : null;
          return <td key={investor.key}>{amount(net, "원")}</td>;
        })}<td>{dateTimeLabel(row.updatedAt)}</td></tr>;
      })}</tbody>
      </table></div>
    </details>
  </section>;
}

export function IntradayMarketTop({ data, codes }: Readonly<{ data: RecordValue; codes: string[] }>) {
  const reference = record(data.intraday_market_top_reference);
  const quotes = record(data.intraday_quote_reference);
  const status = record(data.same_day_report_status);
  const items = Array.isArray(reference.items) ? reference.items.map(record) : [];
  const quoteItems = Array.isArray(quotes.items) ? quotes.items.map(record).filter((item) => codes.includes(String(item.stock_code))) : [];
  const errors = Array.isArray(reference.errors) ? reference.errors : [];
  const quoteErrors = Array.isArray(quotes.errors) ? quotes.errors : [];
  return <details id="intraday-market-top-result" className="data-section main-reference-result reference-result-details" aria-label="장중 거래대금 상위와 Main Top2 현재가 참고" open>
    <summary>장중 거래대금 상위 · Main Top2 현재가 참고</summary>
    <header className="main-reference-ledger-heading"><h3>리포트 · 장중 거래대금 겹침</h3><p className="data-note">출처 Naver · 확인 {compactMarketDateTime(reference.checked_at) ?? "시각 자료 없음"} · 조회 {text(reference.calls, "0")}회 · 오류 {errors.length}건</p></header>
    {!status.can_overlap_intraday_market_top && !items.length ? <Message>{text(reference.empty_reason ?? status.reason)}</Message> : null}
    {items.length ? <div className="table-wrap"><table className="main-reference-ledger main-mobile-ledger main-intraday-ledger main-naver-ledger">
      <thead><tr><th scope="col">순위</th><th scope="col">종목</th><th scope="col">거래대금</th><th scope="col">현재가 · 등락</th><th scope="col">리포트 · 겹침</th><th scope="col">거래 시각</th></tr></thead>
      <tbody>{items.map((item, index) => <tr key={`${String(item.stock_code)}-${index}`}>
        <td data-label="순위"><span className="main-reference-ledger-rank">{String(item.rank ?? index + 1).padStart(2, "0")}</span></td>
        <td data-label="종목"><strong>{String(item.stock_name)} ({String(item.stock_code)})</strong><small>{String(item.market)} · {marketStatusLabel(item.market_status)}</small></td>
        <td data-label="거래대금"><strong className="main-reference-ledger-turnover">{formatMarketTurnover(item.trade_amount)}</strong></td>
        <td data-label="현재가 · 등락"><strong>{amount(item.current_price)}</strong><small>{percent(item.change_percent)}</small></td>
        <td data-label="리포트 · 겹침">리포트 {String(item.mention_count)}건<small>{codes.includes(String(item.stock_code)) ? "Main Top2 포함" : "Top2 외 겹침"}</small></td>
        <td data-label="거래 시각"><strong>{compactMarketDateTime(item.trade_time) ?? "시각 자료 없음"}</strong><small>{item.market_status ? `시장 상태 ${marketStatusLabel(item.market_status)}` : "거래 상태 자료 없음"}</small></td>
      </tr>)}</tbody>
    </table></div> : null}
    {reference.empty_reason && items.length ? <p className="data-note">{String(reference.empty_reason)}</p> : null}
    <header className="main-reference-ledger-heading"><h3>Main Top2 Naver 현재가 참고</h3><p className="data-note">출처 {text(quotes.source)} · 확인 {compactMarketDateTime(quotes.checked_at) ?? "시각 자료 없음"} · 조회 상태 {quotes.live_fetch === true ? "실시간 조회" : "조회 안 함"} · 오류 {quoteErrors.length}건</p></header>
    {quoteItems.length ? <div className="table-wrap"><table className="main-reference-ledger main-mobile-ledger main-naver-ledger">
      <thead><tr><th scope="col">종목</th><th scope="col">현재가 · 등락</th><th scope="col">거래대금</th><th scope="col">거래 시각</th><th scope="col">종목 식별 출처</th></tr></thead>
      <tbody>{quoteItems.map((item, index) => <tr key={`${String(item.stock_code)}-${index}`}>
        <td data-label="종목"><strong>{String(item.stock_name)} ({String(item.stock_code)})</strong></td><td data-label="현재가 · 등락"><strong>{amount(item.current_price)}</strong><small>{percent(item.change_percent)}</small></td>
        <td data-label="거래대금"><strong className="main-reference-ledger-turnover">{formatMarketTurnover(item.trade_amount)}</strong></td>
        <td data-label="거래 시각"><strong>{compactMarketDateTime(item.trade_time) ?? "시각 자료 없음"}</strong><small>{item.market_status ? `시장 상태 ${marketStatusLabel(item.market_status)}` : "거래 상태 자료 없음"}</small></td>
        <td data-label="종목 식별 출처">{item.resolution_source === "summary_stock_code" ? "저장 종목 코드" : "Naver 이름 검색"}</td>
      </tr>)}</tbody>
    </table></div> : <Message>Main Top2 Naver 현재가 자료가 없습니다.</Message>}
    <p className="data-note">거래대금 겹침은 참고 범위 표시이며 후보 생성이나 순위 변경에 쓰지 않습니다.</p>
  </details>;
}

export function IndicatorsView({ payload, range, series }: Readonly<{ payload: MainTop2IndicatorsSnapshot; range: number; series: IndicatorSeries }>) {
  return <details id="priority-indicators-result" className="data-section main-reference-result reference-result-details" aria-label="Main Top2 그래프 결과" open>
    <summary>Main Top2 그래프 · {range}거래일 범위</summary>
    <section aria-label="Main Top2 지표 응답">
      {payload.items.map((item) => item.available ? <IndicatorItem key={item.stock_code} item={item} range={range} series={series} /> : <article className="data-section" key={item.stock_code}>
        <h3>{item.stock_name} ({item.stock_code})</h3><Message>지표 자료 없음 · {stateText(item.reason)}</Message>
        <p className="data-note">시장 분류 출처: {text(item.market_source)} · 기준일 {text(item.market_source_date)}</p>
      </article>)}
    </section>
  </details>;
}

function IndicatorPriceChart({ item, bars }: Readonly<{ item: MainTop2IndicatorItem; bars: IndicatorChartBar[] }>) {
  if (!bars.length) return <Message>표시할 수정주가 일봉이 없습니다.</Message>;
  const width = 1000, height = 350, left = 62, right = 10, priceTop = 28, priceBottom = 236, volumeTop = 278, volumeBottom = 326;
  const plotWidth = width - left - right, slotWidth = plotWidth / bars.length;
  const x = (index: number) => left + (index + 0.5) * slotWidth;
  const priceValues = bars.flatMap((bar) => [bar.high, bar.low, bar.sma20, bar.sma60, bar.sma120, bar.sma200].filter((value): value is number => value !== null));
  const unpaddedMin = Math.min(...priceValues), unpaddedMax = Math.max(...priceValues);
  const padding = Math.max((unpaddedMax - unpaddedMin) * 0.04, Math.abs(unpaddedMax) * 0.002, 0.01);
  const minPrice = unpaddedMin - padding, maxPrice = unpaddedMax + padding, priceRange = maxPrice - minPrice || 1;
  const y = (value: number) => priceTop + ((maxPrice - value) / priceRange) * (priceBottom - priceTop);
  const maxVolume = Math.max(1, ...bars.map((bar) => bar.volume));
  const candleWidth = Math.max(1.2, Math.min(9, slotWidth * 0.68));
  const dateIndex = new Map(bars.map((bar, index) => [bar.time, index]));
  const grid = Array.from({ length: 5 }, (_, index) => {
    const value = maxPrice - (maxPrice - minPrice) * index / 4;
    const lineY = y(value);
    return <g key={`grid-${index}`}><line x1={left} y1={lineY} x2={width - right} y2={lineY} /><text x="2" y={lineY + 4}>{new Intl.NumberFormat("ko-KR").format(value)}</text></g>;
  });
  let previousMonth = "";
  const monthMarks = bars.flatMap((bar, index) => {
    const month = bar.time.slice(0, 7);
    if (month === previousMonth) return [];
    previousMonth = month;
    const boundaryX = x(index) - slotWidth / 2;
    return [<g key={`month-${month}`}><line x1={boundaryX} y1={priceTop} x2={boundaryX} y2={volumeBottom} strokeDasharray="4 4" /><text x={Math.min(boundaryX + 3, width - 52)} y="15">{month.slice(5)}</text></g>];
  });
  const averageColors = { sma20: "#2563eb", sma60: "#f97316", sma120: "#8b5cf6", sma200: "#0f766e" } as const;
  const averageLines = Object.entries(averageColors).flatMap(([field, color]) => {
    const segments: string[][] = [];
    let points: string[] = [];
    for (let index = 0; index < bars.length; index++) {
      const value = bars[index][field as keyof IndicatorChartBar];
      if (typeof value !== "number") {
        if (points.length > 1) segments.push(points);
        points = [];
      } else points.push(`${x(index)},${y(value)}`);
    }
    if (points.length > 1) segments.push(points);
    return segments.map((line, index) => <polyline key={`${field}-${index}`} points={line.join(" ")} fill="none" stroke={color} strokeWidth="2.2" />);
  });
  const structures = <IndicatorStructureOverlay item={item} bars={bars} dateIndex={dateIndex} x={x} y={y} priceTop={priceTop} />;
  const latestClose = bars.at(-1)!.close;

  return <div className="indicator-price-chart-wrap">
    <svg className="indicator-price-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${item.stock_name} 수정주가 캔들, SMA 20·60·120·200, 거래량, 구조 측정`}>
      {grid}{monthMarks}{structures}
      {bars.map((bar, index) => {
        const candleX = x(index), color = bar.close > bar.open ? "#d34b43" : bar.close < bar.open ? "#3577c8" : "#7b8790";
        const volumeHeight = bar.volume / maxVolume * (volumeBottom - volumeTop);
        return <g key={bar.time}>
          <line x1={candleX} y1={y(bar.high)} x2={candleX} y2={y(bar.low)} stroke={color} strokeWidth="1.2" />
          <rect x={candleX - candleWidth / 2} y={Math.min(y(bar.open), y(bar.close))} width={candleWidth} height={Math.max(1, Math.abs(y(bar.open) - y(bar.close)))} fill={color} />
          <rect x={candleX - candleWidth / 2} y={volumeBottom - volumeHeight} width={candleWidth} height={volumeHeight} fill={color} fillOpacity=".32" />
        </g>;
      })}
      {averageLines}
      <line x1={left} y1={y(latestClose)} x2={width - right} y2={y(latestClose)} stroke="#c94d46" strokeDasharray="3 3" />
      <line x1={left} y1={volumeBottom} x2={width - right} y2={volumeBottom} />
      <text x={left} y={height - 4}>{bars[0].time}</text><text x={width - right - 70} y={height - 4}>{bars.at(-1)!.time}</text>
      <text x="2" y={volumeTop + 8}>거래량</text>
    </svg>
    <div className="indicator-chart-legend">
      {Object.entries(averageColors).map(([field, color]) => <span key={field}><i style={{ background: color }} />{field.toUpperCase()}</span>)}
      <span>캔들 · 수정주가</span><span>거래량</span>
    </div>
  </div>;
}

function IndicatorStructureOverlay({
  item, bars, dateIndex, x, y, priceTop,
}: Readonly<{
  item: MainTop2IndicatorItem;
  bars: IndicatorChartBar[];
  dateIndex: Map<string, number>;
  x: (index: number) => number;
  y: (value: number) => number;
  priceTop: number;
}>) {
  const structures = item.snapshot?.structures ?? [];
  const minPrice = Math.min(...bars.map((bar) => bar.low));
  const maxPrice = Math.max(...bars.map((bar) => bar.high));
  return <>{structures.map((structure, index) => {
    const rawMeasurements = Array.isArray(structure.measurements) ? structure.measurements.map(record) : [];
    const measurements = new Map(rawMeasurements.filter((entry) => typeof entry.name === "string").map((entry) => [String(entry.name), entry.value]));
    if (structure.family === "horizontal") {
      const boundary = Number(measurements.get("boundary"));
      if (!Number.isFinite(boundary) || boundary < minPrice || boundary > maxPrice) return null;
      const type = measurements.get("type");
      const label = type === "prior-20-high" ? `직전 20봉 고가 ${amount(boundary)}` : type === "prior-10-low" ? `직전 10봉 저가 ${amount(boundary)}` : "수평 기준";
      const lineY = y(boundary);
      return <g key={`structure-${index}`}><line x1="62" y1={lineY} x2="990" y2={lineY} stroke="#7c6aa6" strokeDasharray="6 4" strokeWidth="1.5" /><text x="70" y={Math.max(priceTop + 12, lineY - 4)} fill="#6c568f">{label}</text></g>;
    }
    let points: [number, number][] = [];
    if (structure.family === "flag") {
      for (const point of [1, 2, 3, 4]) {
        const barIndex = dateIndex.get(String(measurements.get(`geometry.points.${point}.time`) ?? ""));
        const price = Number(measurements.get(`geometry.points.${point}.price`));
        if (barIndex === undefined || !Number.isFinite(price)) { points = []; break; }
        points.push([x(barIndex), y(price)]);
      }
    } else if (structure.family === "triangle") {
      const start = dateIndex.get(String(measurements.get("geometry.points.1.time") ?? ""));
      const end = dateIndex.get(String(structure.barTime ?? ""));
      const prices = [
        Number(measurements.get("geometry.points.1.price")), Number(measurements.get("upperPrice")),
        Number(measurements.get("lowerPrice")), Number(measurements.get("geometry.points.3.price")),
      ];
      if (start !== undefined && end !== undefined && prices.every(Number.isFinite)) {
        points = [[x(start), y(prices[0])], [x(end), y(prices[1])], [x(end), y(prices[2])], [x(start), y(prices[3])]];
      }
    }
    if (points.length !== 4) return null;
    const label = structure.family === "flag" ? "채널 측정 구간" : "삼각 측정 구간 · 관측 봉";
    return <g key={`structure-${index}`}><polygon points={points.map(([pointX, pointY]) => `${pointX},${pointY}`).join(" ")} fill="#2563eb" fillOpacity=".08" stroke="#2563eb" strokeOpacity=".75" strokeWidth="1.6" /><text x={points[0][0]} y={Math.max(priceTop + 14, points[0][1] - 7)} fill="#1d4ed8">{label}</text></g>;
  })}</>;
}

function IndicatorAuxiliaryChart({ item, bars, series }: Readonly<{ item: MainTop2IndicatorItem; bars: IndicatorChartBar[]; series: IndicatorSeries }>) {
  if (series === "hidden") return <p className="data-note">보조 지표 표시를 숨겼습니다. 가격·거래량 차트는 계속 표시됩니다.</p>;
  if (!bars.length) return <Message>선택한 지표를 표시할 봉이 없습니다.</Message>;
  const width = 1000, height = 155, left = 62, right = 10, top = 18, bottom = 126;
  const slotWidth = (width - left - right) / bars.length, x = (index: number) => left + (index + 0.5) * slotWidth;
  const title = ({ rsi14: "RSI 14", macd: "MACD 12·26·9", obv: "OBV · 누적 거래량", atr14: "ATR 14", volume: "거래량", hidden: "" })[series];
  const values = bars.flatMap((bar) => series === "macd" ? [bar.macd, bar.macdSignal, bar.macdHistogram] : [bar[series]]).filter((value): value is number => typeof value === "number");
  if (!values.length) return <Message>{title} · 계산에 필요한 봉이 부족합니다.</Message>;
  let minValue = series === "rsi14" ? 0 : Math.min(...values), maxValue = series === "rsi14" ? 100 : Math.max(...values);
  if (series === "macd") { const extent = Math.max(Math.abs(minValue), Math.abs(maxValue), 0.001); minValue = -extent; maxValue = extent; }
  if (minValue === maxValue) { minValue -= 1; maxValue += 1; }
  const y = (value: number) => top + ((maxValue - value) / (maxValue - minValue)) * (bottom - top);
  const zeroY = y(series === "macd" ? 0 : minValue);
  const grid = series === "rsi14" ? [30, 50, 70].map((value) => <g key={value}><line x1={left} y1={y(value)} x2={width - right} y2={y(value)} strokeDasharray="4 4" /><text x="8" y={y(value) + 4}>{value}</text></g>) : <line x1={left} y1={zeroY} x2={width - right} y2={zeroY} />;
  const points = (key: "rsi14" | "obv" | "atr14") => bars.map((bar, index) => typeof bar[key] === "number" ? `${x(index)},${y(bar[key]!)}` : null).filter((point): point is string => point !== null).join(" ");
  const volumeMax = Math.max(1, ...bars.map((bar) => bar.volume));
  const plot = series === "macd" ? <>
    {bars.map((bar, index) => bar.macdHistogram === null ? null : <rect key={`hist-${bar.time}`} x={x(index) - Math.max(1.2, Math.min(8, slotWidth * .62)) / 2} y={Math.min(y(bar.macdHistogram), zeroY)} width={Math.max(1.2, Math.min(8, slotWidth * .62))} height={Math.max(1, Math.abs(zeroY - y(bar.macdHistogram)))} fill={bar.macdHistogram >= 0 ? "#d34b43" : "#3577c8"} fillOpacity=".65" />)}
    <polyline points={bars.map((bar, index) => bar.macd === null ? null : `${x(index)},${y(bar.macd)}`).filter((point): point is string => point !== null).join(" ")} fill="none" stroke="#2563eb" strokeWidth="2" />
    <polyline points={bars.map((bar, index) => bar.macdSignal === null ? null : `${x(index)},${y(bar.macdSignal)}`).filter((point): point is string => point !== null).join(" ")} fill="none" stroke="#f97316" strokeWidth="2" />
  </> : series === "volume" ? bars.map((bar, index) => {
    const barHeight = bar.volume / volumeMax * (bottom - top), previous = index ? bars[index - 1].close : bar.open;
    return <rect key={bar.time} x={x(index) - Math.max(1.2, Math.min(8, slotWidth * .62)) / 2} y={bottom - barHeight} width={Math.max(1.2, Math.min(8, slotWidth * .62))} height={barHeight} fill={bar.close >= previous ? "#d34b43" : "#3577c8"} fillOpacity=".72" />;
  }) : <polyline points={points(series)} fill="none" stroke={series === "rsi14" ? "#147d78" : series === "obv" ? "#147d78" : "#7c3aed"} strokeWidth="2.4" />;
  const line = series === "macd" ? "MACD 파랑 · 시그널 주황 · 막대는 두 선의 차이" : series === "rsi14" ? "RSI 14 · 점선은 30 / 50 / 70 참고선" : title;
  return <div className="indicator-aux-chart-wrap">
    <h4>{title}</h4>
    <svg className="indicator-aux-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${item.stock_name} ${title} 보조 지표 차트`}>
      {grid}{plot}<text x={left} y={height - 6}>{bars[0].time}</text><text x={width - right - 70} y={height - 6}>{bars.at(-1)!.time}</text>
    </svg>
    <p className="data-note">{line}</p>
  </div>;
}

function IndicatorItem({ item, range, series }: Readonly<{ item: MainTop2IndicatorItem; range: number; series: IndicatorSeries }>) {
  const snapshot = item.snapshot!; const chart = item.chart!; const conditions = item.price_conditions!;
  const confirmation = item.indicator_confirmation!; const indicators = record(snapshot.indicators);
  const moving = record(indicators.movingAverages); const bollinger = record(indicators.bollinger20);
  const donchian = record(indicators.donchian20); const rsi = record(indicators.rsi14); const macd = record(indicators.macd129);
  const volume = record(indicators.volume); const obv = record(indicators.obv); const atr = record(indicators.atr14);
  const profile = record(indicators.volumeProfile12);
  const visibleBars = indicatorPriceChartBars(chart.bars, range);
  const profileBins = Array.isArray(profile.bins) ? profile.bins.map(record) : [];
  const peaks = profileBins.filter((bin) => bin.peak === true);
  const structures = snapshot.structures;

  return <article className="main-top2-indicator-item" aria-label={`${item.stock_name} 기술 참고`}>
    <header className="main-top2-indicator-heading">
      <div><p className="eyebrow">Main Top2 · 선택 종목</p><h3>{item.stock_name} ({item.stock_code})</h3></div>
      <div className="main-top2-condition-status"><span>조건 상태</span><strong>{text(item.condition_status)}</strong></div>
    </header>
    <p className="data-note main-top2-indicator-provenance">요청일 {item.requested_as_of} · 실제 봉 {text(snapshot.barAsOf)} · 출처 {text(snapshot.source)} · 조회 {compactMarketDateTime(snapshot.sourceFetchedAt) ?? "시각 자료 없음"} · 봉 확정 {stateText(snapshot.barStatus)} · 출처 기준 {text(snapshot.sourceDate)}</p>
    <section className="condition-card" aria-label="사용자 정의 가격 조건 상태">
      <div className="condition-card-heading"><h4>확인 기준과 이유</h4><span>사용자 정의 Main 조건</span></div>
      <p className="condition-explanation">{text(item.condition_explanation)}</p>
      <dl className="indicator-condition-grid">
        <div><dt>선택일 종가</dt><dd>{amount(conditions.reference_close)} · 기준봉 {text(conditions.reference_bar_date)}</dd></div>
        <div><dt>진입 확인 기준</dt><dd>직전 20봉 고가 {amount(conditions.prior_20_bar_high)} 초과 · {thresholdStateText(priceThresholdState(conditions.reference_close, conditions.prior_20_bar_high, "above"))}</dd></div>
        <div><dt>탈출 확인 기준</dt><dd>직전 10봉 저가 {amount(conditions.prior_10_bar_low)} 하회 · {thresholdStateText(priceThresholdState(conditions.reference_close, conditions.prior_10_bar_low, "below"))}</dd></div>
        <div><dt>방향 · 거래량 확인</dt><dd>{stateText(confirmation.directional_alignment_state)} · {typeof confirmation.volume_ratio20 === "number" ? `${confirmation.volume_ratio20.toFixed(2)}배` : "자료 없음"} · {stateText(confirmation.volume_confirmation_state)}</dd></div>
      </dl>
    </section>

    <div className="indicator-chart-stack">
      <IndicatorPriceChart item={item} bars={visibleBars} />
      <IndicatorAuxiliaryChart item={item} bars={visibleBars} series={series} />
    </div>

    <details className="indicator-details">
      <summary>세부 지표 수치 · 거래량 구간</summary>
      <section className="data-section" aria-label="계산 지표와 확인 상태">
        <h4>방향 지표와 보조 참고</h4>
        <div className="table-wrap"><table><thead><tr><th scope="col">항목</th><th scope="col">값</th><th scope="col">상태</th></tr></thead><tbody>
          <tr><th scope="row">SMA 20/60/120/200</th><td>{[20, 60, 120, 200].map((period) => amount(moving[`sma${period}`])).join(" / ")}</td><td>{stateText(confirmation.sma_state)}</td></tr>
          <tr><th scope="row">EMA 20/60/120/200</th><td>{[20, 60, 120, 200].map((period) => amount(moving[`ema${period}`])).join(" / ")}</td><td>{stateText(confirmation.ema_state)}</td></tr>
          <tr><th scope="row">WMA 20/60/120/200</th><td>{[20, 60, 120, 200].map((period) => amount(moving[`wma${period}`])).join(" / ")}</td><td>{stateText(confirmation.wma_state)}</td></tr>
          <tr><th scope="row">RSI 14</th><td>{typeof rsi.value === "number" ? rsi.value.toFixed(2) : "자료 없음"}</td><td>{stateText(confirmation.rsi_state)}</td></tr>
          <tr><th scope="row">MACD / Signal / Histogram</th><td>{[macd.macd, macd.signal, macd.histogram].map((value) => typeof value === "number" ? value.toFixed(3) : "자료 없음").join(" / ")}</td><td>{stateText(confirmation.macd_state)}</td></tr>
          <tr><th scope="row">Bollinger 20 · 하단/중간/상단</th><td>{[bollinger.lower, bollinger.middle, bollinger.upper].map((value) => amount(value)).join(" / ")}</td><td>{stateText(confirmation.bollinger_state)}</td></tr>
          <tr><th scope="row">Donchian 20 · 하단/중간/상단</th><td>{[donchian.lower, donchian.middle, donchian.upper].map((value) => amount(value)).join(" / ")}</td><td>{stateText(confirmation.donchian_state)}</td></tr>
          <tr><th scope="row">OBV / 5봉 변화</th><td>{[obv.value, obv.delta5].map((value) => typeof value === "number" ? new Intl.NumberFormat("ko-KR").format(value) : "자료 없음").join(" / ")}</td><td>{stateText(confirmation.obv_state)}</td></tr>
          <tr><th scope="row">거래량 비율 20</th><td>{typeof volume.ratio20 === "number" ? `${volume.ratio20.toFixed(2)}배` : "자료 없음"}</td><td>{stateText(confirmation.volume_confirmation_state)}</td></tr>
          <tr><th scope="row">ATR 14</th><td>{amount(atr.value)} · 종가 대비 {percent(confirmation.atr14_percent_of_close)}</td><td>방향 조건에는 미포함</td></tr>
        </tbody></table></div>
        <p className="data-note">각 계열 상태: {stateText(confirmation.directional_alignment_state)} · 기준봉 {text(conditions.reference_bar_date)} · ATR14와 peak 구간은 방향 조건에 포함하지 않습니다.</p>
      </section>
      <section className="data-section" aria-label="거래량 프로파일 피크 구간">
        <h4>HLC3 거래량 프로파일 · 개별 peak bin</h4>
        <p className="data-note">현재 종가 위치: {stateText(confirmation.volume_profile_state)}</p>
        {peaks.length ? <ul className="status-list">{peaks.map((bin, index) => <li key={`${String(bin.low)}-${index}`}>{amount(bin.low)} – {amount(bin.high)} · {typeof conditions.reference_close === "number" && conditions.reference_close >= Number(bin.low) && conditions.reference_close <= Number(bin.high) ? "종가가 구간 안" : "종가가 구간 밖"}</li>)}</ul> : <Message>peak bin 자료 없음</Message>}
      </section>
    </details>

    <details className="indicator-details"><summary>출처 · 이력 · 구조 측정 참고</summary>
      <p className="data-note indicator-history">가져온 일봉: Toss {typeof item.candle_count === "number" ? item.candle_count : "자료 없음"}봉 · 차트 {visibleBars.length}봉 · {typeof item.pages_fetched === "number" ? item.pages_fetched : "자료 없음"}페이지 · {indicatorHistoryStatusLabel(item.history_status)}</p>
      {structures.length ? structures.map((structure, index) => <section className="data-section" key={`${String(structure.family)}-${index}`}>
        <h4>{structureFamilyLabel(structure.family)} · {stateText(structure.status)}</h4>
        {Array.isArray(structure.measurements) ? <ul className="status-list">{structure.measurements.map((raw, rowIndex) => {
          const measurement = record(raw), name = String(measurement.name ?? "");
          return <li key={`${name}-${rowIndex}`}>{structureMeasurementLabel(measurement)}: {structureMeasurementValue(measurement.value, measurement.unit, name)}</li>;
        })}</ul> : null}
      </section>) : <Message>저장 구조 측정이 없습니다.</Message>}
    </details>
  </article>;
}

function thresholdStateText(state: "reached" | "missed" | "insufficient_data"): string {
  return state === "reached" ? "가격 기준 도달" : state === "missed" ? "가격 기준 미도달" : "판정 불가 · 자료 부족";
}

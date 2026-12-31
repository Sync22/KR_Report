"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useDailyTabs } from "./daily-tabs";
import { compactMarketDateTime } from "@/domain/market-display";
import {
  keepMarketObservations, marketIndexRetryAt, marketSummaryKeys, MARKET_SUMMARY_MODE, MARKET_SUMMARY_HEADER, readIntradayMarketSummary, selectDomesticIndex,
  type IntradayMarketSummary, type MarketObservation,
} from "@/domain/intraday-market-summary";
import { isTop2PriceSessionOpen, TOP2_PRICE_INTERVAL_MS, type Top2PriceSession } from "@/domain/top2-intraday-prices";

export const MarketSummaryRefresh = createContext(0);

function formatSigned(value: number, digits: number): string {
  return `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value).toFixed(digits)}`;
}

function observationLabel(item: MarketObservation, now: number, session: Top2PriceSession) {
  const old = item.stale || !isTop2PriceSessionOpen(session, now) || now - Date.parse(item.observedAt) >= TOP2_PRICE_INTERVAL_MS;
  if (item.basis === "retrieved") {
    return <>{old ? "이전 조회" : "조회"} <time dateTime={item.observedAt}>{compactMarketDateTime(item.observedAt)}</time>{" · 시세 시각 미제공"}</>;
  }
  return <>{old ? "이전 장중 관측 · 잠정" : "장중 잠정"} · <time dateTime={item.observedAt}>{compactMarketDateTime(item.observedAt)}</time></>;
}

function tone(value: number | null) {
  return value === null ? "market-glance-missing" : value > 0 ? "market-change-positive" : value < 0 ? "market-change-negative" : "";
}

function flowAmount(value: number) {
  if (Math.abs(value) >= 1e12) return `${formatSigned(value / 1e12, 2)}조`;
  if (Math.abs(value) >= 1e8) return `${formatSigned(value / 1e8, 2)}억`;
  return `${formatSigned(value, 0)}원`;
}

export default function IntradayMarketGlance({ date, session, initialNow, stored, savedIndices, domesticFallback, flowFallback, visiblePath }: Readonly<{
  date: string;
  session: Top2PriceSession;
  initialNow: number;
  stored: { kospi: number | null; kosdaq: number | null; foreignFlow: number | null };
  savedIndices: { date: string | null; kospi: number | null; kosdaq: number | null };
  domesticFallback: ReactNode;
  flowFallback: ReactNode;
  visiblePath?: string;
}>) {
  const { activeTab } = useDailyTabs();
  const trigger = useContext(MarketSummaryRefresh);
  const throttle = useRef({ nextAt: 0, trigger: 0, retryAt: null as number | null, usedRetryAt: 0 });
  const [summary, setSummary] = useState<IntradayMarketSummary | null>(null);
  const [now, setNow] = useState(initialNow);
  const recent = summary?.date === date ? summary : null;
  const { start, end } = session;
  const nextExpiry = Math.min(Infinity, ...marketSummaryKeys.flatMap((key) => {
    const item = recent?.[key];
    const expiry = item && !item.stale ? Date.parse(item.observedAt) + TOP2_PRICE_INTERVAL_MS : 0;
    return expiry > now ? [expiry] : [];
  }));
  const needsMarket = stored.kospi === null || stored.kosdaq === null || stored.foreignFlow === null;

  // Aging a badge must not restart the polling effect or abort a refresh.
  useEffect(() => {
    if (activeTab !== "main" || !Number.isFinite(nextExpiry)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, nextExpiry - Date.now()));
    return () => clearTimeout(timer);
  }, [activeTab, nextExpiry]);

  useEffect(() => {
    if (activeTab !== "main" || !needsMarket) return;
    const controller = new AbortController();
    const regularSession = { start, end };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending = false;
    const visible = () => document.visibilityState === "visible" &&
      ["/", `/daily/${date}/main`, ...(visiblePath ? [visiblePath] : [])].includes(window.location.pathname);
    const wake = () => {
      clearTimeout(timer);
      if (controller.signal.aborted || !visible()) return;
      const time = Date.now();
      setNow(time);
      if (time >= end) return;
      const state = throttle.current;
      const regularDue = trigger === state.trigger ? state.nextAt : 0;
      const retryDue = state.retryAt ?? Infinity;
      const due = Math.min(regularDue, retryDue);
      if (!pending && time >= Math.max(start, due)) {
        pending = true;
        if (time >= regularDue) {
          state.nextAt = time + TOP2_PRICE_INTERVAL_MS;
          state.trigger = trigger;
        } else {
          state.usedRetryAt = retryDue;
        }
        state.retryAt = null;
        void refresh();
        return;
      }
      timer = setTimeout(wake, Math.min(end, pending ? Infinity : Math.max(start, due)) - time);
    };
    const refresh = async () => {
      try {
        const response = await fetch("/api/toss-market-context?date=" + encodeURIComponent(date), {
          cache: "no-store",
          headers: { [MARKET_SUMMARY_HEADER]: MARKET_SUMMARY_MODE },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
        });
        const raw: unknown = response.ok ? await response.json() : null;
        const time = Date.now();
        if (controller.signal.aborted || !visible() || !isTop2PriceSessionOpen(regularSession, time)) return;
        const retry = marketIndexRetryAt(raw, date, time, end);
        if (retry !== null && retry > throttle.current.usedRetryAt) throttle.current.retryAt = retry;
        setSummary((prior) => keepMarketObservations(prior, readIntradayMarketSummary(raw, date, regularSession, time), date));
      } catch {
        if (!controller.signal.aborted && visible() && isTop2PriceSessionOpen(regularSession, Date.now())) {
          setSummary((prior) => keepMarketObservations(prior, null, date));
        }
      } finally {
        pending = false;
        wake();
      }
    };
    timer = setTimeout(wake, 0);
    document.addEventListener("visibilitychange", wake);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [activeTab, date, end, needsMarket, start, trigger, visiblePath]);

  const indices = ["kospi", "kosdaq"] as const;
  const indexRows = indices.map((key) => ({
    key,
    item: selectDomesticIndex(stored[key] === null ? recent?.[key] : null, savedIndices.date, savedIndices[key]),
  }));
  const showLiveIndices = indexRows.some(({ item }) => item.kind === "live");
  const flow = stored.foreignFlow === null ? recent?.foreignFlow : null;

  return <>
    {showLiveIndices ? <section className="market-glance-block" aria-labelledby="market-glance-domestic">
      <h3 id="market-glance-domestic">국내장 요약</h3>
      <dl className="market-glance-values">
        {indexRows.map(({ key, item }) => {
          const { value } = item;
          return <div key={key}>
            <dt>{key === "kospi" ? "코스피" : "코스닥"}</dt>
            <dd className={tone(value)}>{value === null ? "자료 없음" : `${formatSigned(value, 2)}%`}</dd>
          </div>;
        })}
      </dl>
      {indexRows.map(({ key, item }) => {
        return <p key={key} className="market-glance-evidence">{key === "kospi" ? "코스피" : "코스닥"}{" · "}
          {item.kind === "stored" ? <>Toss 저장값 · <time dateTime={item.date}>{item.date}</time></>
            : item.kind === "live" ? <>Toss {observationLabel(item, now, session)}</> : "당일 장중 관측 미확인"}
        </p>;
      })}
    </section> : domesticFallback}
    {flow ? <section className="market-glance-block" aria-labelledby="market-glance-flow">
      <header className="market-glance-subhead"><h3 id="market-glance-flow">수급 변화</h3><span>코스피 외국인 현물</span></header>
      <dl className="market-glance-values"><div>
        <dt>{flow.value > 0 ? "순매수" : flow.value < 0 ? "순매도" : "순매매"}</dt>
        <dd className={tone(flow.value)}>{flowAmount(flow.value)}</dd>
      </div></dl>
      <p className="market-glance-evidence">Toss {observationLabel(flow, now, session)}</p>
    </section> : flowFallback}
  </>;
}

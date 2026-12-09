"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useDailyTabs } from "@/components/client/daily-tabs";
import { compactMarketDateTime, formatMarketTurnover } from "@/domain/market-display";
import { TURNOVER_OVERLAP_INTERVAL_MS, readTurnoverOverlap } from "@/domain/turnover-overlap";
import type { Top2PriceSession } from "@/domain/top2-intraday-prices";

export default function MainTurnoverOverlap({ date, session, top2, initialNow }: {
  date: string;
  session: Top2PriceSession | null;
  top2: readonly string[];
  initialNow: number;
}) {
  const { activeTab } = useDailyTabs();
  const [data, setData] = useState<unknown>(null);
  const [failed, setFailed] = useState(false);
  const [checked, setChecked] = useState(false);
  useEffect(() => {
    if (activeTab !== "main" || !session) return;
    const { start, end } = session;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let next = start, pending = false;
    const wake = () => {
      clearTimeout(timer);
      const now = Date.now();
      if (controller.signal.aborted || document.visibilityState !== "visible" || now >= end || pending) return;
      if (now < next) {
        if (next < end) timer = setTimeout(wake, next - now);
        return;
      }
      pending = true;
      next = now + TURNOVER_OVERLAP_INTERVAL_MS;
      void fetch("/api/daily/" + encodeURIComponent(date) + "?turnover_overlap=1", {
        cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
      }).then(async response => {
        if (!response.ok) throw new Error("turnover overlap unavailable");
        const raw: unknown = await response.json();
        if (controller.signal.aborted) return;
        setData(raw); setFailed(false);
      }).catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      }).finally(() => {
        pending = false;
        if (!controller.signal.aborted) setChecked(true);
        wake();
      });
    };
    timer = setTimeout(wake, 0);
    document.addEventListener("visibilitychange", wake);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [activeTab, date, session]);

  if (!session || initialNow >= session.end) return null;
  const view = readTurnoverOverlap(data, date, top2);
  const rows = view?.items ?? [];
  const status = failed ? (view ? "이전 조회값 · 최신 조회 실패" : "조회 실패 · 다음 갱신 때 다시 확인") :
    view?.partial ? "일부 자료 또는 당일 거래 시각 미확인" :
    !checked ? (initialNow < session.start ? "정규장 개장 후 조회" : "당일 자료 확인 중") :
    !view ? "당일 리포트 또는 거래대금 자료 대기" :
    !rows.length ? "당일 리포트와 겹친 종목 없음" : null;
  return <section className="main-turnover-overlap" aria-label="거래대금 겹침 후보">
    <p className="candidate-ledger-kicker">추가 관찰 / 거래대금 겹침</p>
    <p className="data-note">당일 저장 리포트 × Naver 시장별 거래대금 상위 100 · Top2 순서 유지
      {view ? <> · 조회 <time dateTime={view.checkedAt}>{compactMarketDateTime(view.checkedAt)}</time></> : null}
    </p>
    {status ? <p className="data-note" role="status">{status}</p> : null}
    {rows.length ? <ul className="main-turnover-overlap-list">
      {rows.map(row => <li key={row.code}>
        <Link href={"/daily/" + date + "/stocks?stock=" + row.code + "&include_single=1#selected-stock"} prefetch={false}>{row.name}</Link>
        <span>{row.top2 ? "Top2 포함 · " : ""}{row.market === "KOSPI" ? "코스피" : "코스닥"} {row.rank}위 · {formatMarketTurnover(row.turnover)} · 리포트 {row.mentions}건 · {row.tradedAt ? <time dateTime={row.tradedAt}>{compactMarketDateTime(row.tradedAt)}</time> : "거래 시각 미제공"}</span>
      </li>)}
    </ul> : null}
  </section>;
}

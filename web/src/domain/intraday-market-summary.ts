import type { Top2PriceSession } from "./top2-intraday-prices.ts";

export const MARKET_SUMMARY_HEADER = "x-kr-report-market-summary";
export const MARKET_SUMMARY_MODE = "intraday-summary";
export const marketSummaryKeys = ["kospi", "kosdaq", "foreignFlow"] as const;

type Metric = (typeof marketSummaryKeys)[number];
export type MarketObservation = { value: number; observedAt: string; stale?: boolean; basis?: "retrieved" };
export type IntradayMarketSummary = { date: string; indexRetryAt?: number } & Record<Metric, MarketObservation | null>;

export function marketIndexRetryAt(raw: unknown, date: string, now: number, end: number): number | null {
  if (!raw || typeof raw !== "object") return null;
  const { date: replyDate, indexRetryAt: due } = raw as IntradayMarketSummary;
  return replyDate === date && typeof due === "number" && Number.isFinite(due) && due >= now - 5_000 && due < end ? due : null;
}

export function readIntradayMarketSummary(raw: unknown, date: string, session: Top2PriceSession, now: number): IntradayMarketSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const summary = raw as IntradayMarketSummary;
  if (summary.date !== date) return null;
  const result: IntradayMarketSummary = { date, kospi: null, kosdaq: null, foreignFlow: null };
  for (const key of marketSummaryKeys) {
    const item = summary[key];
    if (!item || !Number.isFinite(item.value) || typeof item.observedAt !== "string") continue;
    const time = Date.parse(item.observedAt);
    if (time >= session.start && time < session.end && time <= now) result[key] = item;
  }
  return result;
}

export function keepMarketObservations(previous: IntradayMarketSummary | null, incoming: IntradayMarketSummary | null, date: string): IntradayMarketSummary {
  const result: IntradayMarketSummary = { date, kospi: null, kosdaq: null, foreignFlow: null };
  for (const key of marketSummaryKeys) {
    const prior = previous?.date === date ? previous[key] : null;
    const next = incoming?.date === date ? incoming[key] : null;
    if (next && (!prior || (prior.basis === "retrieved" && next.basis !== "retrieved") ||
      Date.parse(next.observedAt) >= Date.parse(prior.observedAt))) result[key] = next;
    else if (prior) result[key] = { ...prior, stale: true };
  }
  return result;
}

export function selectDomesticIndex(observation: MarketObservation | null | undefined, savedDate: string | null, savedValue: number | null) {
  if (observation) return { kind: "live" as const, ...observation };
  if (savedDate && savedValue !== null) return { kind: "stored" as const, date: savedDate, value: savedValue };
  return { kind: "missing" as const, value: null };
}

export function missingCloseMarketLabel(
  capture: { capture_status?: string | null; missing_domains: string[] } | null,
  domain: "market_indices" | "market_flow", beforeCapture: boolean,
): string {
  if (beforeCapture) return "Toss 20:05 저장 전";
  if (capture?.capture_status === "empty" ||
      (capture?.capture_status === "partial" && capture.missing_domains.includes(domain))) return "당일 Toss 저장 누락 확인";
  if (capture?.capture_status === "failed") return "당일 Toss 저장 시도 실패";
  return "당일 Toss 저장값 미확인";
}

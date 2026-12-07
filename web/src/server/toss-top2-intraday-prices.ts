import "server-only";

import {
  isTop2PriceOld,
  isTop2PriceSessionOpen,
  TOP2_PRICE_INTERVAL_MS,
  type Top2Price,
  type Top2PriceSession,
  type Top2PriceSnapshot,
} from "../domain/top2-intraday-prices.ts";
import { isBusinessDate } from "../domain/daily.ts";
import { localDateTime } from "./market-at-a-glance.ts";
import { isTradingBusinessDay } from "./observation-summary.ts";
import { mainTossClient, type TossOpenApiClient, TossOpenApiError } from "./toss-openapi.ts";
import { readStoredContext } from "./toss-priority-quotes.ts";

// The verified calendar covers 2024–2026. The first session and CSAT open at 10:00.
// On CSAT the feature still stops at 15:30, the upper bound for automatic reads.
const LATE_OPENS = new Set(["2024-01-02", "2024-11-14", "2025-01-02", "2025-11-13", "2026-01-02", "2026-11-19"]);

export function top2PriceSession(date: string): Top2PriceSession | null {
  if (!isTradingBusinessDay(date)) return null;
  const opensAt = LATE_OPENS.has(date) ? "10:00:00" : "09:00:00";
  return { start: Date.parse(date + "T" + opensAt + "+09:00"), end: Date.parse(date + "T15:30:00+09:00") };
}

const OFFSET_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

type DailyPrices = {
  date: string;
  prices: Map<string, Top2Price>;
  status: "ok" | "unavailable";
};

function providerPrice(value: unknown): number | null {
  const price = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof price === "number" && Number.isSafeInteger(price) && price > 0 ? price : null;
}

function parsePrices(raw: unknown, fetchedAt: number, session: Top2PriceSession): Top2Price[] {
  if (!Array.isArray(raw)) return [];
  const prices = new Map<string, Top2Price>();
  const seen = new Set<string>();
  for (const row of raw) {
    if (seen.has(row.symbol)) {
      prices.delete(row.symbol);
      continue;
    }
    seen.add(row.symbol);
    const price = providerPrice(row.lastPrice);
    if (price === null || row.currency !== "KRW") continue;
    const timestamp = row.timestamp;
    let providerAsOf: string | null = null;
    if (timestamp != null) {
      if (typeof timestamp !== "string" || !OFFSET_TIMESTAMP.test(timestamp) || !isBusinessDate(timestamp.slice(0, 10))) continue;
      const time = Date.parse(timestamp);
      if (!isTop2PriceSessionOpen(session, time) || time > fetchedAt) continue;
      providerAsOf = new Date(time).toISOString();
    }
    prices.set(row.symbol, { symbol: row.symbol, price, fetchedAt: new Date(fetchedAt).toISOString(), providerAsOf, stale: false });
  }
  return [...prices.values()];
}

function retryAfter(error: unknown, now: number): number {
  if (!(error instanceof TossOpenApiError) || !error.retryAfter) return 0;
  const delay = error.retryAfter.trim();
  const retryAt = /^\d+$/.test(delay) ? now + Number(delay) * 1000 : Date.parse(delay);
  return Number.isFinite(retryAt) ? retryAt : 0;
}

export class TossTop2IntradayPricesService {
  private daily: DailyPrices | null = null;
  private nextAttemptAt = 0;
  private pending: Promise<void> | null = null;

  private readonly client: TossOpenApiClient;
  private readonly loadContext: typeof readStoredContext;
  private readonly now: () => number;

  constructor(client: TossOpenApiClient = mainTossClient(), loadContext = readStoredContext, now = Date.now) {
    this.client = client;
    this.loadContext = loadContext;
    this.now = now;
  }

  async getPrices(date: string): Promise<Top2PriceSnapshot> {
    const ineligible: Top2PriceSnapshot = { date, prices: [], status: "ineligible" };
    const session = top2PriceSession(date);
    if (!session || !this.client.configured || !isTop2PriceSessionOpen(session, this.now())) return ineligible;

    const { latestBusinessDate, symbols } = this.loadContext(date);
    if (latestBusinessDate !== date || !symbols.length) return ineligible;
    if (this.daily?.date !== date) this.daily = { date, prices: new Map(), status: "unavailable" };
    const daily = this.daily;
    const now = this.now();
    if (!isTop2PriceSessionOpen(session, now)) return ineligible;

    if (!this.pending && now >= this.nextAttemptAt) {
      this.nextAttemptAt = now + TOP2_PRICE_INTERVAL_MS;
      this.pending = this.refresh(daily, symbols, session).finally(() => { this.pending = null; });
    }
    await this.pending;
    const readAt = this.now();
    // The response can finish after the close. It must not be presented as an open-session result.
    if (!isTop2PriceSessionOpen(session, readAt)) return ineligible;
    return {
      date,
      status: daily.status,
      prices: symbols.flatMap((symbol) => {
        const price = daily.prices.get(symbol);
        return price ? [{ ...price, stale: isTop2PriceOld(price, readAt) }] : [];
      }),
    };
  }

  private async refresh(daily: DailyPrices, symbols: string[], session: Top2PriceSession): Promise<void> {
    for (const [symbol, price] of daily.prices) {
      if (symbols.includes(symbol)) daily.prices.set(symbol, { ...price, stale: true });
      else daily.prices.delete(symbol);
    }
    try {
      const assertOpen = () => {
        if (!isTop2PriceSessionOpen(session, this.now())) throw new Error("KRX session closed");
      };
      const response = await this.client.getPrices(symbols, assertOpen);
      const prices = parsePrices(response.result, this.now(), session);
      for (const price of prices) daily.prices.set(price.symbol, price);
      daily.status = prices.length ? "ok" : "unavailable";
    } catch (error) {
      daily.status = "unavailable";
      this.nextAttemptAt = Math.max(this.nextAttemptAt, retryAfter(error, this.now()));
    }
  }
}

export const tossTop2IntradayPricesService = new TossTop2IntradayPricesService();

export function currentTop2PriceSession(date: string, now: Date): Top2PriceSession | null {
  return localDateTime(now, "Asia/Seoul").date === date ? top2PriceSession(date) : null;
}

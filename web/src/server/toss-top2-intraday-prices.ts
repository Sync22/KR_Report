import "server-only";

import {
  isTop2PriceOld,
  isTop2PriceSessionOpen,
  TOP2_PRICE_INTERVAL_MS,
  type Top2InvestorFlow,
  type Top2Price,
  type Top2PriceSession,
  type Top2PriceSnapshot,
} from "../domain/top2-intraday-prices.ts";
import { isBusinessDate } from "../domain/daily.ts";
import { adjacentTradingDay, localDateTime } from "./market-at-a-glance.ts";
import { isTradingBusinessDay } from "./observation-summary.ts";
import { mainTossClient, type TossOpenApiClient, TossOpenApiError } from "./toss-openapi.ts";
import { investorTradingForDate, readStoredContext } from "./toss-priority-quotes.ts";
import { fetchNaverQuoteSnapshot } from "./priority-current-quotes.ts";
import { productionKrDay } from "./toss-recurring-kr-proof.ts";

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
  investorFlow: Map<string, Top2InvestorFlow>;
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
      if (typeof timestamp !== "string") continue;
      providerAsOf = marketTimestamp(timestamp, fetchedAt, session);
      if (!providerAsOf) continue;
    }
    prices.set(row.symbol, { symbol: row.symbol, price, fetchedAt: new Date(fetchedAt).toISOString(), providerAsOf, stale: false });
  }
  return [...prices.values()];
}

function marketTimestamp(value: string, now: number, session: Top2PriceSession): string | null {
  if (!OFFSET_TIMESTAMP.test(value) || !isBusinessDate(value.slice(0, 10))) return null;
  const time = Date.parse(value);
  return isTop2PriceSessionOpen(session, time) && time <= now ? new Date(time).toISOString() : null;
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
  private readonly fetchNaver?: typeof fetchNaverQuoteSnapshot;
  private readonly readInvestorFlow: boolean;

  constructor(
    client: TossOpenApiClient = mainTossClient(), loadContext = readStoredContext, now = Date.now,
    references: { fetchNaver?: typeof fetchNaverQuoteSnapshot; readInvestorFlow?: boolean } = {},
  ) {
    this.client = client;
    this.loadContext = loadContext;
    this.now = now;
    this.fetchNaver = references.fetchNaver;
    this.readInvestorFlow = references.readInvestorFlow === true;
  }

  async getPrices(date: string, cacheOnly = false): Promise<Top2PriceSnapshot> {
    const ineligible: Top2PriceSnapshot = { date, prices: [], status: "ineligible" };
    const session = currentTop2PriceSession(date, new Date(this.now()));
    if (!session || !this.client.configured || this.now() < session.start) return ineligible;

    const { latestBusinessDate, symbols } = this.loadContext(date);
    if (latestBusinessDate !== date || !symbols.length) return ineligible;
    if (this.daily?.date !== date) this.daily = { date, prices: new Map(), investorFlow: new Map(), status: "unavailable" };
    const daily = this.daily;
    const now = this.now();
    if (cacheOnly || now >= session.end) return this.snapshot(daily, symbols, now, now >= session.end);

    if (!this.pending && now >= this.nextAttemptAt) {
      this.nextAttemptAt = now + TOP2_PRICE_INTERVAL_MS;
      this.pending = this.refresh(daily, symbols, session).finally(() => { this.pending = null; });
    }
    await this.pending;
    const readAt = this.now();
    return this.snapshot(daily, symbols, readAt, readAt >= session.end);
  }

  private snapshot(daily: DailyPrices, symbols: string[], now: number, closed: boolean): Top2PriceSnapshot {
    return {
      date: daily.date,
      status: closed ? "closed" : daily.status,
      prices: symbols.flatMap((symbol) => {
        const price = daily.prices.get(symbol);
        return price && (!closed || price.providerAsOf) ? [{ ...price, stale: closed || isTop2PriceOld(price, now) }] : [];
      }),
      ...(daily.investorFlow.size ? { investorFlow: symbols.flatMap((symbol) => {
        const flow = daily.investorFlow.get(symbol);
        return flow ? [flow] : [];
      }) } : {}),
    };
  }

  private async refresh(daily: DailyPrices, symbols: string[], session: Top2PriceSession): Promise<void> {
    for (const [symbol, price] of daily.prices) {
      if (symbols.includes(symbol)) daily.prices.set(symbol, { ...price, stale: true });
      else daily.prices.delete(symbol);
    }
    const assertOpen = () => {
      if (!isTop2PriceSessionOpen(session, this.now())) throw new Error("KRX session closed");
    };
    let prices: Top2Price[] = [];
    let tossDenied = false;
    try {
      const response = await this.client.getPrices(symbols, assertOpen);
      assertOpen();
      prices = parsePrices(response.result, this.now(), session);
    } catch (error) {
      tossDenied = this.providerDenied(error);
    }

    // Never replace an observed time with an older timestamp or with an unverified clock.
    const remember = (price: Top2Price) => {
      const previous = daily.prices.get(price.symbol);
      if (!previous?.providerAsOf || (price.providerAsOf && price.providerAsOf >= previous.providerAsOf)) daily.prices.set(price.symbol, price);
    };
    for (const price of prices) remember(price);
    const tasks = symbols.map(async (symbol) => {
      const quote = prices.find((item) => item.symbol === symbol);
      if (!this.fetchNaver || (quote?.providerAsOf && !isTop2PriceOld(quote, this.now()))) return;
      try {
        assertOpen();
        const naver = await this.fetchNaver(symbol);
        assertOpen();
        const fetchedAt = this.now();
        const providerAsOf = naver.trade_time && marketTimestamp(naver.trade_time + "+09:00", fetchedAt, session);
        if (naver.stock_code !== symbol || !["OPEN", "장중"].includes(naver.market_status ?? "") ||
            !providerAsOf || naver.current_price === null || providerPrice(naver.current_price) === null) return;
        remember({ symbol, price: naver.current_price, fetchedAt: new Date(fetchedAt).toISOString(), providerAsOf, stale: false, source: "Naver" });
        daily.status = "ok";
      } catch { /* The last verified same-session quote remains available. */ }
    });
    daily.status = prices.length ? "ok" : "unavailable";

    if (this.readInvestorFlow && !tossDenied) {
      for (const symbol of symbols) {
        try {
          assertOpen();
          if (!await this.client.hasExistingToken()) break;
          const response = await this.client.getPriorityInvestorTrading(symbol, daily.date, assertOpen);
          assertOpen();
          const item = investorTradingForDate(response.result, daily.date, symbol);
          const updatedAt = item && marketTimestamp(item.updated_at, this.now(), session);
          if (!item || !updatedAt || (item.foreigner_net_buy_volume === null && item.institution_net_buy_volume === null)) continue;
          if (updatedAt >= (daily.investorFlow.get(symbol)?.updatedAt ?? "")) {
            daily.investorFlow.set(symbol, {
              symbol, updatedAt, foreigner: item.foreigner_net_buy_volume, institution: item.institution_net_buy_volume,
            });
          }
        } catch (error) {
          if (this.providerDenied(error) || !isTop2PriceSessionOpen(session, this.now())) break;
        }
      }
    }
    await Promise.all(tasks);
  }

  private providerDenied(error: unknown): boolean {
    this.nextAttemptAt = Math.max(this.nextAttemptAt, retryAfter(error, this.now()));
    return error instanceof TossOpenApiError && [401, 403, 429].includes(error.statusCode ?? 0);
  }
}

export const tossTop2IntradayPricesService = new TossTop2IntradayPricesService(mainTossClient(), readStoredContext, Date.now, {
  fetchNaver: fetchNaverQuoteSnapshot,
  readInvestorFlow: true,
});

function recurringCurrentDayRequired(date: string): boolean {
  return date >= "2026-12-29" && process.env.NODE_ENV === "production" && process.env.COMPUTERNAME?.toUpperCase() === "UNCONFIGURED_OPERATOR";
}

export function currentTop2PreviousTradingDay(date: string, now: Date): string | null {
  if (localDateTime(now, "Asia/Seoul").date !== date) return null;
  if (recurringCurrentDayRequired(date)) {
    const proof = productionKrDay(now.getTime(), date);
    return proof?.state === "VERIFIED_TRADING_DAY" ? proof.previousTradingDay : null;
  }
  return adjacentTradingDay(date, -1);
}

export function currentTop2PriceSession(date: string, now: Date): Top2PriceSession | null {
  if (localDateTime(now, "Asia/Seoul").date !== date) return null;
  // The recurring owner, not the old year-bounded display calendar, determines
  // today's operating window on MING. Never fall back to guessed hours when
  // recurring proof is missing/closed/conflicting or approval is not active.
  if (recurringCurrentDayRequired(date)) {
    const proof = productionKrDay(now.getTime(), date);
    if (!proof || proof.state !== "VERIFIED_TRADING_DAY" || proof.openAt === null || proof.closeAt === null) return null;
    const end = Math.min(proof.closeAt, Date.parse(date + "T15:30:00+09:00"));
    return proof.openAt < end ? { start: proof.openAt, end } : null;
  }
  return top2PriceSession(date);
}

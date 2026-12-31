import "server-only";

import type { DatabaseSync } from "node:sqlite";

import { isBusinessDate } from "../domain/daily.ts";
import { keepMarketObservations, marketSummaryKeys, type IntradayMarketSummary, type MarketObservation } from "../domain/intraday-market-summary.ts";
import { isTop2PriceSessionOpen } from "../domain/top2-intraday-prices.ts";
import { currentTop2PriceSession, currentTop2PreviousTradingDay } from "./toss-top2-intraday-prices.ts";
import { buildCandidateEvidenceSnapshotFromDatabase } from "./candidate-evidence.ts";
import { withReadOnlyDatabase } from "./sqlite.ts";
import {
  TossOpenApiClient,
  TossOpenApiError,
  mainTossClient,
  type TossOpenApiConfig,
  type TossReadonlyResponse,
} from "./toss-openapi.ts";

type StoredContext = { latestBusinessDate: string | null; symbols: string[] };
type Payload = Record<string, unknown>;
type ServiceResult = { status: number; payload: Payload };
type CacheEntry = { savedAt: number; payload: Payload };
type Market = "KOSPI" | "KOSDAQ";

const marketDayInSeoul = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" });

type SummaryDay = {
  date: string;
  nextAttempt: number;
  baselines: Partial<Record<Market, unknown>>;
  summary: IntradayMarketSummary | null;
  pending: Promise<void> | null;
  indexRetry: { due: number; at: number; markets: Market[] } | null;
};

const CACHE_TTL_SECONDS = 30;
const STALE_TTL_SECONDS = 300;
const INDEX_RETRY_SECONDS = 60;
const MARKET_ORDER: Market[] = ["KOSPI", "KOSDAQ"];
const INDEX_KEYS = { KOSPI: "kospi", KOSDAQ: "kosdaq" } as const;
const MARKET_ENDPOINTS = [
  ["KOSPI", "market-indicator-kospi-daily-candles"],
  ["KOSDAQ", "market-indicator-kosdaq-daily-candles"],
] as const;
const INVESTOR_ENDPOINTS = [
  ["KOSPI", "market-investor-kospi"],
  ["KOSDAQ", "market-investor-kosdaq"],
] as const;

function readStoredContext(database: DatabaseSync, date: string): StoredContext {
  const row = database.prepare(`
    SELECT MAX(business_date) AS business_date
    FROM (
      SELECT business_date FROM reports
      UNION ALL
      SELECT business_date FROM daily_stock_summaries
    )
  `).get() as { business_date: unknown } | undefined;
  const latestBusinessDate = row?.business_date === null || row?.business_date === undefined
    ? null
    : typeof row.business_date === "string" && isBusinessDate(row.business_date) ? row.business_date : "invalid";
  if (latestBusinessDate === "invalid") throw new Error("Stored latest business date is invalid");
  if (latestBusinessDate !== date) return { latestBusinessDate, symbols: [] };

  const snapshot = buildCandidateEvidenceSnapshotFromDatabase(database, date, 2);
  const symbols = [...new Set(snapshot.rows
    .filter((candidate) => candidate.selected)
    .map((candidate) => candidate.stock_code.trim())
    .filter((symbol) => /^\d{6}$/.test(symbol)))].slice(0, 2);
  return { latestBusinessDate, symbols };
}

function readStoredContextSnapshot(date: string): StoredContext {
  return withReadOnlyDatabase((database) => {
    database.exec("BEGIN");
    try {
      return readStoredContext(database, date);
    } finally {
      database.exec("ROLLBACK");
    }
  });
}

function pythonString(value: unknown): string {
  if (value === null) return "None";
  if (value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  return String(value);
}

function truthyText(value: unknown): string {
  return value ? pythonString(value).trim() : "";
}

function providerNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const raw = pythonString(value);
  if (!raw.trim()) return null;
  const result = Number(raw);
  return Number.isFinite(result) ? result : null;
}

function object(value: unknown): Payload | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Payload : null;
}

function projectInvestorRecord(value: unknown): Payload | null {
  const record = object(value);
  if (!record) return null;
  const result: Payload = {};
  for (const key of ["date", "updatedAt"]) if (Object.hasOwn(record, key)) result[key] = record[key];
  for (const key of ["individual", "foreigner", "institution", "otherCorporation"]) {
    const amount = object(record[key]);
    if (!amount) continue;
    const projected: Payload = {};
    for (const field of ["buyAmount", "sellAmount"]) if (Object.hasOwn(amount, field)) projected[field] = amount[field];
    result[key] = projected;
  }
  return result;
}

function projectMarketPriceChanges(marketPrices: unknown, candleResults: Record<Market, unknown>, referenceDate: string): Payload {
  const priceBySymbol = new Map<string, unknown>();
  if (Array.isArray(marketPrices)) {
    for (const value of marketPrices) {
      const item = object(value);
      const symbol = item ? truthyText(item.symbol) : "";
      if (symbol) priceBySymbol.set(symbol, item?.lastPrice);
    }
  }
  const changes: Payload = {};
  for (const market of MARKET_ORDER) {
    const page = object(candleResults[market]);
    const candles = Array.isArray(page?.candles) ? page.candles : [];
    const prior = candles
      .map(object)
      .filter((item): item is Payload => !!item && typeof item.timestamp === "string" && item.timestamp.slice(0, 10) < referenceDate)
      .sort((a, b) => String(a.timestamp) > String(b.timestamp) ? -1 : String(a.timestamp) < String(b.timestamp) ? 1 : 0)[0];
    if (!prior) continue;
    const close = providerNumber(prior.closePrice);
    const price = providerNumber(priceBySymbol.get(market));
    if (close === null || price === null || close <= 0) continue;
    changes[market] = {
      base_date: String(prior.timestamp).slice(0, 10),
      base_close: pythonString(prior.closePrice),
      change_rate: (price - close) / close,
    };
  }
  return changes;
}

const OFFSET_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function projectCachedMarketSummary(payload: Payload, date: string, now: Date): IntradayMarketSummary | null {
  const session = currentTop2PriceSession(date, now);
  const end = now.getTime();
  if (!session || end < session.start || end >= session.end || payload.reference_date !== date || payload.live_fetch !== true) return null;
  const timestamp = (value: unknown) => typeof value === "string" && OFFSET_TIMESTAMP.test(value) && isBusinessDate(value.slice(0, 10))
    ? Date.parse(value) : NaN;
  const fetched = timestamp(payload.fetched_at);
  if (fetched < session.start || !(fetched <= end)) return null;
  const observation = (value: number, at: unknown): MarketObservation | null => {
    const time = timestamp(at);
    return time >= session.start && time <= fetched ? { value, observedAt: new Date(time).toISOString() } : null;
  };

  const priorSession = currentTop2PreviousTradingDay(date, now);
  const prices = Array.isArray(payload.market_prices) ? payload.market_prices.map(object) : [];
  const changes = object(payload.market_price_changes);
  const index = (market: Market) => {
    const rows = prices.filter((row) => row?.symbol === market);
    const change = object(changes?.[market]);
    const rate = change?.change_rate;
    const price = providerNumber(rows[0]?.lastPrice);
    return rows.length === 1 && price !== null && price > 0 && priorSession && change?.base_date === priorSession &&
      typeof rate === "number" && Number.isFinite(rate * 100) ? observation(rate * 100, rows[0]?.timestamp) : null;
  };

  const flow = object(object(payload.investor_flow)?.KOSPI);
  const foreigner = object(flow?.foreigner);
  const buy = providerNumber(foreigner?.buyAmount);
  const sell = providerNumber(foreigner?.sellAmount);
  const foreignFlow = flow?.date === date && buy !== null && sell !== null &&
    Number.isSafeInteger(buy) && Number.isSafeInteger(sell) && buy >= 0 && sell >= 0
    ? observation(buy - sell, flow.updatedAt) : null;
  return { date, kospi: index("KOSPI"), kosdaq: index("KOSDAQ"), foreignFlow };
}

function rateLimitEntry(response: TossReadonlyResponse): Record<string, string> {
  return response.rateLimit;
}

function wrapPayload(payload: Payload, latestBusinessDate: string | null): ServiceResult {
  return {
    status: 200,
    payload: {
      surface: "web-view-toss-market-context",
      read_only: true,
      writes_db: false,
      sends_telegram: false,
      registers_scheduler: false,
      affects_ordering: false,
      ...payload,
      latest_business_date: latestBusinessDate,
      derived_from: "web_view_candidate_evidence_top_2",
    },
  };
}

function unavailablePayload(date: string, configured: boolean): Payload {
  return {
    surface: "toss-market-context",
    configured,
    live_fetch: false,
    reference_date: date,
    rankings: [],
    market_prices: [],
    priority_overlap_symbols: [],
    investor_flow: { KOSPI: null, KOSDAQ: null },
    reason: "upstream_unavailable",
  };
}

function latestDateConflict(latestBusinessDate: string | null, configured: boolean): ServiceResult {
  return {
    status: 409,
    payload: {
      surface: "web-view-toss-market-context",
      read_only: true,
      configured,
      live_fetch: false,
      writes_db: false,
      sends_telegram: false,
      registers_scheduler: false,
      affects_ordering: false,
      reference_date: null,
      rankings: [],
      market_prices: [],
      priority_overlap_symbols: [],
      investor_flow: { KOSPI: null, KOSDAQ: null },
      latest_business_date: latestBusinessDate,
      reason: latestBusinessDate === null ? "latest_business_date_unavailable" : "latest_business_date_only",
    },
  };
}

function failedDatabaseRead(configured: boolean): ServiceResult {
  return {
    status: 502,
    payload: {
      surface: "web-view-toss-market-context",
      read_only: true,
      configured,
      live_fetch: false,
      writes_db: false,
      sends_telegram: false,
      registers_scheduler: false,
      affects_ordering: false,
      reference_date: null,
      rankings: [],
      market_prices: [],
      priority_overlap_symbols: [],
      investor_flow: { KOSPI: null, KOSDAQ: null },
      reason: "upstream_unavailable",
    },
  };
}

async function waitForSharedRequest<T>(request: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<T>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Toss market-context request timed out")), timeoutMs); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class TossMarketContextService {
  private readonly client: TossOpenApiClient;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<CacheEntry>>();
  private readonly loadContext: (date: string) => StoredContext;
  private readonly clock: () => number;
  private readonly wallClock: () => Date;
  private summaryDay: SummaryDay | null = null;

  constructor(options: {
    config?: TossOpenApiConfig;
    fetchImpl?: typeof fetch;
    loadContext?: (date: string) => StoredContext;
    clock?: () => number;
    wallClock?: () => Date;
    client?: TossOpenApiClient;
  } = {}) {
    this.client = options.client ?? (options.config || options.fetchImpl
      ? new TossOpenApiClient(options.config, options.fetchImpl) : mainTossClient());
    this.loadContext = options.loadContext ?? readStoredContextSnapshot;
    this.clock = options.clock ?? (() => performance.now() / 1000);
    this.wallClock = options.wallClock ?? (() => new Date());
  }

  getCachedMarketSummary(date: string, now = new Date()): IntradayMarketSummary | null {
    const checkout = this.clock();
    let latest: CacheEntry | undefined;
    for (const [key, entry] of this.cache) {
      if (key.startsWith(date + ":") && checkout - entry.savedAt <= STALE_TTL_SECONDS &&
          (!latest || entry.savedAt > latest.savedAt)) latest = entry;
    }
    return latest ? projectCachedMarketSummary(latest.payload, date, now) : null;
  }

  async getIntradaySummary(date: string): Promise<IntradayMarketSummary | null> {
    const now = this.wallClock();
    const session = currentTop2PriceSession(date, now);
    if (!this.client.configured || !session || !isTop2PriceSessionOpen(session, now.getTime())) return null;
    const assertOpen = () => {
      if (!isTop2PriceSessionOpen(session, this.wallClock().getTime())) throw new Error("KRX session closed");
    };
    if (this.summaryDay?.date !== date) {
      this.summaryDay = { date, nextAttempt: 0, baselines: {}, summary: null, pending: null, indexRetry: null };
    }
    const daily = this.summaryDay;
    const manual = this.getCachedMarketSummary(date, now);
    const manualFresh = marketSummaryKeys.every((key) => {
      const item = manual?.[key];
      return item && now.getTime() - Date.parse(item.observedAt) < STALE_TTL_SECONDS * 1000;
    });
    if (manualFresh) daily.indexRetry = null;
    if (!daily.pending && !manualFresh) {
      const tick = this.clock();
      const regularDue = tick >= daily.nextAttempt;
      const retry = daily.indexRetry;
      if (regularDue || (retry && tick >= retry.due)) {
        daily.indexRetry = null; // Consume once, before concurrent tabs can join.
        daily.pending = this.refreshIntradaySummary(daily, assertOpen, session.end, regularDue ? undefined : retry?.markets)
          .finally(() => { daily.pending = null; });
      }
    }
    await daily.pending;
    if (!isTop2PriceSessionOpen(session, this.wallClock().getTime())) return null;
    const result = daily.summary ? { ...daily.summary } : manual ? { ...manual } : null;
    if (result && manual && daily.summary) {
      for (const key of marketSummaryKeys) {
        const old = result[key];
        const item = manual[key];
        if (item && (!old || old.basis === "retrieved" || Date.parse(item.observedAt) >= Date.parse(old.observedAt))) result[key] = item;
      }
    }
    if (result && daily.indexRetry && daily.indexRetry.at < session.end) result.indexRetryAt = daily.indexRetry.at;
    return result;
  }

  private async refreshIntradaySummary(daily: SummaryDay, assertOpen: () => void, sessionEnd: number, retryMarkets?: readonly Market[]): Promise<void> {
    const started = this.clock();
    const startedAt = this.wallClock().getTime();
    const markets = retryMarkets ?? MARKET_ORDER;
    if (!retryMarkets) daily.nextAttempt = started + STALE_TTL_SECONDS;
    try {

      if (this.loadContext(daily.date).latestBusinessDate !== daily.date) {
        if (!retryMarkets) {
          daily.nextAttempt = started + INDEX_RETRY_SECONDS;
          daily.summary = null;
        }
        return;
      }
      if (!await this.client.hasExistingToken()) {
        // Only the regular current-day cycle may start the shared session.
        // The one-minute index retry remains borrow-only.
        if (retryMarkets || !await this.client.ensureMarketSummarySession(assertOpen)) return;
      }
      let stopped = false;
      const failures: string[] = [];
      const read = async (stage: string, fetchMetric: () => Promise<TossReadonlyResponse>) => {
        if (stopped) return null;
        try {
          assertOpen();
          return (await fetchMetric()).result;
        } catch (error) {
          const status = error instanceof TossOpenApiError ? error.statusCode : undefined;
          failures.push(stage + ':' + (status ?? 'unavailable'));
          if (error instanceof TossOpenApiError && [401, 403, 429].includes(error.statusCode ?? 0)) {
            stopped = true;
            const seconds = Number(error.retryAfter);
            const retry = Number.isFinite(seconds) ? seconds : (Date.parse(error.retryAfter ?? "") - this.wallClock().getTime()) / 1000;
            if (Number.isFinite(retry)) daily.nextAttempt = Math.max(daily.nextAttempt, this.clock() + retry);
          }
          return null;
        }
      };
      const flow = retryMarkets ? null : object(await read("flow", () => this.client.getMarketInvestorTrading("KOSPI", daily.date, assertOpen)));
      const prior = currentTop2PreviousTradingDay(daily.date, this.wallClock());
      const prices: Payload[] = [];
      for (const market of markets) {
        if (!prior) break;
        if (!daily.baselines[market]) {
          const dailyPage = object(await read(market + ":daily", () => this.client.getMarketIndicatorCandles(market, assertOpen)));
          const candles = Array.isArray(dailyPage?.candles) ? dailyPage.candles.map(object) : [];
          const previous = candles.find((row) => {
            const at = row?.timestamp;
            return typeof at === "string" && OFFSET_TIMESTAMP.test(at) && Number.isFinite(Date.parse(at)) &&
              marketDayInSeoul.format(new Date(at)) === prior;
          });
          if (previous && (providerNumber(previous.closePrice) ?? 0) > 0) {
            daily.baselines[market] = { candles: [{ ...previous, timestamp: prior }] };
          }
        }
        if (!daily.baselines[market]) {
          failures.push(market + ":previous-close-missing");
          continue;
        }
        // The current-price endpoint can return no provider time; use the actual
        // latest one-minute candle close, never the request clock as a quote time.
        const minute = object(await read(market + ":minute", () => this.client.getMarketIndicatorCandles(market, assertOpen, "1m")));
        const bar = Array.isArray(minute?.candles) ? object(minute.candles[0]) : null;
        if (bar) prices.push({ symbol: market, lastPrice: bar.closePrice, timestamp: bar.timestamp });
      }
      assertOpen();
      const now = this.wallClock();
      const result = projectCachedMarketSummary({
        reference_date: daily.date, live_fetch: true, fetched_at: now.toISOString(),
        market_prices: prices,
        market_price_changes: projectMarketPriceChanges(prices, {
          KOSPI: daily.baselines.KOSPI, KOSDAQ: daily.baselines.KOSDAQ,
        }, daily.date),
        investor_flow: { KOSPI: Array.isArray(flow?.records) ? flow.records.find((row) => object(row)?.date === daily.date) : null },
      }, daily.date, now);
      const fallbackMarkets = markets.filter((market) => !result?.[INDEX_KEYS[market]]);
      if (result && fallbackMarkets.length) {
        const currentPrices = await read("index-prices", () => this.client.getMarketIndicatorPrices(assertOpen, retryMarkets ? fallbackMarkets : MARKET_ORDER));
        assertOpen();
        if (Array.isArray(currentPrices)) {
          const fetched = this.wallClock();
          for (const market of fallbackMarkets) {
            const key = INDEX_KEYS[market];
            const rows = currentPrices.map(object).filter((row) => row?.symbol === market);
            if (rows.length !== 1) continue;
            const timestamp = rows[0]?.timestamp;
            const missingTime = timestamp === null || timestamp === undefined;
            const quote = { ...rows[0], timestamp: missingTime ? fetched.toISOString() : timestamp };
            const observed = projectCachedMarketSummary({
              reference_date: daily.date, live_fetch: true, fetched_at: fetched.toISOString(),
              market_prices: [quote],
              market_price_changes: projectMarketPriceChanges([quote], {
                KOSPI: daily.baselines.KOSPI, KOSDAQ: daily.baselines.KOSDAQ,
              }, daily.date),
            }, daily.date, fetched)?.[key];
            // This clock tracks the age of the retrieval, not when Toss measured the quote.
            if (observed) result[key] = missingTime ? { ...observed, basis: "retrieved" } : observed;
          }
        }
      }
      const missing = markets.filter((market) => {
        const key = INDEX_KEYS[market];
        const next = result?.[key];
        const prior = daily.summary?.[key];
        const newer = next && !next.stale && now.getTime() - Date.parse(next.observedAt) < STALE_TTL_SECONDS * 1000 &&
          (!prior || Date.parse(next.observedAt) > Date.parse(prior.observedAt) ||
          (prior.basis === "retrieved" && next.basis !== "retrieved" &&
           now.getTime() - Date.parse(next.observedAt) < STALE_TTL_SECONDS * 1000));
        // Do not convert an unchanged/older candle into a fresh observation.
        if (!newer) {
          failures.push(market + (next ? ":previous-observation" : ":no-qualified-index"));
          if (result) result[key] = null;
        }
        return !newer;
      });
      const merged = keepMarketObservations(daily.summary, result, daily.date);
      if (retryMarkets) {
        const keys = new Set(retryMarkets.map((market) => INDEX_KEYS[market]));
        for (const key of marketSummaryKeys) {
          if (key === "foreignFlow" || !keys.has(key)) merged[key] = daily.summary?.[key] ?? null;
        }
      } else if (missing.length && !stopped && startedAt + INDEX_RETRY_SECONDS * 1000 < sessionEnd) {
        daily.indexRetry = { due: started + INDEX_RETRY_SECONDS, at: startedAt + INDEX_RETRY_SECONDS * 1000, markets: missing };
      }
      daily.summary = merged;
      if (missing.length || retryMarkets) {
        console.info("[toss-index-refresh]", JSON.stringify({
          date: daily.date, phase: retryMarkets ? "retry" : "regular", missing, failures, retryScheduled: Boolean(daily.indexRetry),
        }));
      }
    } catch {
      if (!retryMarkets) daily.summary = keepMarketObservations(daily.summary, null, daily.date);
    }
  }

  async getMarketContext(date: string): Promise<ServiceResult> {
    let stored: StoredContext;
    try {
      stored = this.loadContext(date);
    } catch {
      return failedDatabaseRead(this.client.configured);
    }
    if (!stored.latestBusinessDate || stored.latestBusinessDate !== date) {
      return latestDateConflict(stored.latestBusinessDate, this.client.configured);
    }
    const symbols = [...new Set(stored.symbols.map((symbol) => symbol.trim()).filter((symbol) => /^\d{6}$/.test(symbol)))].slice(0, 2);
    if (!this.client.configured) {
      return wrapPayload({
        surface: "toss-market-context",
        read_only: true,
        configured: false,
        live_fetch: false,
        writes_db: false,
        sends_telegram: false,
        registers_scheduler: false,
        affects_ordering: false,
        reference_date: date,
        ranked_at: null,
        rankings: [],
        market_prices: [],
        priority_overlap_symbols: [],
        investor_flow: { KOSPI: null, KOSDAQ: null },
        priority_symbols: symbols,
        cache: "disabled",
        reason: "not_configured",
      }, stored.latestBusinessDate);
    }

    const cacheKey = `${date}:${symbols.join(",")}`;
    const now = this.clock();
    const cached = this.cache.get(cacheKey);
    if (cached && now - cached.savedAt <= CACHE_TTL_SECONDS) {
      return wrapPayload({ ...cached.payload, cache: "hit" }, stored.latestBusinessDate);
    }
    const sharedRequest = this.inflight.get(cacheKey);
    if (sharedRequest) {
      try {
        const shared = await waitForSharedRequest(sharedRequest, Math.max(this.client.config.timeoutSeconds * 4 + 1, 1) * 1000);
        const age = this.clock() - shared.savedAt;
        if (age <= CACHE_TTL_SECONDS) return wrapPayload({ ...shared.payload, cache: "shared" }, stored.latestBusinessDate);
        if (age <= STALE_TTL_SECONDS) return wrapPayload({ ...shared.payload, cache: "stale", stale_reason: "upstream_unavailable" }, stored.latestBusinessDate);
      } catch {
        if (cached && this.clock() - cached.savedAt <= STALE_TTL_SECONDS) {
          return wrapPayload({ ...cached.payload, cache: "stale", stale_reason: "upstream_unavailable" }, stored.latestBusinessDate);
        }
        return wrapPayload(unavailablePayload(date, this.client.configured), stored.latestBusinessDate);
      }
      return wrapPayload(unavailablePayload(date, this.client.configured), stored.latestBusinessDate);
    }

    const request = this.fetchLive(date, symbols);
    this.inflight.set(cacheKey, request);
    try {
      const fresh = await request;
      this.cache.set(cacheKey, fresh);
      return wrapPayload(fresh.payload, stored.latestBusinessDate);
    } catch {
      const previous = this.cache.get(cacheKey);
      if (previous && this.clock() - previous.savedAt <= STALE_TTL_SECONDS) {
        return wrapPayload({ ...previous.payload, cache: "stale", stale_reason: "upstream_unavailable" }, stored.latestBusinessDate);
      }
      return wrapPayload(unavailablePayload(date, this.client.configured), stored.latestBusinessDate);
    } finally {
      if (this.inflight.get(cacheKey) === request) this.inflight.delete(cacheKey);
    }
  }

  private async fetchLive(date: string, prioritySymbols: string[]): Promise<CacheEntry> {
    const started = this.clock();
    const rankingResponse = await this.client.getMarketRankings();
    const pricesResponse = await this.client.getMarketIndicatorPrices();
    const candleResults: Record<Market, unknown> = { KOSPI: {}, KOSDAQ: {} };
    const investorFlow: Record<Market, Payload | null> = { KOSPI: null, KOSDAQ: null };
    const rateLimit: Record<string, Record<string, string>> = {
      "ranking-kr-top20": rateLimitEntry(rankingResponse),
      "market-indicator-prices": rateLimitEntry(pricesResponse),
    };
    for (const [market, endpoint] of MARKET_ENDPOINTS) {
      const response = await this.client.getMarketIndicatorCandles(market);
      candleResults[market] = response.result;
      rateLimit[endpoint] = rateLimitEntry(response);
    }
    for (const [market, endpoint] of INVESTOR_ENDPOINTS) {
      const response = await this.client.getMarketInvestorTrading(market, date);
      const result = object(response.result);
      const records = Array.isArray(result?.records) ? result.records : [];
      const record = records.map(object).find((item) => item?.date === date);
      investorFlow[market] = projectInvestorRecord(record);
      rateLimit[endpoint] = rateLimitEntry(response);
    }

    const rankingResult = object(rankingResponse.result) ?? {};
    const rankings = Array.isArray(rankingResult.rankings) ? rankingResult.rankings : [];
    const rankingSymbols = rankings
      .map(object)
      .filter((item): item is Payload => !!item)
      .map((item) => truthyText(item.symbol))
      .filter(Boolean);
    let stockNames: Record<string, string> = {};
    let stockMarkets: Record<string, string> = {};
    let stockSecurityTypes: Record<string, string> = {};
    let etfSymbols: string[] = [];
    let stockMetadataAvailable = !rankingSymbols.length;
    let stockMetadataReason: string | null = null;
    if (rankingSymbols.length) {
      try {
        const stockResponse = await this.client.getMarketRankingStocks(rankingSymbols);
        rateLimit["market-ranking-stocks"] = rateLimitEntry(stockResponse);
        const rows = Array.isArray(stockResponse.result) ? stockResponse.result.map(object).filter((item): item is Payload => !!item) : [];
        stockNames = Object.fromEntries(rows
          .map((item) => [truthyText(item.symbol), truthyText(item.name)])
          .filter(([symbol, name]) => !!symbol && !!name));
        stockMarkets = Object.fromEntries(rows
          .map((item) => [truthyText(item.symbol), truthyText(item.market)])
          .filter(([symbol]) => !!symbol));
        stockSecurityTypes = Object.fromEntries(rows
          .map((item) => [truthyText(item.symbol), truthyText(item.securityType)])
          .filter(([symbol]) => !!symbol));
        etfSymbols = rows
          .filter((item) => truthyText(item.symbol) && truthyText(item.securityType).toUpperCase() === "ETF")
          .map((item) => truthyText(item.symbol));
        stockMetadataAvailable = Object.keys(stockNames).length === rankingSymbols.length &&
          Object.keys(stockSecurityTypes).length === rankingSymbols.length;
        if (!stockMetadataAvailable) stockMetadataReason = "partial_stock_metadata";
      } catch (error) {
        if (!(error instanceof TossOpenApiError)) throw error;
        stockMetadataReason = "stock_metadata_unavailable";
      }
    }
    const rankedSymbols = new Set(rankings
      .map(object)
      .filter((item): item is Payload => !!item)
      .map((item) => truthyText(item.symbol))
      .filter(Boolean));
    const marketPrices = Array.isArray(pricesResponse.result) ? pricesResponse.result : [];
    const payload: Payload = {
      surface: "toss-market-context",
      read_only: true,
      configured: true,
      live_fetch: true,
      writes_db: false,
      sends_telegram: false,
      registers_scheduler: false,
      affects_ordering: false,
      reference_date: date,
      ranked_at: rankingResult.rankedAt ?? null,
      rankings,
      stock_names: stockNames,
      stock_markets: stockMarkets,
      stock_security_types: stockSecurityTypes,
      etf_symbols: etfSymbols,
      stock_metadata_available: stockMetadataAvailable,
      stock_metadata_reason: stockMetadataReason,
      market_prices: marketPrices,
      market_price_changes: projectMarketPriceChanges(marketPrices, candleResults, date),
      priority_overlap_symbols: prioritySymbols.filter((symbol) => rankedSymbols.has(symbol)),
      investor_flow: investorFlow,
      fetched_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      latency_ms: Math.round((this.clock() - started) * 1000 * 10) / 10,
      rate_limit: rateLimit,
      cache: "miss",
    };
    return { savedAt: this.clock(), payload };
  }
}

export const tossMarketContextService = new TossMarketContextService();

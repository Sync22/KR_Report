import "server-only";

import type { TossOpenApiClient, TossReadonlyResponse } from "./toss-openapi.ts";

type Market = "KOSPI" | "KOSDAQ";
type UniverseMarket = Market | "KR_ETC";
type FinalClient = Pick<TossOpenApiClient,
  | "hasExistingToken" | "getSectorCalendar" | "getMarketRankings" | "getMarketRankingStocks"
  | "getMarketIndicatorPrices" | "getMarketIndicatorCandles" | "getMarketInvestorTrading"
  | "getPrices" | "getPriorityInvestorTrading"
> & { getFinalStockUniverse(market: UniverseMarket): Promise<TossReadonlyResponse> };

export type FinalPacket = {
  date: string;
  symbols: string[];
  state: "COLLECTED" | "PARTIAL" | "NO_SESSION" | "HOLIDAY" | "INVALID_CALENDAR" | "OUTSIDE_WINDOW" |
    "UNAUTHORIZED" | "FORBIDDEN" | "RATE_LIMITED" | "FAILED";
  responses: Record<string, { receivedAt: string; result: unknown }>;
  errors: Record<string, string>;
  retryAfterSeconds?: number;
};

export type FinalReceiptEvent = {
  schemaVersion: 1;
  date: string;
  key: string;
  sequence: number;
  requestAttempt: number;
  requestedAt: string;
  at: string;
  event: "response" | "error";
  request: string;
  market: string | null;
  units: string[];
  symbols: string[];
  providerTime: {
    state: "PRESENT" | "UNREPORTED" | "INVALID" | "MIXED" | "NO_RESPONSE";
    values: Array<{ path: string; value: string }>;
  };
  result?: unknown;
  errorCode?: string;
  httpStatus?: number;
  state?: FinalPacket["state"];
  retryAfterSeconds?: number;
};

export type FinalCollectOptions = {
  onReceipt?: (event: FinalReceiptEvent) => void | Promise<void>;
  resume?: {
    state?: FinalPacket["state"];
    responses: Partial<FinalPacket["responses"]>;
    errors: FinalPacket["errors"];
    retryKeys: string[];
  };
};

type FinalRequestMeta = { request: string; market: string | null; units: string[]; symbols: string[] };

const markets: readonly Market[] = ["KOSPI", "KOSDAQ"];
const universeMarkets: readonly UniverseMarket[] = ["KOSPI", "KOSDAQ", "KR_ETC"];
const MAX_RETRY_DELAY_MS = 30_000;
const kstDate = (at: number) => new Date(at + 9 * 60 * 60_000).toISOString().slice(0, 10);
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isDate = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value + "T00:00:00Z").toISOString().slice(0, 10) === value;
const isTime = (value: unknown): value is string => typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));
const number = (value: unknown) => {
  const result = typeof value === "number" ? value : typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
  return Number.isFinite(result) ? result : NaN;
};
const sourceDate = (value: unknown) => {
  if (isDate(value)) return value;
  if (!isTime(value)) return null;
  return kstDate(Date.parse(value));
};
function providerTimes(result: unknown): FinalReceiptEvent["providerTime"] {
  const timeKeys = new Set(["timestamp", "updatedAt", "rankedAt", "startTime", "endTime"]);
  const values: Array<{ path: string; value: string }> = [];
  const pending: Array<{ value: unknown; path: string; depth: number }> = [{ value: result, path: "result", depth: 0 }];
  let seen = 0, found = 0, invalid = 0;
  while (pending.length && seen < 4096) {
    const current = pending.pop()!;
    if (current.depth > 12) continue;
    if (Array.isArray(current.value)) {
      for (let index = 0; index < current.value.length && seen + pending.length < 4096; index++)
        pending.push({ value: current.value[index], path: `${current.path}[${index}]`, depth: current.depth + 1 });
      continue;
    }
    if (!isRecord(current.value)) continue;
    for (const [key, value] of Object.entries(current.value)) {
      if (++seen >= 4096) break;
      const path = `${current.path}.${key}`;
      if (timeKeys.has(key)) {
        found++;
        if (isTime(value)) values.push({ path, value });
        else invalid++;
      } else if (isRecord(value) || Array.isArray(value)) pending.push({ value, path, depth: current.depth + 1 });
    }
  }
  const state = found === 0 ? "UNREPORTED" : invalid === 0 ? "PRESENT" : values.length ? "MIXED" : "INVALID";
  return { state, values };
}
const withPause = (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds));
function scopeError(key: string): string {
  if (key === "ranking") return "TOP20_SCOPE_INCOMPLETE";
  if (key === "metadata") return "TOP20_METADATA_SCOPE_INCOMPLETE";
  if (key === "indices") return "INDEX_SYMBOL_OR_SOURCE_TIME_MISSING";
  if (key.startsWith("candles:")) return "INDEX_CANDLE_DATE_OR_CLOSE_MISSING";
  if (key.startsWith("flow:")) return "MARKET_FLOW_DATE_OR_TIME_MISSING";
  if (key.startsWith("universe:")) return "UNIVERSE_ROWS_EMPTY_OR_INVALID";
  if (key.startsWith("price-batch:")) return "CANDIDATE_PRICE_SYMBOL_OR_TIME_MISSING";
  if (key.startsWith("investor:")) return "CANDIDATE_FLOW_DATE_OR_TIME_MISSING";
  return "SOURCE_SCOPE_OR_COVERAGE_UNVERIFIED";
}

class WindowEnded extends Error {}
class ReceiptCallbackFailure extends Error {}

function retrySeconds(value: unknown, now: number): number | undefined {
  if (typeof value !== "string") return undefined;
  if (/^\d+$/.test(value)) return Math.max(1, Number(value));
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(1, Math.ceil((at - now) / 1000)) : undefined;
}

function errorCode(error: unknown, now: number): { code: string; state?: FinalPacket["state"]; retryAfterSeconds?: number } {
  if (!isRecord(error)) return { code: "REQUEST_FAILED" };
  const status = typeof error.statusCode === "number" ? error.statusCode : undefined;
  if (status === 401) return { code: "HTTP_401", state: "UNAUTHORIZED" };
  if (status === 403) return { code: "HTTP_403", state: "FORBIDDEN" };
  if (status === 429) {
    const retryAfterSeconds = retrySeconds(error.retryAfter, now) ?? 60;
    return { code: "HTTP_429", state: "RATE_LIMITED", retryAfterSeconds };
  }
  if (error.providerReason === "provider_timeout") return { code: "PROVIDER_TIMEOUT" };
  if (error.providerReason === "provider_unavailable") return { code: "PROVIDER_UNAVAILABLE" };
  if (error.providerReason === "invalid_provider_response") return { code: "INVALID_PROVIDER_RESPONSE" };
  if (status !== undefined && status >= 500) {
    const retry = retrySeconds(error.retryAfter, now);
    return { code: `HTTP_${status}`, ...(retry ? { retryAfterSeconds: Math.min(retry, 86_400) } : {}) };
  }
  return { code: "REQUEST_FAILED" };
}

function validCalendar(result: unknown, date: string): "valid" | "holiday" | "invalid" {
  if (!isRecord(result) || !isRecord(result.today) || result.today.date !== date) return "invalid";
  if (result.today.integrated === null) return "holiday";
  const previous = isRecord(result.previousBusinessDay) && result.previousBusinessDay.date;
  if (!isDate(previous) || previous >= date) return "invalid";
  const integrated = result.today.integrated;
  if (!isRecord(integrated) || !isRecord(integrated.regularMarket) || !isRecord(integrated.afterMarket)) return "invalid";
  const regularStart = integrated.regularMarket.startTime, regularEnd = integrated.regularMarket.endTime;
  const afterStart = integrated.afterMarket.startTime, afterEnd = integrated.afterMarket.endTime;
  if (!isTime(regularStart) || !isTime(regularEnd) || !isTime(afterStart) || !isTime(afterEnd)) return "invalid";
  const [open, close, afterOpen, afterClose] = [regularStart, regularEnd, afterStart, afterEnd].map(value => Date.parse(value));
  return [open, close, afterOpen, afterClose].every(at => kstDate(at) === date) &&
    open < close && close <= afterOpen && afterOpen < afterClose &&
    new Date(afterClose + 9 * 60 * 60_000).toISOString().slice(11, 19) === "20:00:00" ? "valid" : "invalid";
}

export function rankedSymbols(result: unknown): string[] | null {
  if (!isRecord(result) || !Array.isArray(result.rankings) || !result.rankings.length || result.rankings.length > 20) return null;
  const symbols: string[] = [];
  const ranks = new Set<number>();
  for (const row of result.rankings) {
    if (!isRecord(row) || typeof row.symbol !== "string" || !/^[0-9A-Z]{6}$/.test(row.symbol) ||
      !Number.isInteger(row.rank) || Number(row.rank) < 1 || Number(row.rank) > 20 || ranks.has(Number(row.rank)) ||
      !Number.isFinite(number(row.tradingAmount)) || number(row.tradingAmount) < 0 || symbols.includes(row.symbol)) return null;
    ranks.add(Number(row.rank));
    symbols.push(row.symbol);
  }
  return symbols;
}

function validRankings(result: unknown, date: string, integratedClose: number, checkedAt: number): string[] | null {
  const symbols = rankedSymbols(result);
  if (!isRecord(result) || !isTime(result.rankedAt) || sourceDate(result.rankedAt) !== date ||
    Date.parse(result.rankedAt) < integratedClose || Date.parse(result.rankedAt) > checkedAt || symbols?.length !== 20) return null;
  const rows = result.rankings as Record<string, unknown>[];
  const ranks = new Set(rows.map(row => Number(row.rank)));
  return ranks.size === 20 && rows.every(row => row.currency === "KRW" &&
    number(row.tradingAmount) >= 0 && number(row.tradingVolume) >= 0 && isRecord(row.price) &&
    number(row.price.lastPrice) > 0 && number(row.price.basePrice) > 0 && Number.isFinite(number(row.price.changeRate))) ? symbols : null;
}

function validMetadata(result: unknown, symbols: string[]): boolean {
  if (!Array.isArray(result) || result.length !== symbols.length) return false;
  const seen = new Set<string>();
  for (const row of result) {
    if (!isRecord(row) || typeof row.symbol !== "string" || !symbols.includes(row.symbol) || seen.has(row.symbol) ||
      typeof row.name !== "string" || !row.name || typeof row.market !== "string" || !["KOSPI", "KOSDAQ", "KR_ETC"].includes(row.market)) return false;
    seen.add(row.symbol);
  }
  return seen.size === symbols.length;
}

function validIndices(result: unknown, date: string, integratedClose: number, checkedAt: number): boolean {
  if (!Array.isArray(result)) return false;
  const seen = new Set<string>();
  for (const row of result) {
    if (!isRecord(row) || (row.symbol !== "KOSPI" && row.symbol !== "KOSDAQ") || seen.has(row.symbol) ||
      !isTime(row.timestamp) || sourceDate(row.timestamp) !== date || Date.parse(row.timestamp) < integratedClose ||
      Date.parse(row.timestamp) > checkedAt || number(row.lastPrice) <= 0) return false;
    seen.add(row.symbol);
  }
  return seen.size === markets.length;
}

function validCandle(result: unknown, date: string, previous: string, integratedClose: number, checkedAt: number, indexClose: number): boolean {
  if (!isRecord(result) || !Array.isArray(result.candles) || result.candles.length !== 2) return false;
  const dates = new Set<string>();
  let currentClose: number | null = null;
  for (const row of result.candles) {
    if (!isRecord(row) || !isTime(row.timestamp) || row.currency !== "KRW" || number(row.closePrice) <= 0) return false;
    const source = Date.parse(row.timestamp), day = sourceDate(row.timestamp);
    if (source > checkedAt || (day !== date && day !== previous) || dates.has(day)) return false;
    if (day === date) {
      if (source < integratedClose) return false;
      currentClose = number(row.closePrice);
    }
    dates.add(day);
  }
  return dates.size === 2 && currentClose !== null && currentClose === indexClose;
}

function validFlow(result: unknown, date: string, integratedClose: number, checkedAt: number): boolean {
  if (!isRecord(result) || !Array.isArray(result.records) || result.records.length !== 1) return false;
  const row = result.records[0];
  return isRecord(row) && row.date === date && isTime(row.updatedAt) && sourceDate(row.updatedAt) === date &&
    Date.parse(row.updatedAt) >= integratedClose && Date.parse(row.updatedAt) <= checkedAt &&
    ["individual", "foreigner", "institution"].every(key => {
      const value = row[key];
      return isRecord(value) && number(value.buyAmount) >= 0 && number(value.sellAmount) >= 0;
    });
}

function validUniverse(result: unknown, market: UniverseMarket): boolean {
  if (!Array.isArray(result) || (!result.length && market !== "KR_ETC")) return false;
  const seen = new Set<string>();
  for (const row of result) {
    if (!isRecord(row) || typeof row.symbol !== "string" || !/^[0-9A-Z]{6}$/.test(row.symbol) || seen.has(row.symbol) ||
      typeof row.name !== "string" || !row.name || typeof row.securityType !== "string" ||
      typeof row.isCommonShare !== "boolean" || typeof row.isinCode !== "string") return false;
    seen.add(row.symbol);
  }
  return true;
}

function validPrice(result: unknown, symbol: string, date: string, integratedClose: number, checkedAt: number): boolean {
  const row = result;
  return isRecord(row) && row.symbol === symbol && isTime(row.timestamp) && sourceDate(row.timestamp) === date && Date.parse(row.timestamp) <= checkedAt &&
    Date.parse(row.timestamp) >= integratedClose && number(row.lastPrice) > 0 && row.currency === "KRW";
}

function validInvestor(result: unknown, date: string, integratedClose: number, checkedAt: number): boolean {
  if (!isRecord(result) || !Array.isArray(result.records) || result.records.length !== 1) return false;
  const row = result.records[0];
  return isRecord(row) && row.date === date && isTime(row.updatedAt) && sourceDate(row.updatedAt) === date &&
    Date.parse(row.updatedAt) >= integratedClose && Date.parse(row.updatedAt) <= checkedAt;
}

export async function collectFinalClose(
  client: FinalClient,
  date: string,
  symbols: string[],
  now: () => number = Date.now,
  pause: (milliseconds: number) => Promise<void> = withPause,
  options: FinalCollectOptions = {},
): Promise<FinalPacket> {
  const normalized = [...symbols];
  const resumedResponses: FinalPacket["responses"] = {};
  for (const [key, value] of Object.entries(options.resume?.responses ?? {}))
    if (value && typeof value.receivedAt === "string") resumedResponses[key] = value;
  const packet: FinalPacket = { date, symbols: normalized, state: "PARTIAL",
    responses: resumedResponses, errors: { ...(options.resume?.errors ?? {}) } };
  if (options.resume?.state && options.resume.state !== "PARTIAL") {
    packet.state = options.resume.state;
    return packet;
  }
  let sequence = 0;
  const retryKeys = new Set(options.resume?.retryKeys ?? []);
  const receipt = async (event: Omit<FinalReceiptEvent, "schemaVersion" | "date" | "sequence">) => {
    if (!options.onReceipt) return;
    try { await options.onReceipt({ schemaVersion: 1, date, sequence: ++sequence, ...event }); }
    catch { throw new ReceiptCallbackFailure(); }
  };
  const at = now();
  const open = isDate(date) ? Date.parse(`${date}T20:05:00+09:00`) : NaN;
  const close = isDate(date) ? Date.parse(`${date}T20:20:00+09:00`) : NaN;
  if (!Number.isFinite(at) || !Number.isFinite(open) || new Set(normalized).size !== normalized.length ||
    normalized.some(symbol => !/^\d{6}$/.test(symbol))) {
    packet.state = "FAILED";
    packet.errors.request = "INVALID_REQUEST";
    return packet;
  }
  const guard = () => {
    const current = now();
    if (!Number.isFinite(current) || kstDate(current) !== date || current < open || current > close) throw new WindowEnded();
  };
  try { guard(); } catch { packet.state = "OUTSIDE_WINDOW"; return packet; }
  try {
    if (!await client.hasExistingToken()) { packet.state = "NO_SESSION"; return packet; }
  } catch (error) {
    const failure = errorCode(error, now());
    packet.state = failure.state ?? "FAILED";
    packet.errors.session = failure.code;
    if (failure.retryAfterSeconds !== undefined) packet.retryAfterSeconds = failure.retryAfterSeconds;
    return packet;
  }

  let nextRequestAt = at;
  let nextStockAllAt = at;
  let stopped: FinalPacket["state"] | undefined;
  const request = async (
    key: string,
    fetch: (assertOpen: () => void) => Promise<TossReadonlyResponse>,
    validate: (result: unknown, checkedAt: number) => boolean,
    meta: FinalRequestMeta = { request: key, market: null, units: [key], symbols: [] },
  ) => {
    if (stopped) return false;
    const retry = retryKeys.has(key);
    if (!retry) {
      const saved = packet.responses[key];
      if (saved) {
        const checkedAt = Date.parse(saved.receivedAt);
        if (!Number.isFinite(checkedAt)) packet.errors[key] ??= "RESUME_RECEIPT_TIME_INVALID";
        else if (validate(saved.result, checkedAt)) delete packet.errors[key];
        else packet.errors[key] ??= "RESUME_RESPONSE_SCOPE_INVALID";
        return true;
      }
      if (packet.errors[key]) return true;
    } else {
      delete packet.responses[key];
      delete packet.errors[key];
    }
    const stockAll = key.startsWith("universe:");
    let requestAttempt = 0;
    const get = async () => {
      requestAttempt++;
      const requestedAt = new Date(now()).toISOString();
      let response: TossReadonlyResponse;
      try { response = await fetch(guard); }
      catch (error) {
        if (error instanceof WindowEnded) throw error;
        const failure = errorCode(error, now());
        await receipt({ key, requestAttempt, requestedAt, at: new Date(now()).toISOString(), event: "error",
          request: meta.request, market: meta.market, units: [...meta.units], symbols: [...meta.symbols],
          providerTime: { state: "NO_RESPONSE", values: [] }, errorCode: failure.code,
          httpStatus: isRecord(error) && typeof error.statusCode === "number" ? error.statusCode : undefined,
          state: failure.state, retryAfterSeconds: failure.retryAfterSeconds });
        throw error;
      }
      const receivedAt = new Date(now()).toISOString();
      await receipt({ key, requestAttempt, requestedAt, at: receivedAt, event: "response", request: meta.request,
        market: meta.market, units: [...meta.units], symbols: [...meta.symbols],
        providerTime: providerTimes(response.result), result: response.result });
      return { response, receivedAt };
    };
    try {
      guard();
      const wait = Math.max(nextRequestAt - now(), stockAll ? nextStockAllAt - now() : 0);
      if (wait > 0 && now() + wait > close) {
        if (!stockAll) throw new WindowEnded();
        packet.errors[key] = "COOLDOWN_BEYOND_WINDOW";
        packet.retryAfterSeconds = Math.min(86_400, Math.ceil(wait / 1000));
        stopped = "RATE_LIMITED";
        return false;
      }
      if (wait > 0) await pause(wait);
      guard();
      let received: { response: TossReadonlyResponse; receivedAt: string };
      try {
        received = await get();
      } catch (error) {
        if (error instanceof ReceiptCallbackFailure) throw error;
        const status = isRecord(error) && typeof error.statusCode === "number" ? error.statusCode : undefined;
        const transient = (status !== undefined && status >= 500 && status < 600) ||
          (isRecord(error) && error.providerReason === "provider_timeout");
        if (!transient) throw error;
        const retryAfter = isRecord(error) ? retrySeconds(error.retryAfter, now()) : undefined;
        if (stockAll) nextStockAllAt = now() + 1_100;
        const delay = Math.max(retryAfter === undefined ? 250 : retryAfter * 1000,
          stockAll ? nextStockAllAt - now() : 0);
        if (delay > MAX_RETRY_DELAY_MS) throw error;
        if (now() + delay > close) { packet.errors[key] = status ? `HTTP_${status}` : "PROVIDER_TIMEOUT"; stopped = "OUTSIDE_WINDOW"; return false; }
        await pause(delay);
        guard();
        received = await get();
      }
      guard();
      const { response, receivedAt } = received;
      packet.responses[key] = { receivedAt, result: response.result };
      if (!validate(response.result, Date.parse(receivedAt))) packet.errors[key] = scopeError(key);
      const limit = Number(response.rateLimit?.limit);
      const rateWait = Number.isFinite(limit) && limit > 0 ? 1000 / Math.min(limit, 5) + 50 : 250;
      nextRequestAt = now() + rateWait;
      if (stockAll) {
        const reset = Number(response.rateLimit?.reset);
        const resetWait = response.rateLimit?.remaining === "0" && Number.isFinite(reset) && reset >= 0 ? reset * 1000 + 100 : 0;
        nextStockAllAt = now() + Math.max(1_100, Number.isFinite(limit) && limit > 0 ? 1000 / limit + 100 : 0, resetWait);
      }
      return true;
    } catch (error) {
      if (error instanceof ReceiptCallbackFailure) {
        packet.errors[key] = "RECEIPT_PERSIST_FAILED";
        stopped = "FAILED";
        return false;
      }
      if (error instanceof WindowEnded) { stopped = "OUTSIDE_WINDOW"; return false; }
      const failure = errorCode(error, now());
      packet.errors[key] = failure.code;
      if (failure.state) {
        stopped = failure.state;
        packet.retryAfterSeconds = failure.retryAfterSeconds;
        return false;
      }
      return true;
    }
  };

  const calendarOk = await request("calendar", () => client.getSectorCalendar("KR", date),
    result => validCalendar(result, date) !== "invalid",
    { request: "getSectorCalendar", market: "KR", units: ["market_calendar"], symbols: [] });
  if (stopped) { packet.state = stopped; return packet; }
  if (!calendarOk || !packet.responses.calendar) { packet.state = "FAILED"; return packet; }
  const calendar = packet.responses.calendar.result;
  const calendarState = validCalendar(calendar, date);
  if (calendarState !== "valid") {
    packet.state = calendarState === "holiday" ? "HOLIDAY" : "INVALID_CALENDAR";
    if (calendarState === "invalid") packet.errors.calendar = "INVALID_KRX_AFTER_MARKET_SESSION";
    return packet;
  }
  const integrated = (calendar as Record<string, Record<string, unknown>>).today.integrated;
  const afterMarket = (integrated as Record<string, Record<string, unknown>>).afterMarket;
  const previous = ((calendar as Record<string, Record<string, unknown>>).previousBusinessDay).date as string;
  const integratedClose = Date.parse(afterMarket.endTime as string);

  const rankingOk = await request("ranking", () => client.getMarketRankings(),
    result => isRecord(result) && Array.isArray(result.rankings),
    { request: "getMarketRankings", market: "KR", units: ["market_trading_amount_top20"], symbols: [] });
  if (stopped) { packet.state = stopped; return packet; }
  const rankingResult = packet.responses.ranking?.result;
  const rankingReceivedAt = Date.parse(packet.responses.ranking?.receivedAt ?? "");
  const completeTop20 = rankingOk && Number.isFinite(rankingReceivedAt) &&
    validRankings(rankingResult, date, integratedClose, rankingReceivedAt);
  const ranked = rankingOk ? rankedSymbols(rankingResult) : null;
  if (!completeTop20) packet.errors.ranking ??= "TOP20_SCOPE_INCOMPLETE";
  if (retryKeys.has("ranking") && packet.responses.metadata &&
      (!ranked || !validMetadata(packet.responses.metadata.result, ranked))) {
    delete packet.responses.metadata;
    delete packet.errors.metadata;
  }
  if (ranked?.length) {
    const metadataOk = await request("metadata", () => client.getMarketRankingStocks(ranked), result => validMetadata(result, ranked),
      { request: "getMarketRankingStocks", market: "KR", units: ["ranked_stock_metadata"], symbols: [...ranked] });
    if (stopped) { packet.state = stopped; return packet; }
    if (!metadataOk) packet.errors.metadata ??= "RANKING_METADATA_UNAVAILABLE";
  } else {
    packet.errors.metadata = "TOP20_SOURCE_UNAVAILABLE";
  }

  await request("indices", guard => client.getMarketIndicatorPrices(guard),
    (result, checkedAt) => validIndices(result, date, integratedClose, checkedAt),
    { request: "getMarketIndicatorPrices", market: "KR", units: ["index_last_prices"], symbols: ["KOSPI", "KOSDAQ"] });
  if (stopped) { packet.state = stopped; return packet; }
  const indexResult = packet.responses.indices?.result;
  const indexRows = Array.isArray(indexResult) ? indexResult : [];
  const tasks: Array<{ key: string; fetch: (guard: () => void) => Promise<TossReadonlyResponse>;
    validate: (result: unknown, checkedAt: number) => boolean; meta: FinalRequestMeta }> = [];
  for (const market of markets) {
    const indexRow = indexRows.find(row => isRecord(row) && row.symbol === market);
    const indexClose = isRecord(indexRow) ? number(indexRow.lastPrice) : NaN;
    tasks.push({ key: `candles:${market}`, fetch: guard => client.getMarketIndicatorCandles(market, guard),
      validate: (result, checkedAt) => validCandle(result, date, previous, integratedClose, checkedAt, indexClose),
      meta: { request: "getMarketIndicatorCandles", market, units: ["index_daily_candles"], symbols: [market] } });
    tasks.push({ key: `flow:${market}`, fetch: guard => client.getMarketInvestorTrading(market, date, guard),
      validate: (result, checkedAt) => validFlow(result, date, integratedClose, checkedAt),
      meta: { request: "getMarketInvestorTrading", market, units: ["market_investor_trading"], symbols: [market] } });
  }
  for (const market of universeMarkets) tasks.push({ key: `universe:${market}`, fetch: () => client.getFinalStockUniverse(market),
    validate: result => validUniverse(result, market), meta: { request: "getFinalStockUniverse", market,
      units: ["listed_stock_universe"], symbols: [] } });
  for (const task of tasks) {
    await request(task.key, task.fetch, task.validate, task.meta);
    if (stopped) { packet.state = stopped; return packet; }
  }

  const listed = new Set(universeMarkets.flatMap(market => {
    const rows = packet.responses[`universe:${market}`]?.result;
    return Array.isArray(rows) ? rows.flatMap(row => isRecord(row) && typeof row.symbol === "string" ? [row.symbol] : []) : [];
  }));
  if (ranked?.some(symbol => !listed.has(symbol))) packet.errors["universe:top20_membership"] = "RANKED_SYMBOL_NOT_IN_RETURNED_MARKET_LIST";
  if (normalized.some(symbol => !listed.has(symbol))) packet.errors["universe:candidate_membership"] = "CANDIDATE_NOT_IN_RETURNED_MARKET_LIST";
  const rankingRows = isRecord(rankingResult) && Array.isArray(rankingResult.rankings) ? rankingResult.rankings : [];

  for (let index = 0; index < normalized.length; index += 2) {
    const batch = normalized.slice(index, index + 2);
    const priceKey = `price-batch:${batch.join(",")}`;
    await request(priceKey, guard => client.getPrices(batch, guard), (result, checkedAt) => Array.isArray(result) &&
      result.length === batch.length && batch.every(symbol => result.filter(row => isRecord(row) && row.symbol === symbol).length === 1 &&
        validPrice(result.find(row => isRecord(row) && row.symbol === symbol), symbol, date, integratedClose, checkedAt)),
      { request: "getPrices", market: "KR", units: ["stock_last_price"], symbols: [...batch] });
    const priceBatch = packet.responses[priceKey];
    const priceError = packet.errors[priceKey];
    delete packet.responses[priceKey];
    delete packet.errors[priceKey];
    if (priceBatch && Array.isArray(priceBatch.result)) {
      for (const symbol of batch) {
        const quotes = priceBatch.result.filter(row => isRecord(row) && row.symbol === symbol);
        if (quotes.length === 1 && validPrice(quotes[0], symbol, date, integratedClose, Date.parse(priceBatch.receivedAt))) {
          packet.responses[`price:${symbol}`] = { receivedAt: priceBatch.receivedAt, result: quotes[0] };
          const rankedQuote = rankingRows.find(row => isRecord(row) && row.symbol === symbol);
          if (isRecord(rankedQuote) && isRecord(rankedQuote.price) &&
            (number(quotes[0].lastPrice) !== number(rankedQuote.price.lastPrice) ||
              Date.parse(quotes[0].timestamp as string) !== Date.parse((rankingResult as Record<string, unknown>).rankedAt as string))) {
            packet.errors[`price:${symbol}`] = "RANKING_PRICE_OR_TIME_CONFLICT";
          }
        } else packet.errors[`price:${symbol}`] = "CANDIDATE_PRICE_SYMBOL_OR_TIME_MISSING";
      }
    } else if (priceError) {
      for (const symbol of batch) packet.errors[`price:${symbol}`] = priceError;
    }
    if (stopped) { packet.state = stopped; return packet; }
    for (const symbol of batch) {
      await request(`investor:${symbol}`, guard => client.getPriorityInvestorTrading(symbol, date, guard),
        (result, checkedAt) => validInvestor(result, date, integratedClose, checkedAt),
        { request: "getPriorityInvestorTrading", market: "KR", units: ["priority_investor_trading"], symbols: [symbol] });
      if (stopped) { packet.state = stopped; return packet; }
    }
  }
  packet.state = Object.keys(packet.errors).length ? "PARTIAL" : "COLLECTED";
  return packet;
}

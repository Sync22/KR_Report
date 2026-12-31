import { kstDay } from "./toss-recurring-kr-proof.ts";
import { socketEvidence } from "./toss-paper-observation-diagnostic.ts";
import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync, fsyncSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const TOSS_OPENAPI_BASE_URL = "https://openapi.tossinvest.com";
export const TOSS_OPENAPI_MAX_RESPONSE_BYTES = 1_048_576;

// Keep the original numeric profile and only the two approved KRX identifiers.
// This does not add members to the existing watchlist.
export function isPaperMinuteSymbol(symbol:string) {
  return /^\d{6}$/.test(symbol) || symbol === "0091L0" || symbol === "0035S0";
}

export type TossOpenApiConfig = {
  clientId: string | null;
  clientSecret: string | null;
  liveEnabled: boolean;
  baseUrl: string;
  timeoutSeconds: number;
  configured: boolean;
  explicitGrantOnly?: true;
};

type TossPayload = Record<string, unknown>;
type TossToken = { accessToken: string; expiresAt: number };
export class PaperSocketImportError extends Error {}
type PaperOrderbookStage = "live_disabled" | "existing_session_unavailable" | "provider_response"
  | "provider_contract_rejected" | "provider_timestamp_rejected" | "provider_book_rejected" | "provider_book_validated" | "request_not_started";
export type PaperOrderbookRejectReason = "BID_INVALID" | "ASK_INVALID" | "BOTH_INVALID" | "CROSSED_OR_LOCKED";
export type ObservePaperOrderbook = (stage: PaperOrderbookStage, http: number | null, reason?: PaperOrderbookRejectReason) => void;

export type PaperOrderbookQuote = {
  symbol: string; timestamp: string; market: "TOSS_KR_INTEGRATED";
  bid: number; bidSize: number; ask: number; askSize: number;
};
export type TossReadonlyResponse = { result: unknown; rateLimit: Record<string, string> };
export type TossOperatorApproval = { approvalId: string; assertOpen: () => void; recurringDay?: string };
export type TossOperatorGrantClaim = { approvalHash:string; instanceId:string; startedAt:number };
export type TossOperatorGrantJournal = {
  claim:(approvalId:string,now:number,recurringDay?:string)=>TossOperatorGrantClaim | null;
  reject?:(now:number)=>void;
  complete:(claim:TossOperatorGrantClaim,expiresAt:number,now:number)=>boolean;
};
export type TossKrxMarketDay = { date: string; regularMarket: { startTime: string; endTime: string } | null };
type Market = "KOSPI" | "KOSDAQ";
export type TossStockUniverseMarket = Market | "KR_ETC";
export type TossSectorMarketCountry = "KR" | "US";
export type TossSectorDuration = "1d" | "1w" | "1mo" | "3mo" | "6mo" | "1y";
export type TossSectorRankingType = "TOP_GAINERS" | "MARKET_TRADING_AMOUNT";

type OperatorGrantOwner = {
  schema:1; state:"ATTEMPTING" | "ISSUED"; approvalHash:string; instanceId:string; ownerPid:number;
  startedAt:number; expiresAt:number | null;
};

function parseGrantOwner(raw:Buffer):OperatorGrantOwner | null {
  if(raw.length>2_048)return null;
  try {
    const value:unknown=JSON.parse(raw.toString("utf8"));
    if(!isRecord(value) || value.schema!==1 || !["ATTEMPTING","ISSUED"].includes(String(value.state)) ||
       typeof value.approvalHash!=="string" || !/^[a-f0-9]{64}$/.test(value.approvalHash) ||
       typeof value.instanceId!=="string" || !/^[a-f0-9-]{36}$/.test(value.instanceId) ||
       !Number.isSafeInteger(value.ownerPid) || !Number.isFinite(value.startedAt) ||
       (value.state==="ATTEMPTING" ? value.expiresAt!==null : !Number.isFinite(value.expiresAt)))return null;
    return value as OperatorGrantOwner;
  }catch{return null;}
}

// The journal contains no bearer token or credential. A stale lock or an
// uncertain ATTEMPTING row is intentionally fail-closed after process death.
export function createTossOperatorGrantJournal(directory:string,instanceId=randomUUID(),ownerPid=process.pid):TossOperatorGrantJournal {
  const validDirectory=isAbsolute(directory) && /^[A-Za-z]:[\\/]/.test(directory);
  const lockPath=join(directory,"operator-grant-owner.lock"),ownerPath=join(directory,"operator-grant-owner.json");
  const rejectPath=join(directory,"operator-grant-auth-rejected.json");
  function locked<T>(work:()=>T):T | null {
    if(!validDirectory)return null;
    let fd:number, lockInode:bigint;
    try {
      mkdirSync(directory,{recursive:true});
      fd=openSync(lockPath,"wx",0o600);
      lockInode=fstatSync(fd,{bigint:true}).ino;
    }catch{return null;}
    try {
      writeFileSync(fd,JSON.stringify({instanceId,ownerPid}));
      fsyncSync(fd);
      return work();
    }catch{return null;}
    finally {
      try{closeSync(fd);}catch{}
      try{if(lstatSync(lockPath,{bigint:true}).ino===lockInode)unlinkSync(lockPath);}catch{}
    }
  }
  function readOwner():OperatorGrantOwner | null | false {
    try {
      const info=lstatSync(ownerPath);
      if(!info.isFile() || info.size>2_048)return false;
      const owner=parseGrantOwner(readFileSync(ownerPath));
      return owner ?? false;
    }catch(error){return (error as NodeJS.ErrnoException).code==="ENOENT"?null:false;}
  }
  function writeOwner(owner:OperatorGrantOwner):boolean {
    try {
      const raw=JSON.stringify(owner), existed=readOwner();
      if(existed===false)return false;
      const fd=openSync(ownerPath,existed===null?"wx":"w",0o600);
      try{writeFileSync(fd,raw);fsyncSync(fd);}finally{closeSync(fd);}
      return true;
    }catch{return false;}
  }
  return {
    claim(approvalId,now,recurringDay){
      if(!/^[a-f0-9]{64}$/.test(approvalId) || !Number.isFinite(now))return null;
      return locked(()=>{
        const approvalHash=createHash("sha256").update(approvalId).digest("hex");
        // A rejected/uncertain shared token is never re-issued by a recurring owner.
        try{lstatSync(rejectPath);return null;}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")return null;}
        if(recurringDay!==undefined && (recurringDay<= "2026-12-28" || recurringDay!==kstDay(now)))return null;
        const attemptPath=join(directory,"operator-grant-attempt-"+approvalHash+".json");
        const prior=readOwner();
        const historyMissing=prior===null&&readdirSync(directory).some(name=>/^operator-grant-attempt-[a-f0-9]{64}\.json$/.test(name));
        if(historyMissing)return null;
        if(prior===false || prior?.state==="ATTEMPTING" || (prior?.state==="ISSUED" &&
           (prior.expiresAt===null || prior.expiresAt>now)))return null;
        if(recurringDay===undefined){
          try{lstatSync(join(directory,"operator-grant-day-"+kstDay(now)+".json"));return null;}
          catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")return null;}
        }
        if(recurringDay!==undefined){
          if(prior && kstDay(prior.startedAt)===recurringDay)return null;
          const dayPath=join(directory,"operator-grant-day-"+recurringDay+".json");
          let dayFd:number;
          try{dayFd=openSync(dayPath,"wx",0o600);}catch{return null;}
          try{writeFileSync(dayFd,JSON.stringify({schema:1,session:recurringDay,approvalHash,instanceId,ownerPid,startedAt:now}));fsyncSync(dayFd);}
          catch{return null;}finally{closeSync(dayFd);}
        }
        let attemptFd:number;
        try{attemptFd=openSync(attemptPath,"wx",0o600);}catch{return null;}
        try{writeFileSync(attemptFd,JSON.stringify({schema:1,approvalHash,instanceId,ownerPid,startedAt:now}));fsyncSync(attemptFd);}
        catch{return null;}
        finally{closeSync(attemptFd);}
        const owner:OperatorGrantOwner={schema:1,state:"ATTEMPTING",approvalHash,instanceId,ownerPid,startedAt:now,expiresAt:null};
        return writeOwner(owner)?{approvalHash,instanceId,startedAt:now}:null;
      });
    },
    reject(now){
      if(!Number.isFinite(now)||!validDirectory)return;
      try{
        const fd=openSync(rejectPath,"wx",0o600);
        try{writeFileSync(fd,JSON.stringify({schema:1,reason:"AUTH_REJECTED",checkedAt:now,instanceId,ownerPid}));fsyncSync(fd);}
        finally{closeSync(fd);}
      }catch{/* Existing marker or storage failure remains fail-closed in memory. */}
    },
    complete(claim,expiresAt,now){
      if(!Number.isFinite(expiresAt) || expiresAt<=now)return false;
      return locked(()=>{
        const prior=readOwner();
        if(prior===false || !prior || prior.state!=="ATTEMPTING" || prior.approvalHash!==claim.approvalHash ||
           prior.instanceId!==claim.instanceId || prior.startedAt!==claim.startedAt)return false;
        return writeOwner({...prior,state:"ISSUED",expiresAt});
      })===true;
    },
  };
}

const SECTOR_FIELDS = ["sectorId", "name", "depth", "parentSectorId"];
const SECTOR_RANKING_FIELDS = ["rank", "sectorId", "name", "changeRate", "tradingAmount", "marketCapitalization", "currency"];
const SECTOR_STOCK_FIELDS = ["symbol", "name", "volume", "tradingAmount", "marketCapitalization", "currency"];
const SECTOR_ETF_FIELDS = ["symbol", "name"];

const MARKET_INVESTOR_BREAKDOWN_FIELDS = [
  "financialInvestment", "insurance", "trust", "privateEquityFund", "bank", "otherFinancialInstitution", "pensionFund",
];
const MARKET_CANDLE_FIELDS = ["timestamp", "openPrice", "highPrice", "lowPrice", "closePrice", "volume", "currency"];
const STOCK_FIELDS = [
  "symbol", "name", "englishName", "isinCode", "market", "securityType", "isCommonShare", "status", "currency",
  "listDate", "delistDate", "sharesOutstanding", "leverageFactor", "koreanMarketDetail",
];

export class TossOpenApiError extends Error {
  readonly statusCode?: number;
  readonly retryAfter?: string;
  readonly providerCode?: string;
  readonly providerReason?: "invalid_provider_response" | "provider_timeout" | "provider_unavailable";

  constructor(
    message: string,
    statusCode?: number,
    retryAfter?: string,
    providerCode?: string,
    providerReason?: "invalid_provider_response" | "provider_timeout" | "provider_unavailable",
  ) {
    super(message);
    this.statusCode = statusCode;
    this.retryAfter = retryAfter;
    this.providerCode = providerCode;
    this.providerReason = providerReason;
  }
}

export function readTossOpenApiConfig(env: Record<string, string | undefined> = process.env): TossOpenApiConfig {
  const clientId = env.STOCK_MONITOR_TOSS_OPENAPI_CLIENT_ID?.trim() || null;
  const clientSecret = env.STOCK_MONITOR_TOSS_OPENAPI_CLIENT_SECRET?.trim() || null;
  const liveEnabled = /^(1|true|yes|on)$/i.test(env.STOCK_MONITOR_TOSS_OPENAPI_LIVE_ENABLED?.trim() ?? "");
  const baseUrl = (env.STOCK_MONITOR_TOSS_OPENAPI_BASE_URL?.trim() || TOSS_OPENAPI_BASE_URL).replace(/\/$/, "");
  const configuredTimeout = Number(env.STOCK_MONITOR_TOSS_OPENAPI_TIMEOUT_SECONDS);
  const timeoutSeconds = Number.isFinite(configuredTimeout) && configuredTimeout >= 1 && configuredTimeout <= 30
    ? configuredTimeout
    : 15;
  return {
    clientId,
    clientSecret,
    liveEnabled,
    baseUrl,
    timeoutSeconds,
    configured: liveEnabled && !!clientId && !!clientSecret && baseUrl === TOSS_OPENAPI_BASE_URL,
  };
}

function isRecord(value: unknown): value is TossPayload {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(value: TossPayload, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function hasScalarValues(value: TossPayload, nested: readonly string[] = []): boolean {
  return Object.entries(value).every(([key, item]) => nested.includes(key) ||
    item === null || !["object", "function"].includes(typeof item));
}

function objectList(value: unknown, allowed: readonly string[]): TossPayload[] {
  if (!Array.isArray(value) || value.some((item) => !isRecord(item) || !hasOnlyKeys(item, allowed))) {
    throw new TossOpenApiError("Toss market-context response had an unexpected shape.");
  }
  return value as TossPayload[];
}

async function readBoundedJson(response: Response, action: string): Promise<TossPayload> {
  const reader = response.body?.getReader();
  if (!reader) throw new TossOpenApiError(`Toss ${action} returned an empty response.`);
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > TOSS_OPENAPI_MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new TossOpenApiError(`Toss ${action} response exceeded the size limit.`);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof TossOpenApiError) throw error;
    throw new TossOpenApiError(`Toss ${action} response could not be read.`);
  } finally {
    reader.releaseLock();
  }
  try {
    const bytes = new Uint8Array(byteLength);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const payload: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!isRecord(payload)) throw new Error("shape");
    return payload;
  } catch {
    throw new TossOpenApiError(`Toss ${action} returned invalid JSON.`);
  }
}

function rateLimit(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, name] of [
    ["limit", "x-ratelimit-limit"],
    ["remaining", "x-ratelimit-remaining"],
    ["reset", "x-ratelimit-reset"],
    ["retry_after", "retry-after"],
  ]) {
    const value = headers.get(name);
    if (value !== null) result[key] = value;
  }
  return result;
}

export class TossOpenApiClient {
  private token: TossToken | null = null;
  private tokenRequest: Promise<TossToken> | null = null;
  private nextBorrowedSessionInvalidation = 0;
  readonly config: TossOpenApiConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly operatorGrantJournal?: TossOperatorGrantJournal;

  constructor(
    config: TossOpenApiConfig = readTossOpenApiConfig(),
    fetchImpl: typeof fetch = fetch,
    now: () => number = Date.now,
    operatorGrantJournal?: TossOperatorGrantJournal,
  ) {
    this.config = { ...config, explicitGrantOnly: true };
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.operatorGrantJournal = operatorGrantJournal;
  }

  get configured(): boolean {
    return this.config.configured;
  }

  async getPrices(symbols: readonly string[], assertOpen?: () => void): Promise<TossReadonlyResponse> {
    if (!this.configured || symbols.length < 1 || symbols.length > 2 || symbols.some((symbol) => !/^\d{6}$/.test(symbol))) {
      throw new TossOpenApiError("Toss prices request is outside the fixed read-only profile.");
    }
    const url = new URL("/api/v1/prices", TOSS_OPENAPI_BASE_URL);
    url.searchParams.set("symbols", symbols.join(","));
    const response = await (assertOpen ? this.getPricesOnce(url, assertOpen) : this.getWithToken("prices", url));
    const rows = response.payload.result;
    if (!Array.isArray(rows) || rows.length > symbols.length) throw new TossOpenApiError("Toss prices response had an unexpected shape.");
    const quotes = rows.map((row: unknown) => {
      if (!isRecord(row) || Object.keys(row).some((key) => !["symbol", "timestamp", "lastPrice", "currency"].includes(key)) ||
        Object.values(row).some((value) => value !== null && !["string", "number", "boolean"].includes(typeof value)) ||
        typeof row.symbol !== "string" || !symbols.includes(row.symbol)) {
        throw new TossOpenApiError("Toss prices response included an unsupported item.");
      }
      return row;
    });
    return { result: quotes, rateLimit: response.rateLimit };
  }

  private async getPricesOnce(url: URL, assertOpen: () => void) {
    assertOpen();
    const token = await this.getToken();
    assertOpen();
    try {
      return await this.get(url, token.accessToken, "prices");
    } catch (error) {
      if (error instanceof TossOpenApiError && error.statusCode === 401 && this.token === token) this.token = null;
      throw error;
    }
  }

  async getPriorityDailyCandles(symbol: string, before: string, count: 30 | 90 | 180): Promise<TossReadonlyResponse> {
    if (!this.configured || !/^\d{6}$/.test(symbol) || !isOffsetDateTime(before) || ![30, 90, 180].includes(count)) {
      throw new TossOpenApiError("Toss daily candle request is outside the fixed read-only profile.");
    }
    const url = new URL("/api/v1/candles", TOSS_OPENAPI_BASE_URL);
    for (const [key, value] of Object.entries({ symbol, interval: "1d", count: String(count), before, adjusted: "true" })) {
      url.searchParams.set(key, value);
    }
    const response = await this.getWithToken("priority daily candles", url, true);
    const page = response.payload.result;
    if (!isRecord(page) || Object.keys(page).some((key) => !["candles", "nextBefore"].includes(key)) ||
      !Array.isArray(page.candles) || page.candles.length > count ||
      (page.nextBefore !== undefined && page.nextBefore !== null && typeof page.nextBefore !== "string")) {
      throw new TossOpenApiError("Toss daily candle response had an unexpected shape.");
    }
    const fields = ["timestamp", "openPrice", "highPrice", "lowPrice", "closePrice", "volume", "currency"];
    for (const candle of page.candles) {
      if (!isRecord(candle) || Object.keys(candle).some((key) => !fields.includes(key)) ||
        fields.some((key) => !Object.hasOwn(candle, key)) || typeof candle.timestamp !== "string" ||
        Object.values(candle).some((value) => value !== null && !["string", "number", "boolean"].includes(typeof value))) {
        throw new TossOpenApiError("Toss daily candle response included an unsupported item.");
      }
    }
    return { result: page, rateLimit: response.rateLimit };
  }

  async getPriorityDailyHistoryPage(symbol: string, before: string): Promise<TossReadonlyResponse> {
    if (!this.configured || !/^\d{6}$/.test(symbol) || !isOffsetDateTime(before)) {
      throw new TossOpenApiError("Toss daily history request is outside the fixed read-only profile.");
    }
    const url = new URL("/api/v1/candles", TOSS_OPENAPI_BASE_URL);
    for (const [key, value] of Object.entries({ symbol, interval: "1d", count: "200", before, adjusted: "true" })) {
      url.searchParams.set(key, value);
    }
    let response: { payload: TossPayload; rateLimit: Record<string, string> };
    try {
      response = await this.getWithToken("priority daily history", url, true);
    } catch (error) {
      if (error instanceof TossOpenApiError && error.statusCode === undefined && !error.providerReason) {
        throw new TossOpenApiError(error.message, undefined, undefined, undefined, "invalid_provider_response");
      }
      throw error;
    }
    const page = response.payload.result;
    if (!isRecord(page) || Object.keys(page).some((key) => !["candles", "nextBefore"].includes(key)) ||
      !Array.isArray(page.candles) || page.candles.length > 200 ||
      (page.nextBefore !== undefined && page.nextBefore !== null && typeof page.nextBefore !== "string")) {
      throw new TossOpenApiError("Toss daily history response had an unexpected shape.", undefined, undefined, undefined, "invalid_provider_response");
    }
    const fields = ["timestamp", "openPrice", "highPrice", "lowPrice", "closePrice", "volume", "currency"];
    for (const candle of page.candles) {
      if (!isRecord(candle) || Object.keys(candle).some((key) => !fields.includes(key)) ||
        fields.some((key) => !Object.hasOwn(candle, key)) || typeof candle.timestamp !== "string" ||
        Object.values(candle).some((value) => value !== null && !["string", "number", "boolean"].includes(typeof value))) {
        throw new TossOpenApiError("Toss daily history response included an unsupported item.", undefined, undefined, undefined, "invalid_provider_response");
      }
    }
    return { result: page, rateLimit: response.rateLimit };
  }

  async getChartAlertMinuteCandles(symbol: string, before: string): Promise<TossReadonlyResponse> {
    if (!this.configured || !isPaperMinuteSymbol(symbol) || !isOffsetDateTime(before)) {
      throw new TossOpenApiError("Toss chart-alert candle request is outside the fixed read-only profile.");
    }
    const url = new URL("/api/v1/candles", TOSS_OPENAPI_BASE_URL);
    for (const [key, value] of Object.entries({ symbol, interval: "1m", count: "200", before, adjusted: "true" })) {
      url.searchParams.set(key, value);
    }
    const response = await this.getWithToken("chart alert minute candles", url);
    const page = response.payload.result;
    if (!isRecord(page) || Object.keys(page).some((key) => !["candles", "nextBefore"].includes(key)) ||
      !Array.isArray(page.candles) || page.candles.length > 200 ||
      (page.nextBefore !== undefined && page.nextBefore !== null && typeof page.nextBefore !== "string")) {
      throw new TossOpenApiError("Toss chart-alert candle response had an unexpected shape.", undefined, undefined, undefined, "invalid_provider_response");
    }
    for (const candle of page.candles) {
      if (!isRecord(candle) || Object.keys(candle).some((key) => !MARKET_CANDLE_FIELDS.includes(key)) ||
        MARKET_CANDLE_FIELDS.some((key) => !Object.hasOwn(candle, key)) || typeof candle.timestamp !== "string" ||
        Object.values(candle).some((value) => value !== null && !["string", "number", "boolean"].includes(typeof value))) {
        throw new TossOpenApiError("Toss chart-alert candle response included an unsupported item.", undefined, undefined, undefined, "invalid_provider_response");
      }
    }
    return { result: page, rateLimit: response.rateLimit };
  }

  async getPriorityInvestorTrading(symbol: string, date: string, assertOpen?: () => void): Promise<TossReadonlyResponse> {
    if (!this.configured || !/^\d{6}$/.test(symbol) || !isIsoDate(date)) {
      throw new TossOpenApiError("Toss investor-trading request is outside the fixed read-only profile.");
    }
    const response = await this.getMarketContextResult("priority investor-trading",
      `/api/v1/stocks/${symbol}/investor-trading`, { count: "1", until: date }, assertOpen);
    const result = response.result;
    if (!isRecord(result) || Object.keys(result).some((key) => !["nextUntil", "records"].includes(key)) || !Array.isArray(result.records) || result.records.length > 1) {
      throw new TossOpenApiError("Toss investor-trading response had an unexpected shape.");
    }
    for (const record of result.records) {
      if (!isRecord(record) || Object.keys(record).some((key) => ![
        "date", "updatedAt", "individual", "foreigner", "institution", "otherCorporation", "foreignerHolding", "cfd",
      ].includes(key))) throw new TossOpenApiError("Toss investor-trading response included an unsupported item.");
      for (const key of ["individual", "foreigner", "institution"]) {
        const amount = record[key];
        if (amount === undefined || amount === null) continue;
        const allowed = key === "institution"
          ? ["buyVolume", "sellVolume", "netBuyVolume", "breakdown"]
          : ["buyVolume", "sellVolume", "netBuyVolume"];
        if (!isRecord(amount) || Object.keys(amount).some((field) => !allowed.includes(field)) ||
          Object.entries(amount).some(([field, value]) => field !== "breakdown" && value !== null && !["string", "number"].includes(typeof value))) {
          throw new TossOpenApiError("Toss investor-trading response included an unsupported amount.");
        }
      }
    }
    return { result, rateLimit: response.rateLimit };
  }

  async getMarketRankings(): Promise<TossReadonlyResponse> {
    const response = await this.getMarketContextResult("ranking", "/api/v1/rankings", {
      type: "MARKET_TRADING_AMOUNT", marketCountry: "KR", duration: "realtime", count: "20",
    });
    const result = response.result;
    if (!isRecord(result) || !hasOnlyKeys(result, ["rankedAt", "rankings"]) ||
      (result.rankedAt !== undefined && result.rankedAt !== null && typeof result.rankedAt !== "string")) {
      throw new TossOpenApiError("Toss ranking response had an unexpected shape.");
    }
    const rows = objectList(result.rankings, ["rank", "symbol", "currency", "price", "tradingVolume", "tradingAmount"]);
    if (rows.length > 20) throw new TossOpenApiError("Toss ranking response exceeded the Top20 limit.");
    for (const row of rows) {
      if (!hasScalarValues(row, ["price"])) throw new TossOpenApiError("Toss ranking response included nested content.");
      const price = row.price;
      if (price === undefined || price === null) continue;
      if (!isRecord(price) || !hasOnlyKeys(price, ["lastPrice", "basePrice", "changeRate"]) || !hasScalarValues(price)) {
        throw new TossOpenApiError("Toss ranking price had an unexpected shape.");
      }
    }
    return response;
  }

  async getMarketIndicatorPrices(assertOpen?: () => void, markets: readonly Market[] = ["KOSPI", "KOSDAQ"]): Promise<TossReadonlyResponse> {
    const response = await this.getMarketContextResult("market-indicator prices", "/api/v1/market-indicators/prices", {
      symbols: markets.join(","),
    }, assertOpen);
    const rows = objectList(response.result, ["symbol", "timestamp", "lastPrice"]);
    if (rows.length > 2 || rows.some((row) => !hasScalarValues(row))) {
      throw new TossOpenApiError("Toss market-indicator price response had an unexpected shape.");
    }
    return response;
  }

  async getMarketIndicatorCandles(market: Market, assertOpen?: () => void, interval: "1d" | "1m" = "1d"): Promise<TossReadonlyResponse> {
    const count = interval === "1m" ? 1 : 2;
    const response = await this.getMarketContextResult(`market-indicator ${market} candles`,
      `/api/v1/market-indicators/${market}/candles`, { interval, count: String(count) }, assertOpen);
    const page = response.result;
    if (!isRecord(page) || !hasOnlyKeys(page, ["candles", "nextBefore"]) ||
      (page.nextBefore !== undefined && page.nextBefore !== null && typeof page.nextBefore !== "string")) {
      throw new TossOpenApiError("Toss market-indicator candle response had an unexpected shape.");
    }
    const rows = objectList(page.candles, MARKET_CANDLE_FIELDS);
    if (rows.length > count || rows.some((row) => !hasScalarValues(row))) {
      throw new TossOpenApiError("Toss market-indicator candle response exceeded its row limit.");
    }
    return response;
  }

  async getMarketInvestorTrading(market: Market, date: string, assertOpen?: () => void): Promise<TossReadonlyResponse> {
    if (!isIsoDate(date)) throw new TossOpenApiError("Toss market-investor date is outside the fixed read-only profile.");
    const response = await this.getMarketContextResult(`market-investor ${market}`,
      `/api/v1/market-indicators/${market}/investor-trading`, { interval: "1d", count: "1", until: date }, assertOpen);
    const result = response.result;
    if (!isRecord(result) || !hasOnlyKeys(result, ["nextUntil", "records"])) {
      throw new TossOpenApiError("Toss market-investor response had an unexpected shape.");
    }
    const records = objectList(result.records, ["date", "updatedAt", "individual", "foreigner", "institution", "otherCorporation"]);
    if (records.length > 1) throw new TossOpenApiError("Toss market-investor response exceeded the one-record limit.");
    for (const record of records) {
      if (!hasScalarValues(record, ["individual", "foreigner", "institution", "otherCorporation"])) {
        throw new TossOpenApiError("Toss market-investor record included nested content.");
      }
      for (const investor of ["individual", "foreigner", "institution", "otherCorporation"]) {
        const value = record[investor];
        if (value === undefined || value === null) continue;
        const allowed = investor === "institution" ? ["buyAmount", "sellAmount", "breakdown"] : ["buyAmount", "sellAmount"];
        if (!isRecord(value) || !hasOnlyKeys(value, allowed) || !hasScalarValues(value, ["breakdown"])) {
          throw new TossOpenApiError("Toss market-investor amount had an unexpected shape.");
        }
        if (value.breakdown === undefined || value.breakdown === null) continue;
        if (investor !== "institution" || !isRecord(value.breakdown) || !hasOnlyKeys(value.breakdown, MARKET_INVESTOR_BREAKDOWN_FIELDS)) {
          throw new TossOpenApiError("Toss institution breakdown had an unexpected shape.");
        }
        for (const amount of Object.values(value.breakdown)) {
          if (!isRecord(amount) || !hasOnlyKeys(amount, ["buyAmount", "sellAmount"]) || !hasScalarValues(amount)) {
            throw new TossOpenApiError("Toss institution breakdown amount had an unexpected shape.");
          }
        }
      }
    }
    return response;
  }

  async getMarketRankingStocks(symbols: readonly string[]): Promise<TossReadonlyResponse> {
    if (!this.configured || symbols.length < 1 || symbols.length > 20 || symbols.some((symbol) => !/^[0-9A-Z]{6}$/.test(symbol))) {
      throw new TossOpenApiError("Toss ranking metadata request is outside the fixed read-only profile.");
    }
    const response = await this.getMarketContextResult("ranking metadata", "/api/v1/stocks", { symbols: symbols.join(",") });
    const rows = objectList(response.result, STOCK_FIELDS);
    for (const row of rows) {
      if (!hasScalarValues(row, ["koreanMarketDetail"])) throw new TossOpenApiError("Toss ranking metadata included nested content.");
      const detail = row.koreanMarketDetail;
      if (detail === undefined || detail === null) continue;
      if (!isRecord(detail) || !hasOnlyKeys(detail, ["liquidationTrading", "nxtSupported", "krxTradingSuspended", "nxtTradingSuspended"]) ||
        !hasScalarValues(detail)) throw new TossOpenApiError("Toss Korean market metadata had an unexpected shape.");
    }
    return response;
  }

  async getFinalStockUniverse(market: TossStockUniverseMarket): Promise<TossReadonlyResponse> {
    if (!["KOSPI", "KOSDAQ", "KR_ETC"].includes(market)) {
      throw new TossOpenApiError("Toss stock-universe request is outside the fixed read-only profile.");
    }
    const response = await this.getMarketContextResult("stock universe", "/api/v1/stocks/all", { market });
    const rows = objectList(response.result, ["symbol", "name", "securityType", "isCommonShare", "isinCode"]);
    if (rows.some((row) => !["symbol", "name", "securityType", "isCommonShare", "isinCode"].every((key) => Object.hasOwn(row, key)) ||
      !hasScalarValues(row))) {
      throw new TossOpenApiError("Toss stock-universe item had an unexpected shape.",
        undefined, undefined, undefined, "invalid_provider_response");
    }
    return response;
  }

  async getSectorCalendar(marketCountry: TossSectorMarketCountry, date: string): Promise<TossReadonlyResponse> {
    if (!this.validSectorMarket(marketCountry) || !isIsoDate(date)) {
      throw new TossOpenApiError("Toss sector calendar request is outside the fixed read-only profile.");
    }
    return this.getSectorResult("sector calendar", `/api/v1/market-calendar/${marketCountry}`, { date });
  }

  async getSectorCatalog(): Promise<TossReadonlyResponse> {
    const response = await this.getSectorResult("sector catalog", "/api/v1/sectors");
    if (!isRecord(response.result) || !hasOnlyKeys(response.result, ["sectors"])) {
      throw new TossOpenApiError("Toss sector catalog response had an unexpected shape.", undefined, undefined, undefined, "invalid_provider_response");
    }
    const rows = objectList(response.result.sectors, SECTOR_FIELDS);
    if (rows.some((row) => !SECTOR_FIELDS.every((key) => Object.hasOwn(row, key)) ||
      typeof row.sectorId !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(row.sectorId) ||
      typeof row.name !== "string" || !row.name || !Number.isInteger(row.depth) ||
      ![0, 1, 2].includes(row.depth as number) ||
      (row.parentSectorId !== null && typeof row.parentSectorId !== "string"))) {
      throw new TossOpenApiError("Toss sector catalog item had an unexpected shape.", undefined, undefined, undefined, "invalid_provider_response");
    }
    return response;
  }

  async getSectorRankings(input: {
    marketCountry: TossSectorMarketCountry;
    duration: TossSectorDuration;
    type: TossSectorRankingType;
  }): Promise<TossReadonlyResponse> {
    if (!this.validSectorMarket(input.marketCountry) ||
      !(["1d", "1w", "1mo", "3mo", "6mo", "1y"] as string[]).includes(input.duration) ||
      !(["TOP_GAINERS", "MARKET_TRADING_AMOUNT"] as string[]).includes(input.type)) {
      throw new TossOpenApiError("Toss sector ranking request is outside the fixed read-only profile.");
    }
    const response = await this.getSectorResult("sector rankings", "/api/v1/sectors/rankings", {
      marketCountry: input.marketCountry, duration: input.duration, type: input.type,
    });
    if (!isRecord(response.result) || !hasOnlyKeys(response.result, ["rankings"])) {
      throw new TossOpenApiError("Toss sector rankings response had an unexpected shape.", undefined, undefined, undefined, "invalid_provider_response");
    }
    const rows = objectList(response.result.rankings, SECTOR_RANKING_FIELDS);
    if (rows.length > 100 || rows.some((row) => !SECTOR_RANKING_FIELDS.every((key) => Object.hasOwn(row, key)) ||
      !Number.isInteger(row.rank) || Number(row.rank) < 1 || Number(row.rank) > 100 ||
      typeof row.sectorId !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(row.sectorId) ||
      typeof row.name !== "string" || !row.name ||
      !this.validSectorDecimal(row.changeRate) || !this.validSectorDecimal(row.tradingAmount) ||
      !this.validSectorDecimal(row.marketCapitalization) ||
      row.currency !== "KRW")) {
      throw new TossOpenApiError("Toss sector ranking item had an unexpected shape.", undefined, undefined, undefined, "invalid_provider_response");
    }
    return response;
  }

  async getSector(input: { sectorId: string; marketCountry: TossSectorMarketCountry }): Promise<TossReadonlyResponse> {
    this.validateSectorLookup(input);
    const response = await this.getSectorResult("sector detail", `/api/v1/sectors/${encodeURIComponent(input.sectorId)}`, {
      marketCountry: input.marketCountry,
    });
    const detail = response.result;
    if (!isRecord(detail) || !hasOnlyKeys(detail, ["sectorId", "name", "depth", "parentSectorId", "summary", "performance"]) ||
      detail.sectorId !== input.sectorId || typeof detail.name !== "string" ||
      !Number.isInteger(detail.depth) || ![0, 1, 2].includes(detail.depth as number) ||
      (detail.parentSectorId !== null && typeof detail.parentSectorId !== "string") ||
      (detail.summary !== null && typeof detail.summary !== "string") ||
      !isRecord(detail.performance) || !hasOnlyKeys(detail.performance, ["changeRates"]) ||
      !Array.isArray(detail.performance.changeRates) || detail.performance.changeRates.length > 6 ||
      detail.performance.changeRates.some((item: unknown) => !isRecord(item) ||
        !hasOnlyKeys(item, ["duration", "changeRate"]) ||
        !(["1d", "1w", "1mo", "3mo", "6mo", "1y"] as string[]).includes(String(item.duration)) ||
        !this.validSectorDecimal(item.changeRate))) {
      throw new TossOpenApiError("Toss sector detail response had an unexpected shape.", undefined, undefined, undefined, "invalid_provider_response");
    }
    return response;
  }

  async getSectorStocks(input: { sectorId: string; marketCountry: TossSectorMarketCountry }): Promise<TossReadonlyResponse> {
    this.validateSectorLookup(input);
    const response = await this.getSectorResult("sector stocks",
      `/api/v1/sectors/${encodeURIComponent(input.sectorId)}/stocks`, { marketCountry: input.marketCountry });
    this.validateSectorList(response.result, "stocks", SECTOR_STOCK_FIELDS, true);
    return response;
  }

  async getSectorEtfs(input: { sectorId: string; marketCountry: TossSectorMarketCountry }): Promise<TossReadonlyResponse> {
    this.validateSectorLookup(input);
    const response = await this.getSectorResult("sector ETFs",
      `/api/v1/sectors/${encodeURIComponent(input.sectorId)}/etfs`, { marketCountry: input.marketCountry });
    this.validateSectorList(response.result, "etfs", SECTOR_ETF_FIELDS, false);
    return response;
  }

  private validSectorMarket(value: unknown): value is TossSectorMarketCountry {
    return value === "KR" || value === "US";
  }

  private validSectorDecimal(value: unknown): boolean {
    return value === null || (typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value)));
  }

  private validateSectorLookup(input: { sectorId: string; marketCountry: TossSectorMarketCountry }): void {
    if (!this.configured || typeof input.sectorId !== "string" ||
      !/^[A-Za-z0-9_-]{1,40}$/.test(input.sectorId) || !this.validSectorMarket(input.marketCountry)) {
      throw new TossOpenApiError("Toss sector request is outside the fixed read-only profile.");
    }
  }

  private validateSectorList(result: unknown, key: "stocks" | "etfs", fields: readonly string[], detailed: boolean): void {
    if (!isRecord(result) || !hasOnlyKeys(result, [key])) {
      throw new TossOpenApiError(`Toss sector ${key} response had an unexpected shape.`, undefined, undefined, undefined, "invalid_provider_response");
    }
    const rows = objectList(result[key], fields);
    if (rows.some((row) => !fields.every((field) => Object.hasOwn(row, field)) ||
      typeof row.symbol !== "string" || !row.symbol || typeof row.name !== "string" || !row.name ||
      (detailed && (typeof row.currency !== "string" ||
        ["volume", "tradingAmount", "marketCapitalization"].some((field) => !this.validSectorDecimal(row[field])))))) {
      throw new TossOpenApiError(`Toss sector ${key} item had an unexpected shape.`, undefined, undefined, undefined, "invalid_provider_response");
    }
  }

  private getSectorResult(action: string, path: string, params: Record<string, string> = {}): Promise<TossReadonlyResponse> {
    return this.getMarketContextResult(action, path, params, () => undefined, false);
  }

  async getKrxMarketCalendar(date: string): Promise<{ result: TossKrxMarketDay[]; rateLimit: Record<string, string> }> {
    if (!isIsoDate(date)) throw new TossOpenApiError("Toss KRX calendar request is outside the fixed read-only profile.");
    const response = await this.getMarketContextResult("KRX market calendar", "/api/v1/market-calendar/KR", { date });
    if (!isRecord(response.result)) {
      throw new TossOpenApiError("Toss KRX calendar response had an unexpected shape.", undefined, undefined, undefined, "invalid_provider_response");
    }
    const days: TossKrxMarketDay[] = [];
    for (const role of ["today", "previousBusinessDay", "nextBusinessDay"] as const) {
      const day = response.result[role];
      if (!isRecord(day) || typeof day.date !== "string" || !isIsoDate(day.date) || !Object.hasOwn(day, "integrated")) {
        throw new TossOpenApiError("Toss KRX calendar day had an unexpected shape.", undefined, undefined, undefined, "invalid_provider_response");
      }
      const integrated = day.integrated;
      let regularMarket: TossKrxMarketDay["regularMarket"] = null;
      if (integrated !== null) {
        if (!isRecord(integrated) || !hasOnlyKeys(integrated, ["preMarket", "regularMarket", "afterMarket"]) || !Object.hasOwn(integrated, "regularMarket")) {
          throw new TossOpenApiError("Toss KRX session response had an unexpected shape.", undefined, undefined, undefined, "invalid_provider_response");
        }
        const regular = integrated.regularMarket;
        if (regular !== null) {
          if (!isRecord(regular) || !hasOnlyKeys(regular, ["startTime", "endTime", "singlePriceAuctionStartTime"]) ||
            typeof regular.startTime !== "string" || typeof regular.endTime !== "string") {
            throw new TossOpenApiError("Toss KRX session interval shape was invalid.", undefined, undefined, undefined, "invalid_provider_response");
          }
          if (!isOffsetDateTime(regular.startTime)) {
            throw new TossOpenApiError("Toss KRX session start time format was invalid.", undefined, undefined, undefined, "invalid_provider_response");
          }
          if (!isOffsetDateTime(regular.endTime)) {
            throw new TossOpenApiError("Toss KRX session end time format was invalid.", undefined, undefined, undefined, "invalid_provider_response");
          }
          if (Date.parse(regular.startTime) >= Date.parse(regular.endTime)) {
            throw new TossOpenApiError("Toss KRX session interval order was invalid.", undefined, undefined, undefined, "invalid_provider_response");
          }
          regularMarket = { startTime: regular.startTime, endTime: regular.endTime };
        }
      }
      if (days.some((item) => item.date === day.date)) {
        throw new TossOpenApiError("Toss KRX calendar included duplicate dates.", undefined, undefined, undefined, "invalid_provider_response");
      }
      days.push({ date: day.date, regularMarket });
    }
    const today = days.find((day) => day.date === date);
    const previous = days.find((day) => day.date < date);
    const next = days.find((day) => day.date > date);
    if (!today || !previous || !next) {
      throw new TossOpenApiError("Toss KRX calendar order was invalid.", undefined, undefined, undefined, "invalid_provider_response");
    }
    return { result: days.sort((a, b) => a.date.localeCompare(b.date)), rateLimit: response.rateLimit };
  }

  private operatorGrantAttempted = false;
  private operatorTokenIssued = false;
  private readonly operatorApprovalIds = new Set<string>();
  private operatorTokenRejected = false;
  private operatorGrantRequest: Promise<boolean> | null = null;
  async ensureSectorOperatorSession(approval: TossOperatorApproval): Promise<boolean> {
    if (!approval || !/^[a-f0-9]{64}$/.test(approval.approvalId) || typeof approval.assertOpen !== "function") {
      throw new TypeError("Invalid Toss operator approval.");
    }
    approval.assertOpen();
    if (this.operatorGrantRequest) return this.operatorGrantRequest;
    const pending = this.ensureApprovedOperatorSession(approval);
    this.operatorGrantRequest = pending;
    try {
      return await pending;
    } finally {
      if (this.operatorGrantRequest === pending) this.operatorGrantRequest = null;
    }
  }

  private async ensureApprovedOperatorSession(approval: TossOperatorApproval): Promise<boolean> {
    if (!this.configured || this.now() < this.nextBorrowedSessionInvalidation) return false;
    try {
      if (await this.existingToken()) return true;
      approval.assertOpen();
      if (this.operatorTokenRejected) return false;
      if (this.operatorGrantAttempted) {
        if (!this.operatorTokenIssued || !this.token || this.token.expiresAt > this.now() ||
            this.operatorApprovalIds.has(approval.approvalId)) return false;
      }
      const claim=this.operatorGrantJournal?.claim(approval.approvalId,this.now(),approval.recurringDay);
      if(!claim)return false;
      this.operatorGrantAttempted = true;
      this.operatorApprovalIds.add(approval.approvalId);
      approval.assertOpen();
      const token=await this.getToken(false, true);
      if(!this.operatorGrantJournal?.complete(claim,token.expiresAt,this.now())) {
        this.operatorTokenRejected=true;
        this.token=null;
        return false;
      }
      this.operatorTokenIssued = true;
      return true;
    } catch {
      return false;
    }
  }

  rejectOperatorSession(): void {
    this.operatorTokenRejected = true;
    this.operatorGrantJournal?.reject?.(this.now());
    this.token = null;
  }

  async openPaperOrderbookSocket(diagnostic?:(event:Record<string,unknown>)=>void, permitsOpen?:()=>boolean): Promise<import("ws").default | null> {
    if (!this.configured || !this.config.liveEnabled) return null;
    const token = await this.existingToken(false);
    if (!token) return null;
    let WebSocket:typeof import("ws").default;
    try {
      ({default:WebSocket}=await import("ws"));
      if (typeof WebSocket !== "function") throw new TypeError("Invalid WebSocket module");
    } catch(error) {
      diagnostic?.(socketEvidence("import",error));
      throw new PaperSocketImportError("WebSocket module unavailable before handshake");
    }
    if (permitsOpen && !permitsOpen()) return null;
    if (this.token !== token || token.expiresAt - this.now() <= 30_000) return null;
    // A fixed WSS origin, with the existing token used only for this in-process handshake.
    try { return new WebSocket("wss://openapi-ws.tossinvest.com/ws/v1", {
      headers: { authorization: "Bearer " + token.accessToken },
      followRedirects: false,
      handshakeTimeout: 10_000,
      maxPayload: 64 * 1024,
      perMessageDeflate: false,
    }); } catch(error) { diagnostic?.(socketEvidence("constructor",error)); throw error; }
  }

  async borrowPaperOrderbook(symbol: string, observe?: ObservePaperOrderbook, allowed?: () => boolean): Promise<PaperOrderbookQuote | null> {
    if (!/^[A-Z0-9]{6}$/.test(symbol)) throw new TypeError("Invalid paper orderbook symbol");
    if (!this.configured || !this.config.liveEnabled) {
      observe?.("live_disabled", null);
      return null;
    }
    const token = await this.existingToken(false);
    if (!token) {
      observe?.("existing_session_unavailable", null);
      return null;
    }
    const url = new URL("/api/v1/orderbook", TOSS_OPENAPI_BASE_URL);
    url.searchParams.set("symbol", symbol);
    // This read does not use the grant, reissue, or token-invalidation paths.
    let http: number | null = null;
    if (allowed && !allowed()) { observe?.("request_not_started", null); return null; }
    const { payload } = await this.get(url,token.accessToken,"paper orderbook",false,status => {
      http = status;
      observe?.("provider_response", http);
    });
    const value = payload.result;
    if (!isRecord(value) || value.currency !== "KRW" ||
        typeof value.timestamp !== "string" || !isOffsetDateTime(value.timestamp)) {
      observe?.("provider_contract_rejected", http);
      return null;
    }
    const age = this.now() - Date.parse(value.timestamp);
    if (age < 0 || age > 4_000) {
      observe?.("provider_timestamp_rejected", http);
      return null;
    }
    function top(rows: unknown, bid: boolean) {
      if (!Array.isArray(rows) || rows.length < 1 || rows.length > 20) return null;
      let best: { price: number; size: number } | null = null;
      const seen = new Set<number>();
      for (const row of rows) {
        if (!isRecord(row) || typeof row.price !== "string" || !/^\d+$/.test(row.price) ||
            typeof row.volume !== "string" || !/^\d+$/.test(row.volume)) return null;
        const price = Number(row.price), size = Number(row.volume);
        if (!Number.isSafeInteger(price) || !Number.isSafeInteger(size) || price > 10**10 || size > 10**10) return null;
        if (price === 0 || size === 0) continue;
        if (seen.has(price)) return null;
        seen.add(price);
        if (!best || (bid ? price > best.price : price < best.price)) best = { price, size };
      }
      return best;
    }
    const bid = top(value.bids,true), ask = top(value.asks,false);
    if (!bid || !ask || bid.price >= ask.price) {
      const reason:PaperOrderbookRejectReason=!bid&&!ask?"BOTH_INVALID":!bid?"BID_INVALID":!ask?"ASK_INVALID":"CROSSED_OR_LOCKED";
      observe?.("provider_book_rejected", http, reason);
      return null;
    }
    observe?.("provider_book_validated", http);
    return { symbol, timestamp:value.timestamp, market:"TOSS_KR_INTEGRATED",
             bid:bid.price, bidSize:bid.size, ask:ask.price, askSize:ask.size };
  }

  async hasExistingToken(): Promise<boolean> {
    return (await this.existingToken()) !== null;
  }

  async ensureMarketSummarySession(assertOpen: () => void): Promise<boolean> {
    assertOpen();
    if (!this.configured || this.now() < this.nextBorrowedSessionInvalidation) return false;
    // Use the same cached token and in-flight request as the Top2 price path.
    // Production explicit-grant-only clients do not mint here.
    await this.getToken();
    assertOpen();
    return true;
  }

  private async existingToken(includePending = true): Promise<TossToken | null> {
    if (this.token && this.token.expiresAt - this.now() > 30_000) return this.token;
    if (!includePending) return null;
    const pending = await this.tokenRequest;
    return pending && pending.expiresAt - this.now() > 30_000 ? pending : null;
  }

  private async getMarketContextResult(action: string, path: string, params: Record<string, string>, assertOpen?: () => void, invalidateBorrowedTokenOn401 = true): Promise<TossReadonlyResponse> {
    if (!this.configured) throw new TossOpenApiError("Toss market-context request is not configured.");
    const url = new URL(path, TOSS_OPENAPI_BASE_URL);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    if (!assertOpen) {
      const response = await this.getWithToken(action, url);
      return { result: response.payload.result, rateLimit: response.rateLimit };
    }
    assertOpen();
    const token = await this.existingToken();
    assertOpen();
    if (!token) throw new TossOpenApiError("Existing Toss session is unavailable.");
    try {
      const response = await this.get(url, token.accessToken, action);
      return { result: response.payload.result, rateLimit: response.rateLimit };
    } catch (error) {
      // Borrowers never grant or retry; an owner 401 blocks future operator renewals.
      const now = this.now();
      if (error instanceof TossOpenApiError && error.statusCode === 401 &&
          this.config.explicitGrantOnly && this.operatorTokenIssued) this.operatorTokenRejected = true;
      if (invalidateBorrowedTokenOn401 && error instanceof TossOpenApiError && error.statusCode === 401 &&
          this.token === token && now >= this.nextBorrowedSessionInvalidation) {
        this.token = null;
        if (this.config.explicitGrantOnly && this.operatorTokenIssued) this.operatorTokenRejected = true;
        this.nextBorrowedSessionInvalidation = now + 15 * 60_000;
      }
      throw error;
    }
  }

  private async getWithToken(action: string, url: URL, captureProviderCode = false): Promise<{ payload: TossPayload; rateLimit: Record<string, string> }> {
    const failedToken = await this.getToken(captureProviderCode);
    try {
      return await this.get(url, failedToken.accessToken, action, captureProviderCode);
    } catch (error) {
      if (!(error instanceof TossOpenApiError) || error.statusCode !== 401) throw error;
      if (this.token === failedToken) {
        this.token = null;
        if (this.operatorTokenIssued) this.operatorTokenRejected = true;
      }
      throw error;
    }
  }

  private async getToken(captureProviderCode = false, approvedOperatorGrant = false): Promise<TossToken> {
    if (this.token && this.token.expiresAt - this.now() > 30_000) return this.token;
    if (this.tokenRequest) return this.tokenRequest;
    if (this.config.explicitGrantOnly && !approvedOperatorGrant) {
      throw new TossOpenApiError("Existing Toss session is unavailable.",undefined,undefined,undefined,"provider_unavailable");
    }
    this.tokenRequest = (async () => {
      const body = new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.config.clientId ?? "",
        client_secret: this.config.clientSecret ?? "",
      });
      const { payload } = await this.request(new URL("/oauth2/token", TOSS_OPENAPI_BASE_URL), {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
        body,
      }, "token request", captureProviderCode);
      if (typeof payload.access_token !== "string" || !payload.access_token ||
        typeof payload.token_type !== "string" || payload.token_type.toLowerCase() !== "bearer" ||
        !Number.isSafeInteger(payload.expires_in) || Number(payload.expires_in) <= 0) {
        throw new TossOpenApiError("Toss token response had an unexpected shape.");
      }
      const token = { accessToken: payload.access_token, expiresAt: this.now() + Number(payload.expires_in) * 1000 };
      this.token = token;
      return token;
    })();
    try {
      return await this.tokenRequest;
    } finally {
      this.tokenRequest = null;
    }
  }

  private async get(url: URL, accessToken: string, action: string, captureProviderCode = false, observeHttp?: (status: number) => void) {
    try {
      return await this.request(url, {
        method: "GET",
        headers: { accept: "application/json", authorization: `Bearer ${accessToken}` },
      }, action, captureProviderCode, observeHttp);
    } catch(error) {
      // A late 401 from an expired old token must not poison a different new token.
      if(error instanceof TossOpenApiError&&error.statusCode===401&&this.operatorTokenIssued&&this.token?.accessToken===accessToken){
        this.operatorTokenRejected=true;
        this.operatorGrantJournal?.reject?.(this.now());
      }
      throw error;
    }
  }

  private async request(url: URL, init: RequestInit, action: string, captureProviderCode = false, observeHttp?: (status: number) => void): Promise<{ payload: TossPayload; rateLimit: Record<string, string> }> {
    if (url.origin !== TOSS_OPENAPI_BASE_URL) throw new TossOpenApiError("Toss request origin is outside the official allowlist.");
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        ...init,
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(this.config.timeoutSeconds * 1000),
      });
    } catch (error) {
      const reason = error instanceof Error && error.name === "TimeoutError" ? "provider_timeout" : "provider_unavailable";
      throw new TossOpenApiError(`Toss ${action} failed (transport error).`, undefined, undefined, undefined, reason);
    }
    observeHttp?.(response.status);
    const limits = rateLimit(response.headers);
    if (!response.ok) {
      const providerCode = captureProviderCode ? await safeProviderCode(response, [this.config.clientId, this.config.clientSecret, this.token?.accessToken]) : undefined;
      if (!captureProviderCode) await response.body?.cancel().catch(() => undefined);
      throw new TossOpenApiError(`Toss ${action} failed (HTTP ${response.status}).`, response.status, limits.retry_after, providerCode);
    }
    return { payload: await readBoundedJson(response, action), rateLimit: limits };
  }
}

async function safeProviderCode(response: Response, privateValues: (string | null | undefined)[]): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 8192) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    return undefined;
  } finally {
    reader.releaseLock();
  }
  try {
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const payload: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!isRecord(payload)) return undefined;
    const nestedError = payload.error;
    const rawCode = typeof payload.code === "string" ? payload.code : typeof nestedError === "string" ? nestedError :
      isRecord(nestedError) && typeof nestedError.code === "string" ? nestedError.code : undefined;
    if (!rawCode || !/^[A-Za-z0-9._-]{1,100}$/.test(rawCode) || privateValues.includes(rawCode)) return undefined;
    return rawCode;
  } catch {
    return undefined;
  }
}

// Production readers share one in-process explicit-grant-only client. A
// separately approved operator window owns token issuance; ordinary readers borrow.
const mainTossClientKey = Symbol.for("kr-report.main-toss-client");
const tossProcess = globalThis as typeof globalThis & { [mainTossClientKey]?: TossOpenApiClient };

export function mainTossClient(): TossOpenApiClient {
  const existing=tossProcess[mainTossClientKey];
  if(existing)return existing;
  const localAppData=process.env.LOCALAPPDATA?.trim() ?? "";
  const grantJournal=isAbsolute(localAppData) && /^[A-Za-z]:[\\/]/.test(localAppData)
    ? createTossOperatorGrantJournal(join(localAppData,"StockMonitor","TossAuth")) : undefined;
  return tossProcess[mainTossClientKey]=new TossOpenApiClient({ ...readTossOpenApiConfig(), explicitGrantOnly: true },fetch,Date.now,grantJournal);
}

function isOffsetDateTime(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  return Number.isFinite(Date.parse(value));
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

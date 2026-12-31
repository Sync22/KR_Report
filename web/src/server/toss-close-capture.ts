
import "server-only";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parsePreliminaryClose, type PreliminaryClose } from "../domain/preliminary-market-close.ts";

const metrics = ["kospi", "kosdaq", "foreignFlow"] as const;
type Metric = typeof metrics[number];
type Response = { result: unknown };
type CloseClient = {
  hasExistingToken(): Promise<boolean>;
  getSectorCalendar(market: "KR", date: string): Promise<Response>;
  getMarketIndicatorCandles(market: "KOSPI" | "KOSDAQ", assertOpen: () => void): Promise<Response>;
  getMarketInvestorTrading(market: "KOSPI", date: string, assertOpen: () => void): Promise<Response>;
};
type Options = { path: string; now?: () => Date; paused: (date: string) => boolean };
type Receipt = { state: string; date: string; missing?: Metric[] };
const offset = 9 * 3600_000;
const bucketMs = 5 * 60_000;
const shifted = (at: number) => new Date(at + offset).toISOString();
const day = (at: number) => shifted(at).slice(0,10);
const object = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const rows = (value: unknown) => Array.isArray(value) ? value.map(object) : [];
const instant = (value: unknown) => typeof value === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
const numeric = (value: unknown) => {
  const num = typeof value === "number" ? value : typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
  return Number.isFinite(num) ? num : NaN;
};
function project(metric: Metric, response: unknown, date: string, previous: string, close: number, now: number) {
  const capturedAt = new Date(now).toISOString();
  const raw = object(response);
  if (metric === "foreignFlow") {
    const found = rows(raw.records).filter(r => r.date === date);
    if (found.length !== 1) return null;
    const source = instant(found[0].updatedAt);
    const foreigner = object(found[0].foreigner);
    const buy = numeric(foreigner.buyAmount), sell = numeric(foreigner.sellAmount);
    if (!(source >= close && source <= now && day(source) === date) ||
        !Number.isSafeInteger(buy) || !Number.isSafeInteger(sell) || buy < 0 || sell < 0) return null;
    return { value: buy - sell, capturedAt, sourceAt: new Date(source).toISOString() };
  }
  const get = (d: string) => rows(raw.candles)
    .filter(r => {const at=instant(r.timestamp); return at <= now && day(at) === d;})
    .map(r => numeric(r.closePrice)).filter(n => n > 0);
  const today = get(date), yesterday = get(previous);
  if (today.length !== 1 || yesterday.length !== 1) return null;
  const change = (today[0] / yesterday[0] - 1) * 100;
  return Number.isFinite(change) && Math.abs(change) <= Number.MAX_SAFE_INTEGER / 1e8
    ? { value: Number(change.toFixed(8)), capturedAt } : null;
}
function write(path: string, payload: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    const bytes = JSON.stringify(payload) + "\n";
    writeFileSync(temporary, bytes, { encoding: "utf8", flag: "wx", mode: 0o600, flush: true });
    renameSync(temporary, path);
    if (readFileSync(path, "utf8") !== bytes) throw Error("PRELIMINARY_READBACK_FAILED");
  } finally { try { unlinkSync(temporary); } catch { /* already moved */ } }
}
function retryAt(value: unknown, now: number) {
  const text = typeof value === "string" || typeof value === "number" ? String(value) : "";
  const retry = /^\d+$/.test(text) ? now + Number(text) * 1_000 : Date.parse(text);
  return Math.max(now + bucketMs, Number.isFinite(retry) ? retry : 0);
}

export function createCloseCollector(client: CloseClient, options: Options) {
  const clock = options.now ?? (() => new Date());
  let pending: Promise<Receipt> | undefined;
  let attemptedBucket = -1;
  let calendar: { date: string; previous: string; close: number } | undefined;
  let retryUntil = -1;

  async function run(): Promise<Receipt> {
    if (!Number.isFinite(clock().getTime())) throw Error("CLOCK_UNVERIFIED");
    const now = clock().getTime(), date = day(now);
    const start = Date.parse(date + "T16:05:00+09:00"), end = Date.parse(date + "T19:10:00+09:00");
    const receipt = (state: string, missing?: Metric[]) => ({ state, date, missing });
    if (now < start || now >= end) return receipt("OUTSIDE");
    if (now < retryUntil) return receipt("RETRY_WAIT");
    const bucket = Math.floor(now / bucketMs);
    if (attemptedBucket === bucket) return receipt("ALREADY_ATTEMPTED");
    attemptedBucket = bucket;
    if (options.paused(date)) return receipt("PAUSED");
    let saved: Record<string, unknown> = {};
    try {
      const raw = readFileSync(options.path);
      if (raw.byteLength <= 4096) saved = object(JSON.parse(raw.toString("utf8")));
    } catch { /* no valid snapshot */ }
    const values: PreliminaryClose = parsePreliminaryClose(saved, date, now)
      ?? { kospi: null, kosdaq: null, foreignFlow: null };
    const savedRetry = saved.date === date ? instant(saved.retryAfter) : NaN;
    if (savedRetry > now) return receipt("RETRY_WAIT");
    const directory = join(dirname(options.path), "preliminary-attempts", date);
    mkdirSync(directory, { recursive:true, mode:0o700 });
    if (lstatSync(directory).isSymbolicLink() || lstatSync(dirname(directory)).isSymbolicLink()) return receipt("UNSAFE_DIRECTORY");
    const guardPath = join(directory, "gate.json");
    if (existsSync(guardPath)) {
      const meta = lstatSync(guardPath);
      if (!meta.isFile() || meta.isSymbolicLink() || meta.size>4096) return receipt("INVALID_GATE");
      const prior = object(JSON.parse(readFileSync(guardPath,"utf8")));
      if (prior.date!==date || !Number.isSafeInteger(prior.bucket) || Number(prior.bucket)>bucket) return receipt("INVALID_GATE");
      if (prior.state==="UNAUTHORIZED" || prior.state==="FORBIDDEN" || prior.state==="NOT_TRADING_DAY")
        return receipt(prior.state);
      if (prior.retryAfter && !Number.isFinite(instant(prior.retryAfter))) return receipt("INVALID_GATE");
      if (instant(prior.retryAfter)>now) return receipt("RETRY_WAIT");
    }
    if (!await client.hasExistingToken()) return receipt("NO_SESSION");
    try {
      writeFileSync(join(directory,String(bucket)+".claim"), JSON.stringify({date,bucket,at:new Date(now).toISOString()}),
        {flag:"wx",mode:0o600,flush:true});
    } catch(error) {
      if (object(error).code==="EEXIST") return receipt("ALREADY_ATTEMPTED");
      throw error;
    }

    const assertOpen = () => {
      const current = clock().getTime();
      if (current < now || current >= end || Math.floor(current / bucketMs)!==bucket)
        throw new Error("Preliminary-close capture window closed");
    };
    let status = "PARTIAL", changed = false, backoff: string | undefined;
    const handle = (error: unknown) => {
      const { statusCode, retryAfter } = object(error);
      if (statusCode === 429 || (typeof statusCode==="number" && statusCode>=500 && statusCode<600 && retryAfter)) {
        retryUntil = retryAt(retryAfter, clock().getTime());
        if (retryUntil <= 8.64e15) backoff = new Date(retryUntil).toISOString();
        write(guardPath,{date,bucket,state:"RATE_LIMITED",retryAfter:backoff});
        return "RATE_LIMITED";
      }
      const code=statusCode === 401 ? "UNAUTHORIZED" : statusCode === 403 ? "FORBIDDEN" : "PROVIDER_ERROR";
      write(guardPath,{date,bucket,state:code});
      return code;
    };
    try {
      if (calendar?.date !== date) {
        assertOpen();
        const response = object((await client.getSectorCalendar("KR", date)).result);
        const today = object(response.today), previous = object(response.previousBusinessDay);
        if (today.date !== date || today.integrated === undefined) return receipt("INVALID_CALENDAR");
        if (today.integrated === null) {
          write(guardPath,{date,bucket,state:"NOT_TRADING_DAY"});
          return receipt("NOT_TRADING_DAY");
        }
        const integrated = object(today.integrated);
        if (!Object.hasOwn(integrated, "regularMarket")) return receipt("INVALID_CALENDAR");
        if (integrated.regularMarket === null) {
          write(guardPath,{date,bucket,state:"NOT_TRADING_DAY"});
          return receipt("NOT_TRADING_DAY");
        }
        const close = instant(object(integrated.regularMarket).endTime);
        if (!(close > 0 && day(close) === date) || typeof previous.date !== "string" ||
            !/^\d{4}-\d\d-\d\d$/.test(previous.date) || previous.date >= date) return receipt("INVALID_CALENDAR");
        calendar = { date, previous: previous.date, close };
      }
      if (now < calendar.close + 35 * 60_000) return receipt("BEFORE_CLOSE");
    } catch (error) { return receipt(handle(error)); }

    const earliestCapture = Math.max(start, calendar.close + 35 * 60_000);
    for (const metric of metrics) {
      const value = values[metric];
      if (!value) continue;
      const captured = instant(value.capturedAt);
      const source = instant(value.sourceAt);
      if (captured < earliestCapture || (metric === "foreignFlow" && !(source >= calendar.close && source <= captured))) {
        values[metric] = null;
        changed = true;
      }
    }
    if (metrics.every(metric => values[metric] !== null)) return receipt("COMPLETE");
    for (const metric of metrics) {
      if (values[metric] !== null) continue;
      try {
        assertOpen();
        const response = metric === "foreignFlow"
          ? await client.getMarketInvestorTrading("KOSPI", date, assertOpen)
          : await client.getMarketIndicatorCandles(metric === "kospi" ? "KOSPI" : "KOSDAQ", assertOpen);
        assertOpen();
        const value = project(metric, response.result, date, calendar.previous, calendar.close, clock().getTime());
        if (value) {
          values[metric] = value;
          // A later field can time out or crash. Checkpoint each valid field before the next GET.
          write(options.path, {version:1,date,...values});
          changed = false;
        }
      } catch (error) {
        status = handle(error);
        if (status !== "PROVIDER_ERROR") break;
      }
    }
    if (changed || backoff) write(options.path, { version: 1, date, ...values, ...(backoff ? { retryAfter: backoff } : {}) });
    const missing = metrics.filter(metric => values[metric] === null);
    return receipt(missing.length ? status : "CAPTURED", missing);
  }

  return () => {
    if (pending) return pending;
    pending = run().finally(() => { pending = undefined; });
    return pending;
  };
}

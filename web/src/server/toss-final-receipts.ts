import { createHash } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { rankedSymbols, type FinalPacket, type FinalReceiptEvent } from "./toss-final-collect.ts";

const maxReceiptBytes = 8 * 1024 * 1024;
const maxReceiptsPerAttempt = 512;
const digest = /^[A-F0-9]{64}$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const keyPattern = /^(calendar|ranking|metadata|indices|candles:(KOSPI|KOSDAQ)|flow:(KOSPI|KOSDAQ)|universe:(KOSPI|KOSDAQ|KR_ETC)|price:[0-9A-Z]{6}|price-batch:[0-9A-Z]{6}(?:,[0-9A-Z]{6})?|investor:[0-9A-Z]{6}|session)$/;
const symbolOrIndex = /^(?:[0-9A-Z]{6}|KOSPI|KOSDAQ)$/;
const safeCode = /^[A-Z][A-Z0-9_:-]{1,96}$/;
const privateKeys = new Set(["accesstoken", "authorization", "bearer", "clientsecret", "apikey",
  "headers", "secret", "token", "credentials", "password"]);
const transientErrors = /^(HTTP_429|HTTP_5\d\d|PROVIDER_TIMEOUT|PROVIDER_UNAVAILABLE)$/;
const states = new Set(["COLLECTED", "PARTIAL", "NO_SESSION", "HOLIDAY", "INVALID_CALENDAR",
  "OUTSIDE_WINDOW", "UNAUTHORIZED", "FORBIDDEN", "RATE_LIMITED", "FAILED"]);

export type FinalReceiptResume = {
  responses: Partial<FinalPacket["responses"]>;
  errors: FinalPacket["errors"];
  retryKeys: string[];
  state?: FinalPacket["state"];
};
export type FinalReceiptRecovery = {
  resume: FinalReceiptResume | null;
  terminalState?: "UNAUTHORIZED" | "FORBIDDEN";
  deferredUntil?: number;
};

type Envelope = {
  schema: 1;
  date: string;
  runAttempt: number;
  rosterSha256: string | null;
  cohortSha256: string;
  event: FinalReceiptEvent;
};

export class FinalReceiptError extends Error {
  readonly code: "RECEIPT_PERSIST_FAILED" | "RECEIPT_INVALID" | "RECEIPT_COHORT_CHANGED" | "RECEIPT_STORAGE_UNAVAILABLE";
  constructor(code: FinalReceiptError["code"]) {
    super(code);
    this.name = "FinalReceiptError";
    this.code = code;
  }
}

function plain(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function safeValue(value: unknown, depth = 0): boolean {
  if (depth > 24) return false;
  if (Array.isArray(value)) return value.length <= 100_000 && value.every(item => safeValue(item, depth + 1));
  if (!plain(value)) return value === null || typeof value === "boolean" ||
    typeof value === "string" && value.length <= 1_000_000 ||
    typeof value === "number" && Number.isFinite(value);
  return Object.entries(value).every(([key, item]) =>
    !privateKeys.has(key.toLowerCase().replace(/[-_]/g, "")) && safeValue(item, depth + 1));
}

function isReceiptEvent(value: unknown, date: string): value is FinalReceiptEvent {
  if (!plain(value) || value.schemaVersion !== 1 || value.date !== date ||
      !keyPattern.test(String(value.key ?? "")) || !Number.isSafeInteger(value.sequence) ||
      Number(value.sequence) < 1 || Number(value.sequence) > maxReceiptsPerAttempt ||
      !Number.isSafeInteger(value.requestAttempt) || Number(value.requestAttempt) < 1 ||
      typeof value.request !== "string" || !/^[A-Za-z0-9_.:-]{1,96}$/.test(value.request) ||
      !Array.isArray(value.units) || value.units.length > 64 ||
      value.units.some(item => typeof item !== "string" || !/^[A-Za-z0-9_.:-]{1,96}$/.test(item)) ||
      !Array.isArray(value.symbols) || value.symbols.length > 500 ||
      value.symbols.some(item => typeof item !== "string" || !symbolOrIndex.test(item)) ||
      !(value.market === null || typeof value.market === "string" && /^[A-Z0-9_:-]{1,32}$/.test(value.market)) ||
      !timestampPattern.test(String(value.at ?? "")) || !Number.isFinite(Date.parse(String(value.at))) ||
      !timestampPattern.test(String(value.requestedAt ?? "")) || !Number.isFinite(Date.parse(String(value.requestedAt))) ||
      value.event !== "response" && value.event !== "error" || !plain(value.providerTime)) return false;
  if (!["PRESENT", "UNREPORTED", "INVALID", "MIXED", "NO_RESPONSE"].includes(String(value.providerTime.state)) ||
      !Array.isArray(value.providerTime.values) || value.providerTime.values.length > 512 ||
      value.providerTime.values.some(item => !plain(item) || typeof item.path !== "string" ||
        !/^[A-Za-z0-9_.:[\]-]{1,128}$/.test(item.path) || typeof item.value !== "string" ||
        !timestampPattern.test(item.value) || !Number.isFinite(Date.parse(item.value)))) return false;
  if (value.event === "response") {
    if (!safeValue(value.result) || value.providerTime.state === "NO_RESPONSE") return false;
  } else if (Object.hasOwn(value, "result") || typeof value.errorCode !== "string" || !safeCode.test(value.errorCode) ||
      value.providerTime.state !== "NO_RESPONSE") return false;
  if (value.httpStatus !== undefined && (!Number.isSafeInteger(value.httpStatus) ||
      Number(value.httpStatus) < 100 || Number(value.httpStatus) > 599)) return false;
  if (value.retryAfterSeconds !== undefined && (!Number.isSafeInteger(value.retryAfterSeconds) ||
      Number(value.retryAfterSeconds) < 0 || Number(value.retryAfterSeconds) > 86_400)) return false;
  if (value.state !== undefined && !states.has(String(value.state))) return false;
  return true;
}

function assertOwnedLock(directory: string) {
  try {
    const path = join(directory, ".lock"), info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) throw new Error();
    const lock = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!plain(lock) || lock.pid !== process.pid) throw new Error();
  } catch { throw new FinalReceiptError("RECEIPT_PERSIST_FAILED"); }
}

function ensurePrivateDirectory(path: string) {
  try {
    if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 });
    const info = lstatSync(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error();
  } catch { throw new FinalReceiptError("RECEIPT_PERSIST_FAILED"); }
}

function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").toUpperCase();
}

function basisFor(event: FinalReceiptEvent) {
  const k=event.key;
  const timeMeaning=k==="calendar"?"SESSION_BOUNDARIES":k==="ranking"?"RANKING_COMPUTED":
    k.startsWith("candles:")?"DAILY_PERIOD_LABEL":k==="indices"?"INDEX_SOURCE_TIME":
    k.startsWith("investor:")||k.startsWith("flow:")?"RECORD_UPDATED":
    k.startsWith("price-batch:")?"LAST_PRICE_SOURCE_TIME":"REFERENCE_METADATA";
  return {timeMeaning,requestedScope:k==="ranking"?"KR_MARKET_TRADING_AMOUNT_REALTIME_TOP20":
    k.startsWith("universe:")?"TOSS_LISTED_SECURITIES_NOT_OFFICIAL_KRX_ROSTER":
    k.startsWith("investor:")?"KR_INTEGRATED_INVESTOR_VOLUME":
    k.startsWith("flow:")?"MARKET_INVESTOR_AMOUNTS":k.startsWith("candles:")?"INDEX_1D":"AS_REPORTED",
    sourceTimestampInferred:false,canonical:false,fillEligible:false};
}

function envelopeBytes(envelope: Envelope) {
  const evidence={...envelope,basis:basisFor(envelope.event)};
  const bytes = Buffer.from(JSON.stringify({...evidence,evidenceSha256:fingerprint(evidence)}) + "\n", "utf8");
  if (bytes.byteLength > maxReceiptBytes) throw new FinalReceiptError("RECEIPT_PERSIST_FAILED");
  return bytes;
}

export function persistFinalReceipt(
  directory: string,
  date: string,
  runAttempt: number,
  rosterSha256: string | null,
  event: FinalReceiptEvent,
  cohort: readonly string[] = [],
) {
  if (!datePattern.test(date) || !Number.isSafeInteger(runAttempt) || runAttempt < 1 || runAttempt > 99 ||
      !(rosterSha256 === null || digest.test(rosterSha256)))
    throw new FinalReceiptError("RECEIPT_PERSIST_FAILED");
  const normalizedEvent = event.event === "response" && event.result === undefined ? { ...event, result: null } : event;
  if (!isReceiptEvent(normalizedEvent, date)) throw new FinalReceiptError("RECEIPT_PERSIST_FAILED");
  assertOwnedLock(directory);
  const receiptsRoot = join(directory, "receipts");
  ensurePrivateDirectory(receiptsRoot);
  const attemptRoot = join(receiptsRoot, "attempt-" + String(runAttempt).padStart(2, "0"));
  ensurePrivateDirectory(attemptRoot);
  const name = "receipt-" + String(normalizedEvent.sequence).padStart(5, "0") + ".json";
  const destination = join(attemptRoot, name);
  const bytes = envelopeBytes({ schema: 1, date, runAttempt, rosterSha256,cohortSha256:fingerprint(cohort),event: normalizedEvent });
  if (existsSync(destination)) {
    try {
      const info = lstatSync(destination);
      if (info.isFile() && !info.isSymbolicLink() && readFileSync(destination).equals(bytes)) return;
    } catch { /* report a single safe code below */ }
    throw new FinalReceiptError("RECEIPT_INVALID");
  }
  const temporary = destination + "." + process.pid + "." + Math.random().toString(36).slice(2) + ".tmp";
  let fd: number | undefined;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (existsSync(destination)) throw new FinalReceiptError("RECEIPT_INVALID");
    renameSync(temporary, destination);
  } catch (error) {
    if (error instanceof FinalReceiptError) throw error;
    const code = (error as NodeJS.ErrnoException)?.code;
    throw new FinalReceiptError(code && ["EACCES","EBUSY","EPERM","EMFILE","ENOSPC","EIO"].includes(code)
      ? "RECEIPT_STORAGE_UNAVAILABLE" : "RECEIPT_PERSIST_FAILED");
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(temporary); } catch { /* already atomically renamed */ }
  }
}

function listAttemptReceipts(directory: string, attempt: number) {
  const parent=join(directory,"receipts");
  if(existsSync(parent)&&lstatSync(parent).isSymbolicLink())throw new FinalReceiptError("RECEIPT_INVALID");
  const root = join(directory, "receipts", "attempt-" + String(attempt).padStart(2, "0"));
  if (!existsSync(root)) return [];
  const info = lstatSync(root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new FinalReceiptError("RECEIPT_INVALID");
  const names = readdirSync(root).sort();
  if (names.length > maxReceiptsPerAttempt + 32) throw new FinalReceiptError("RECEIPT_INVALID");
  const output: Envelope[] = [];
  for (const name of names) {
    if (name.endsWith(".tmp")) continue;
    if (!/^receipt-\d{5}\.json$/.test(name)) throw new FinalReceiptError("RECEIPT_INVALID");
    const path = join(root, name), file = lstatSync(path);
    if (!file.isFile() || file.isSymbolicLink() || file.size > maxReceiptBytes) throw new FinalReceiptError("RECEIPT_INVALID");
    let value: unknown;
    try { value = JSON.parse(readFileSync(path, "utf8")); }
    catch { throw new FinalReceiptError("RECEIPT_INVALID"); }
    if (!plain(value) || value.schema !== 1 || value.runAttempt !== attempt ||
        typeof value.date !== "string" || !datePattern.test(value.date) ||
        !(value.rosterSha256 === null || typeof value.rosterSha256 === "string" && digest.test(value.rosterSha256)) ||
        !isReceiptEvent(value.event, value.date) ||
        name !== "receipt-" + String(value.event.sequence).padStart(5, "0") + ".json")
      throw new FinalReceiptError("RECEIPT_INVALID");
    const {evidenceSha256,...unsigned}=value;
    if(evidenceSha256!==fingerprint(unsigned) || value.event.sequence!==output.length+1 ||
       fingerprint(value.basis??null)!==fingerprint(basisFor(value.event)))
      throw new FinalReceiptError("RECEIPT_INVALID");
    output.push(value as unknown as Envelope);
  }
  return output;
}

export function loadFinalReceiptResume(
  directory: string,
  date: string,
  rosterSha256: string | null,
  throughAttempt: number,
  cohort: readonly string[] = [],
  at: number = Date.now(),
): FinalReceiptRecovery {
  if (!datePattern.test(date) || !(rosterSha256 === null || digest.test(rosterSha256)) ||
      !Number.isSafeInteger(throughAttempt) || throughAttempt < 0 || throughAttempt > 99)
    throw new FinalReceiptError("RECEIPT_INVALID");
  const latest = new Map<string, { runAttempt: number; event: FinalReceiptEvent }>();
  let terminalState: FinalReceiptRecovery["terminalState"];
  for (let attempt = 1; attempt <= throughAttempt; attempt++) {
    for (const envelope of listAttemptReceipts(directory, attempt)) {
      if (envelope.date !== date) throw new FinalReceiptError("RECEIPT_INVALID");
      if (envelope.rosterSha256 !== rosterSha256 || envelope.cohortSha256!==fingerprint(cohort))
        throw new FinalReceiptError("RECEIPT_COHORT_CHANGED");
      if (envelope.event.state === "UNAUTHORIZED" || envelope.event.state === "FORBIDDEN")
        terminalState = envelope.event.state;
      const prior = latest.get(envelope.event.key);
      if (!prior || attempt > prior.runAttempt ||
          attempt === prior.runAttempt && envelope.event.sequence > prior.event.sequence)
        latest.set(envelope.event.key, { runAttempt: attempt, event: envelope.event });
    }
  }
  if (!latest.size) return { resume: null, ...(terminalState ? { terminalState } : {}) };
  const responses: FinalReceiptResume["responses"] = {};
  const errors: FinalReceiptResume["errors"] = {};
  const retryKeys: string[] = [];
  let deferredUntil: number | undefined;
  const cal=latest.get("calendar")?.event.result;
  const today=plain(cal)&&plain(cal.today)&&cal.today.date===date ? cal.today : null;
  const hours=today&&plain(today.integrated)?today.integrated:null;
  const regular=hours&&plain(hours.regularMarket)?Date.parse(String(hours.regularMarket.endTime)):NaN;
  const close=hours&&plain(hours.afterMarket)?Date.parse(String(hours.afterMarket.endTime)):NaN;
  for (const [key, { event,runAttempt }] of latest) {
    if (event.event === "response") {
      responses[key] = { receivedAt: event.at, result: event.result };
      // Trade and ranking times can legitimately predate the close. Retry only delayed stock-flow publication.
      if (runAttempt === 1 && key === "ranking" && plain(event.result) &&
          Array.isArray(event.result.rankings) && event.result.rankings.length < 20 &&
          (!event.result.rankings.length || rankedSymbols(event.result)) &&
          typeof event.result.rankedAt === "string" && timestampPattern.test(event.result.rankedAt)) {
        const published = Date.parse(event.result.rankedAt);
        if (close <= published && published <= Date.parse(event.at)) retryKeys.push(key);
      }
      const records=plain(event.result)?event.result.records:null;
      const record=Array.isArray(records)&&records.length===1&&plain(records[0])?records[0]:null;
      if(runAttempt===1 && key.startsWith("investor:") && cohort.includes(key.slice(9)) &&
         record?.date===date && typeof record.updatedAt==="string" && timestampPattern.test(record.updatedAt)){
        const released=Date.parse(record.updatedAt);
        if(regular<=released && released<close && close<=Date.parse(event.at))retryKeys.push(key);
      }
    }
    else {
      errors[key] = event.errorCode ?? "REQUEST_FAILED";
      if (transientErrors.test(event.errorCode ?? "")) {
        const eligibleAt = Date.parse(event.at) + 1000 * (event.retryAfterSeconds ?? 0);
        if (eligibleAt <= at) retryKeys.push(key);
        else deferredUntil = Math.min(deferredUntil ?? eligibleAt, eligibleAt);
      }
    }
  }
  return { resume: { responses, errors, retryKeys: retryKeys.sort() }, deferredUntil, ...(terminalState ? { terminalState } : {}) };
}

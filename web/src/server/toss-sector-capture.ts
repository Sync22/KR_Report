import "server-only";
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { sectorSnapshotDirectory } from "./sector-snapshot-root.ts";
export { sectorSnapshotDirectory } from "./sector-snapshot-root.ts";

export type Market = "KR" | "US";
export type SectorSession = { tradingDate: string; start: number; end: number };
export const MARKET_CAPTURE_INTERVAL_MS = 5 * 60_000;
export const sectorDurations = ["1d", "1w", "1mo", "3mo", "6mo", "1y"] as const;
export const sectorRankingTypes = ["TOP_GAINERS", "MARKET_TRADING_AMOUNT"] as const;
type Duration = typeof sectorDurations[number];
type RankingType = typeof sectorRankingTypes[number];
type Target = {
  stage: "calendar" | "catalog" | "ranking" | "detail" | "stocks" | "etfs" | "worker" | "auth";
  requestKind: string; sectorId?: string; duration?: Duration; rankingType?: RankingType;
};
type FailedLane = Pick<Target,"stage"|"sectorId"|"duration"|"rankingType">;
export type SectorIssue = Target & {
  phase: "request" | "validate" | "history" | "latest" | "deadline" | "verify" | "cooldown";
  failedAt: string; httpStatus: number | null; reason: string; retryAfterSeconds: number | null;
};
export type SectorRun = {
  issues: SectorIssue[]; attempts: { round: number; issue: SectorIssue }[]; recoveredIssues: SectorIssue[];
  retryRound: number; providerCalls: number; written: Map<string, number>;
  details: { expected: number; saved: number; cached: number; emptyEtfs: number };
};
type Response = { result: unknown; rateLimit: Record<string, string> };
type SectorClient = {
  getSectorCatalog(): Promise<Response>;
  getSectorRankings(input: { marketCountry: Market; duration: Duration; type: RankingType }): Promise<Response>;
  getSector(input: { sectorId: string; marketCountry: Market }): Promise<Response>;
  getSectorStocks(input: { sectorId: string; marketCountry: Market }): Promise<Response>;
  getSectorEtfs(input: { sectorId: string; marketCountry: Market }): Promise<Response>;
};


const inFlight = new Map<string, Promise<{ updated: string[]; fetchedAt: string }>>();
const inFlightFiles = new Map<string, Promise<{ data: Record<string, unknown>; fetchedAt: string }>>();
const nextRequestAt = new Map<string, number>();
const rateQueues = new Map<string, Promise<void>>();
const clientPacerIds = new WeakMap<object,number>();
let nextClientPacerId=0;
let temporaryNumber = 0;
const pause = (milliseconds: number) => new Promise<void>((done) => setTimeout(done, milliseconds));

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function sectorIssue(target: Target, phase: SectorIssue["phase"], error: unknown, now: number): SectorIssue {
  const info = isRecord(error) ? error : {};
  const status = info.statusCode;
  const httpStatus = typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599
    && !info.localCooldown ? status : null;
  const retry = Number(info.retryAfter);
  const delay = Number.isFinite(retry) && retry > 0 && retry <= 86400 ? retry : null;
  const reason = info.localCooldown ? "local_rate_limit" : httpStatus ? "http_error"
    : info.providerReason === "provider_timeout" ? "provider_timeout"
    : info.providerReason === "invalid_provider_response" || phase === "validate" ? "invalid_provider_response"
    : phase === "deadline" ? "window_elapsed" : phase === "history" || phase === "latest" ? "storage_error"
    : phase === "verify" ? "save_not_verified" : "request_failed";
  return { ...target, phase: info.localCooldown ? "cooldown" : phase, failedAt: new Date(now).toISOString(),
    httpStatus, reason, retryAfterSeconds: delay };
}

function dateSeoul(timestamp: string): string | null {
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(date)
    : null;
}

function cached(path: string, now: number, kind: string, session?: SectorSession): { fetchedAt: string; data: Record<string, unknown> } | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(value) || typeof value.fetchedAt !== "string" || !isRecord(value.data)) return null;
    const saved = Date.parse(value.fetchedAt);
    if (!Number.isFinite(saved) || saved > now) return null;
    if (kind === "toss-sector-catalog") {
      if (now - saved >= 86_400_000) return null;
    } else if (session) {
      if (value.tradingDate !== session.tradingDate) return null;
      if (saved < session.start || Math.floor(saved / MARKET_CAPTURE_INTERVAL_MS) !== Math.floor(now / MARKET_CAPTURE_INTERVAL_MS)) return null;
    } else if (dateSeoul(value.fetchedAt) !== dateSeoul(new Date(now).toISOString())) return null;
    return { fetchedAt: value.fetchedAt, data: value.data };
  } catch {
    return null;
  }
}

function decimal(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value) && Number.isFinite(Number(value)));
}

function validate(kind: string, value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("Toss sector response is malformed.");
  const listName = kind === "toss-sector-catalog" ? "sectors"
    : kind === "toss-sector-rankings" ? "rankings"
      : kind === "toss-sector-stocks" ? "stocks"
        : kind === "toss-sector-etfs" ? "etfs" : null;
  if (listName) {
    const rows = value[listName];
    if (!Array.isArray(rows)) throw new Error("Toss sector response list is malformed.");
    if (listName === "rankings" && (rows.length > 100
        || new Set(rows.map(row => row?.sectorId)).size !== rows.length)) {
      throw new Error("Toss sector ranking population is malformed.");
    }
    for (const item of rows) {
      if (!isRecord(item)) throw new Error("Toss sector response row is malformed.");
      if (kind === "toss-sector-catalog") {
        if (typeof item.sectorId !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(item.sectorId) ||
            typeof item.name !== "string" || !Number.isInteger(item.depth) || Number(item.depth) < 0 || Number(item.depth) > 2 ||
            !(item.parentSectorId === null || typeof item.parentSectorId === "string")) {
          throw new Error("Toss sector catalog row is malformed.");
        }
      } else if (kind === "toss-sector-rankings") {
        if (!Number.isInteger(item.rank) || Number(item.rank) < 1 || Number(item.rank) > 100 ||
            typeof item.sectorId !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(item.sectorId) ||
            typeof item.name !== "string" || !item.name || !decimal(item.changeRate) || !decimal(item.tradingAmount) ||
            !decimal(item.marketCapitalization) || item.currency !== "KRW") {
          throw new Error("Toss sector ranking row is malformed.");
        }
      } else if (typeof item.symbol !== "string" || !item.symbol || typeof item.name !== "string" || !item.name ||
          (kind === "toss-sector-stocks" &&
            (!decimal(item.volume) || !decimal(item.tradingAmount) || !decimal(item.marketCapitalization) || typeof item.currency !== "string"))) {
        throw new Error("Toss sector member row is malformed.");
      }
    }
    return value;
  }
  if (kind === "toss-sector-detail" &&
      typeof value.sectorId === "string" && typeof value.name === "string" &&
      Number.isInteger(value.depth) && [0, 1, 2].includes(Number(value.depth)) &&
      (value.parentSectorId === null || typeof value.parentSectorId === "string") &&
      (value.summary === null || typeof value.summary === "string") && isRecord(value.performance) &&
      Array.isArray(value.performance.changeRates)) {
    return value;
  }
  throw new Error("Toss sector detail response is malformed.");
}

function writeSnapshot(path: string, data: Record<string, unknown>, fetchedAt: string, tradingDate?: string, immutable = false): boolean {
  const temporary = `${path}.${process.pid}.${++temporaryNumber}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ fetchedAt, tradingDate, data }) + "\n", { encoding: "utf8", flag: "wx" });
    if (immutable) {
      try { linkSync(temporary, path); }
      catch (error) { if (!isRecord(error) || error.code !== 'EEXIST') throw error; return false; }
    } else renameSync(temporary, path);
    return true;
  } finally {
    try { unlinkSync(temporary); } catch { /* already renamed */ }
  }
}

function rateInterval(rateLimit: Record<string, string>): number {
  const parsed = Number(rateLimit.limit);
  const limit = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 5) : 5;
  let milliseconds = 1_000 / limit + 50;
  if (rateLimit.remaining === "0") {
    const retry = Number(rateLimit.retry_after);
    const reset = Number(rateLimit.reset);
    if (Number.isFinite(retry) && retry >= 0) milliseconds = Math.max(milliseconds, retry * 1_000 + 50);
    else if (Number.isFinite(reset) && reset >= 0) milliseconds = Math.max(milliseconds, reset * 1_000 + 50);
  }
  return milliseconds;
}

function pacedKey(group:string,owner?:object){
  if(!owner)return group;
  let id=clientPacerIds.get(owner);
  if(id===undefined){id=++nextClientPacerId;clientPacerIds.set(owner,id);}
  return "client-"+id+":"+group;
}

async function paced<T>(group: string, request: () => Promise<Response>, owner?:object): Promise<T> {
  const key=pacedKey(group,owner);
  const previous = rateQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((done) => { release = done; });
  rateQueues.set(key, current);
  await previous;
  try {
    const wait = (nextRequestAt.get(key) ?? 0) - performance.now();
    if (wait > 2000) throw Object.assign(new Error("Sector request cooldown"), { statusCode: 429, localCooldown:true, retryAfter: Math.ceil(wait / 1000) });
    if (wait > 0) await pause(wait);
    nextRequestAt.set(key, performance.now() + 250);
    let response;
    try {
      response = await request();
    } catch (error) {
      if (isRecord(error) && error.statusCode === 429) {
        const retry = Number(error.retryAfter);
        nextRequestAt.set(key, performance.now() + (Number.isFinite(retry) && retry > 0 ? retry : 60) * 1000);
      }
      throw error;
    }
    nextRequestAt.set(key, performance.now() + rateInterval(response.rateLimit));
    return response.result as T;
  } finally {
    release();
    if (rateQueues.get(key) === current) rateQueues.delete(key);
  }
}

export function loadSectorCalendar(request: () => Promise<Response>, owner?:object) {
  return paced<unknown>("MARKET_INFO", request, owner);
}

async function capture(
  client: SectorClient,
  input: { marketCountry: Market; duration: Duration; type: RankingType } |
    { marketCountry: Market; trace: SectorRun; only?: FailedLane },
  dir: string,
  now: () => number,
  deadline: number,
  session?: SectorSession,
): Promise<{ updated: string[]; fetchedAt: string }> {
  const { marketCountry } = input;
  const trace = "trace" in input ? input.trace : undefined;
  const only = "trace" in input ? input.only : undefined;
  const updated: string[] = [];
  let fetchedAt = "";
  let phase: SectorIssue["phase"] = "request";
  const captureOne = async (file: string, group: string, kind: string, load: () => Promise<Response>) => {
    const path = resolve(dir, file);
    const window = kind === "toss-sector-catalog" ? undefined : session;
    const current = cached(path, now(), kind, window);
    if (current) {
      try {
        const data = validate(kind, current.data);
        fetchedAt = current.fetchedAt;
        return data;
      } catch {
        // Replace a malformed cached snapshot only after the provider returns a valid replacement.
      }
    }
    const existing = inFlightFiles.get(path);
    if (existing) {
      const result = await existing;
      fetchedAt = result.fetchedAt;
      return result.data;
    }
    const operation = (async () => {
      const result = await paced<Record<string, unknown>>(group, async () => {
        if (session && now() >= session.end) throw new Error("Sector session ended");
        if (now() >= deadline) throw new Error("Sector capture cycle ended");
        if (trace) trace.providerCalls++;
        const response = await load();
        if (session && now() >= session.end) throw new Error("Sector session ended during fetch");
        if (now() >= deadline) throw new Error("Sector capture cycle ended during fetch");
        phase = "validate";
        const data = validate(kind, response.result);
        if (kind === "toss-sector-detail" && file !== `${marketCountry}-${data.sectorId}-detail.json`) {
          throw new Error("Unexpected sector identifier");
        }
        return { ...response, result: data };
      },client);
      const timestamp = new Date(now()).toISOString();
      phase = window ? "history" : "latest";
      mkdirSync(dir, { recursive: true });
      if (window) {
        const slice = new Date(Math.floor(Date.parse(timestamp) / MARKET_CAPTURE_INTERVAL_MS) * MARKET_CAPTURE_INTERVAL_MS)
          .toISOString().replace(/:/g, "-");
        const historyDir = resolve(dir, "history", marketCountry, window.tradingDate, slice);
        mkdirSync(historyDir, { recursive: true });
        if (!writeSnapshot(resolve(historyDir, file), result, timestamp, window.tradingDate, true)) {
          throw new Error("Immutable sector archive already exists");
        }
      }
      phase = "latest";
      writeSnapshot(path, result, timestamp, window?.tradingDate);
      trace?.written.set(file,Date.parse(timestamp));
      return { data: result, fetchedAt: timestamp };
    })();
    inFlightFiles.set(path, operation);
    try {
      const result = await operation;
      fetchedAt = result.fetchedAt;
      updated.push(file);
      return result.data;
    } finally {
      if (inFlightFiles.get(path) === operation) inFlightFiles.delete(path);
    }
  };
  async function attempt(target: Target, file: string, load: () => Promise<Response>) {
    phase = "request";
    const ranking = target.stage === "ranking";
    try {
      return await captureOne(file, ranking ? "SECTOR_RANKING" : "SECTOR",
        "toss-sector-" + (ranking ? "rankings" : target.stage), load);
    } catch (error) {
      if (!trace) throw error;
      const at = now();
      const expired = at >= deadline || !!session && at >= session.end;
      const issue = sectorIssue(target, expired ? "deadline" : phase, error, at);
      trace.attempts.push({ round:trace.retryRound, issue });
      const existing = trace.issues.findIndex(item => item.stage === issue.stage && item.requestKind === issue.requestKind &&
        item.sectorId === issue.sectorId && item.duration === issue.duration && item.rankingType === issue.rankingType);
      if (existing >= 0) trace.issues[existing] = issue;
      else trace.issues.push(issue);
      if (expired || issue.phase === "cooldown" || [401,403,429].includes(issue.httpStatus ?? 0)) throw error;
      return null;
    }
  }
  if (!only || only.stage === "catalog") {
    await attempt({stage:"catalog",requestKind:"getSectorCatalog"}, "catalog.json", () => client.getSectorCatalog());
  }
  const sectorIds = new Set<string>();
  const durations = only ? only.stage === "ranking" ? [only.duration] : [] :
    "trace" in input ? sectorDurations : [input.duration];
  for (const duration of durations) {
    if (!duration) continue;
    const sorts = only?.stage === "ranking" && only.rankingType ? [only.rankingType] :
      "trace" in input ? sectorRankingTypes : duration === "1d" ? sectorRankingTypes : [input.type];
    for (const rankingType of sorts) {
      const data = await attempt({stage:"ranking",requestKind:"getSectorRankings",duration,rankingType},
        `${marketCountry}-${duration}-${rankingType}.json`,
        () => client.getSectorRankings({ marketCountry, duration, type: rankingType }));
      if (duration === "1d" && data) {
        for (const row of (data.rankings as {sectorId:string}[]).slice(0,3)) sectorIds.add(row.sectorId);
      }
    }
  }
  if (trace && !only) trace.details.expected = sectorIds.size * 3;
  const targetIds = only && ["detail","stocks","etfs"].includes(only.stage) ? [only.sectorId] : [...sectorIds];
  for (const sectorId of targetIds) {
    if (!sectorId) continue;
    if (only && !["detail","stocks","etfs"].includes(only.stage)) break;
    for (const [stage, requestKind] of [
      ["detail", "getSector"], ["stocks", "getSectorStocks"], ["etfs", "getSectorEtfs"],
    ] as const) {
      if (only && stage !== only.stage) continue;
      const file = `${marketCountry}-${sectorId}-${stage}.json`;
      const data = await attempt({stage,requestKind,sectorId},file,() => client[requestKind]({sectorId,marketCountry}));
      if (trace && data) {
        trace.details[trace.written.has(file) ? "saved" : "cached"]++;
        if (stage === "etfs" && Array.isArray(data.etfs) && data.etfs.length === 0) trace.details.emptyEtfs++;
      }
    }
  }
  return { updated, fetchedAt };
}

export function captureSectorMarket(client: SectorClient, marketCountry: Market, dir: string,
  session: SectorSession, clock: () => number, deadline: number, trace: SectorRun) {
  return capture(client, {marketCountry, trace}, dir, clock, deadline, session);
}

export function captureFailedSectorLane(client: SectorClient, marketCountry: Market, lane: FailedLane, dir: string,
  session: SectorSession, clock: () => number, deadline: number, trace: SectorRun) {
  if (!["catalog","ranking","detail","stocks","etfs"].includes(lane.stage) ||
      lane.stage === "ranking" && (!lane.duration || !lane.rankingType) ||
      ["detail","stocks","etfs"].includes(lane.stage) && !lane.sectorId) {
    return Promise.reject(new RangeError("Invalid sector retry lane."));
  }
  return capture(client,{marketCountry,trace,only:lane},dir,clock,deadline,session);
}

export function captureTossSectorSnapshot(
  client: SectorClient,
  input: { marketCountry: Market; duration: Duration; type: RankingType },
  dir = sectorSnapshotDirectory(),
  session?: SectorSession,
  options: { clock?: () => number; deadline?: number } = {},
): Promise<{ updated: string[]; fetchedAt: string }> {
  if (!["KR", "US"].includes(input.marketCountry) || !["1d", "1w", "1mo", "3mo", "6mo", "1y"].includes(input.duration) ||
      !["TOP_GAINERS", "MARKET_TRADING_AMOUNT"].includes(input.type)) {
    return Promise.reject(new RangeError("Invalid Toss sector capture request."));
  }
  const key = `${dir}\0${input.marketCountry}\0${input.duration}\0${input.type}`;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const operation = capture(client, input, dir, options.clock ?? Date.now, options.deadline ?? Infinity, session).finally(() => inFlight.delete(key));
  inFlight.set(key, operation);
  return operation;
}

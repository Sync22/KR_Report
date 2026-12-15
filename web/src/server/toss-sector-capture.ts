import "server-only";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export type Market = "KR" | "US";
export type SectorSession = { tradingDate: string; start: number; end: number };
export const RANKING_TTL_MS = 15 * 60_000;
type Duration = "1d" | "1w" | "1mo" | "3mo" | "1y";
type RankingType = "TOP_GAINERS" | "MARKET_TRADING_AMOUNT";
type Response = { result: unknown; rateLimit: Record<string, string> };
type SectorClient = {
  getSectorCatalog(): Promise<Response>;
  getSectorRankings(input: { marketCountry: Market; duration: Duration; type: RankingType }): Promise<Response>;
  getSector(input: { sectorId: string; marketCountry: Market }): Promise<Response>;
  getSectorStocks(input: { sectorId: string; marketCountry: Market }): Promise<Response>;
  getSectorEtfs(input: { sectorId: string; marketCountry: Market }): Promise<Response>;
};

const DATA_DIR = resolve(process.cwd(), "../data/toss-sectors");
const inFlight = new Map<string, Promise<{ updated: string[]; fetchedAt: string }>>();
const inFlightFiles = new Map<string, Promise<{ data: Record<string, unknown>; fetchedAt: string }>>();
const nextRequestAt = new Map<string, number>();
const rateQueues = new Map<string, Promise<void>>();
let temporaryNumber = 0;
const pause = (milliseconds: number) => new Promise<void>((done) => setTimeout(done, milliseconds));

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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
      if (kind === "toss-sector-rankings" && (saved < session.start || now - saved >= RANKING_TTL_MS)) return null;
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
            typeof item.name !== "string" || !decimal(item.changeRate) || !decimal(item.tradingAmount) ||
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

function writeSnapshot(path: string, data: Record<string, unknown>, fetchedAt: string, tradingDate?: string): void {
  const temporary = `${path}.${process.pid}.${++temporaryNumber}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ fetchedAt, tradingDate, data }) + "\n", { encoding: "utf8", flag: "wx" });
    renameSync(temporary, path);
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

async function paced<T>(group: string, request: () => Promise<Response>): Promise<T> {
  const previous = rateQueues.get(group) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((done) => { release = done; });
  rateQueues.set(group, current);
  await previous;
  try {
    const wait = (nextRequestAt.get(group) ?? 0) - performance.now();
    if (wait > 2000) throw Object.assign(new Error("Sector request cooldown"), { statusCode: 429, retryAfter: Math.ceil(wait / 1000) });
    if (wait > 0) await pause(wait);
    nextRequestAt.set(group, performance.now() + 250);
    let response;
    try {
      response = await request();
    } catch (error) {
      if (isRecord(error) && error.statusCode === 429) {
        const retry = Number(error.retryAfter);
        nextRequestAt.set(group, performance.now() + (Number.isFinite(retry) && retry > 0 ? retry : 60) * 1000);
      }
      throw error;
    }
    nextRequestAt.set(group, performance.now() + rateInterval(response.rateLimit));
    return response.result as T;
  } finally {
    release();
    if (rateQueues.get(group) === current) rateQueues.delete(group);
  }
}

export function loadSectorCalendar(request: () => Promise<Response>) {
  return paced<unknown>("MARKET_INFO", request);
}

async function capture(
  client: SectorClient,
  input: { marketCountry: Market; duration: Duration; type: RankingType },
  dir: string,
  now: () => number,
  session?: SectorSession,
): Promise<{ updated: string[]; fetchedAt: string }> {
  const { marketCountry, duration, type } = input;
  const updated: string[] = [];
  let fetchedAt = "";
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
        const response = await load();
        return { ...response, result: validate(kind, response.result) };
      });
      const timestamp = new Date(now()).toISOString();
      mkdirSync(dir, { recursive: true });
      writeSnapshot(path, result, timestamp, window?.tradingDate);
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
  await captureOne("catalog.json", "SECTOR", "toss-sector-catalog", () => client.getSectorCatalog());
  const sorts: RankingType[] = duration === "1d"
    ? ["TOP_GAINERS", "MARKET_TRADING_AMOUNT"] : [type];
  const rankings: Record<string, unknown>[][] = [];
  for (const rankingType of sorts) {
    const data = await captureOne(
      `${marketCountry}-${duration}-${rankingType}.json`,
      "SECTOR_RANKING",
      "toss-sector-rankings",
      () => client.getSectorRankings({ marketCountry, duration, type: rankingType }),
    );
    rankings.push(data.rankings as Record<string, unknown>[]);
  }
  const sectorIds = duration === "1d"
    ? [...new Set(rankings.flatMap((rows) => rows.slice(0, 3).map((row) => row.sectorId))
      .filter((id): id is string => typeof id === "string"))]
    : [];
  for (const sectorId of sectorIds) {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(sectorId)) throw new Error("Invalid Toss sector identifier.");
    for (const [suffix, group, kind, load] of [
      ["detail", "SECTOR", "toss-sector-detail", () => client.getSector({ sectorId, marketCountry })],
      ["stocks", "SECTOR", "toss-sector-stocks", () => client.getSectorStocks({ sectorId, marketCountry })],
      ["etfs", "SECTOR", "toss-sector-etfs", () => client.getSectorEtfs({ sectorId, marketCountry })],
    ] as const) {
      await captureOne(`${marketCountry}-${sectorId}-${suffix}.json`, group, kind, load);
    }
  }
  return { updated, fetchedAt };
}

export function captureTossSectorSnapshot(
  client: SectorClient,
  input: { marketCountry: Market; duration: Duration; type: RankingType },
  dir = DATA_DIR,
  session?: SectorSession,
): Promise<{ updated: string[]; fetchedAt: string }> {
  if (!["KR", "US"].includes(input.marketCountry) || !["1d", "1w", "1mo", "3mo", "1y"].includes(input.duration) ||
      !["TOP_GAINERS", "MARKET_TRADING_AMOUNT"].includes(input.type)) {
    return Promise.reject(new RangeError("Invalid Toss sector capture request."));
  }
  const key = `${dir}\0${input.marketCountry}\0${input.duration}\0${input.type}`;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const operation = capture(client, input, dir, Date.now, session).finally(() => inFlight.delete(key));
  inFlight.set(key, operation);
  return operation;
}

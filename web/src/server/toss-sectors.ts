import "server-only";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { sectorSnapshotDirectory } from "./sector-snapshot-root.ts";
import { MARKET_CAPTURE_INTERVAL_MS } from "./toss-sector-capture.ts";

export const periods = { "1d": "1일", "1w": "1주일", "1mo": "1개월", "3mo": "3개월", "6mo": "6개월", "1y": "1년" };
export type SectorQuery = Record<string, string | string[] | undefined>;

type Ranking = {
  rank: number;
  sectorId: string;
  name: string;
  changeRate: number | null;
  tradingAmount: number | null;
  marketCapitalization: number | null;
};

function decimal(value: unknown) {
  if (value === null) return null;
  if (typeof value !== "string" || !/^-?\d+(\.\d+)?$/.test(value) || !Number.isFinite(Number(value))) {
    throw new Error("Invalid sector decimal");
  }
  return Number(value);
}

export function parseRanking(value: unknown): Ranking {
  if (!value || typeof value !== "object") throw new Error("Invalid sector rank");
  const row = value as Record<string, unknown>;
  if (typeof row.rank !== "number" || !Number.isInteger(row.rank) || row.rank < 1 || row.rank > 100 ||
      typeof row.sectorId !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(row.sectorId) ||
      typeof row.name !== "string" || !row.name || row.currency !== "KRW") throw new Error("Invalid sector fields");
  return { rank: row.rank, sectorId: row.sectorId, name: row.name, changeRate: decimal(row.changeRate),
    tradingAmount: decimal(row.tradingAmount), marketCapitalization: decimal(row.marketCapitalization) };
}

export function sectorFilters(query: SectorQuery) {
  const market = query.market === "US" ? "US" : "KR";
  const sort = query.sort === "MARKET_TRADING_AMOUNT" ? "MARKET_TRADING_AMOUNT" : "TOP_GAINERS";
  const period = typeof query.period === "string" && Object.hasOwn(periods, query.period) ? query.period : "1d";
  return { market, sort, period } as const;
}

const koreanDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" });

export function readSectorBoard(query: SectorQuery, directory?: string) {
  if (directory) return readBoard(query, directory);
  const local = sectorSnapshotDirectory();
  const shared = process.env.STOCK_MONITOR_SECTOR_READ_DIR;
  if (!shared) return readBoard(query, local);
  let here;
  try { here = readBoard(query, local); } catch { return readBoard(query, shared); }
  try {
    const remote = readBoard(query, shared);
    return Date.parse(remote.fetchedAt) > Date.parse(here.fetchedAt) ? remote : here;
  } catch {
    return here;
  }
}

function readBoard(query: SectorQuery, dir: string) {
  const { market, sort, period } = sectorFilters(query);
  const rankingFile = `${market}-${period}-${sort}.json`;
  const files = new Set(readdirSync(dir));
  function read(file: string) {
    const { fetchedAt, data, tradingDate } = JSON.parse(readFileSync(resolve(dir, file), "utf8"));
    if (typeof fetchedAt !== "string" || !Number.isFinite(Date.parse(fetchedAt))) throw new Error("Invalid sector timestamp");
    if (tradingDate !== undefined && (typeof tradingDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(tradingDate))) throw new Error("Invalid sector date");
    return { fetchedAt, data, tradingDate, day: tradingDate ?? "legacy-" + koreanDay.format(new Date(fetchedAt)) };
  }
  const current = read(rankingFile);
  const sameCapture = (snapshot: ReturnType<typeof read>) => snapshot.day === current.day &&
    Math.floor(Date.parse(snapshot.fetchedAt) / MARKET_CAPTURE_INTERVAL_MS) ===
    Math.floor(Date.parse(current.fetchedAt) / MARKET_CAPTURE_INTERVAL_MS);
  let catalog: { name: string; sectorId: string; depth: number; parentSectorId: string | null }[] = [];
  if (files.has("catalog.json")) {
    try {
      const entries = read("catalog.json").data.sectors;
      if (Array.isArray(entries)) catalog = entries.filter(s => typeof s?.name === "string" &&
        typeof s.sectorId === "string" && [0, 1, 2].includes(s.depth));
    } catch { /* The catalog is optional for an independently validated ranking. */ }
  }
  const names = new Map(catalog.map(s => [s.sectorId, s.name]));
  const categories = catalog.map(s => {
    return { id: s.sectorId, name: s.name, depth: s.depth, parent: names.get(s.parentSectorId ?? "") };
  });
  const rows: Ranking[] = current.data.rankings.map(parseRanking);
  const comparisons = new Map<string, Map<string, Ranking>>();
  for (const key of Object.keys(periods)) {
    const file = `${market}-${key}-${sort}.json`;
    if (!files.has(file)) continue;
    try {
      const snapshot = key === period ? current : read(file);
      if (!sameCapture(snapshot)) continue;
      const items: Ranking[] = key === period ? rows : snapshot.data.rankings.map(parseRanking);
      comparisons.set(key, new Map(items.map(row => [row.sectorId, row])));
    } catch { /* An unavailable comparison must not hide the selected ranking. */ }
  }
  const members = new Map<string, { name: string; symbol: string }[]>();
  const etfs = new Map<string, { name: string; symbol: string }[]>();
  const summaries = new Map<string, string>();
  for (const file of files) {
    const match = file.match(/^(KR|US)-([A-Za-z0-9_-]{1,40})-(stocks|etfs|detail)\.json$/);
    if (!match || match[1] !== market) continue;
    let snapshot;
    try { snapshot = read(file); } catch { continue; }
    if (!sameCapture(snapshot) || !snapshot.data) continue;
    const { data } = snapshot;
    if (match[3] === "detail") {
      if (data.sectorId === match[2] && typeof data.summary === "string") summaries.set(match[2], data.summary);
      continue;
    }
    const source = data[match[3]];
    if (!Array.isArray(source) || source.some(item => typeof item?.name !== "string" || typeof item?.symbol !== "string")) continue;
    const list = source.map(({ name, symbol }) => ({ name, symbol }));
    (match[3] === "stocks" ? members : etfs).set(match[2], list);
  }
  return { market, sort, period, fetchedAt: current.fetchedAt, tradingDate: current.tradingDate, rows, members, etfs, comparisons, categories, summaries };
}

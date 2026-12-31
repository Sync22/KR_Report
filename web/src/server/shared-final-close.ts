import type { DatabaseSync } from "node:sqlite";
import { verifyFinalProjection } from "./toss-final-proof.ts";

const POLICY_DATE = "2026-12-23";
const SOURCE = "toss_openapi";

type Row = Record<string, unknown>;
export type SharedFinalState = {
  status: string;
  business_date: string;
  missing_domains: string[];
  verified: boolean;
  candidate_codes: string[];
};

function capturedAt(value: unknown, date: string, afterClose: boolean, end?: number): number | null {
  if (typeof value !== "string" || !value.startsWith(date + "T") ||
      !/T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?\+09:00$/.test(value)) return null;
  const minute = value.slice(11, 16);
  if (minute < (afterClose ? "20:05" : "20:00") || minute > "20:20" ||
      (minute === "20:20" && !value.endsWith("20:20:00+09:00") && !/T20:20:00\.0+\+09:00$/.test(value))) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) && at <= (end ?? Date.parse(date + "T20:20:00.000+09:00")) ? at : null;
}

function details(raw: unknown): Map<string, string> | null {
  if (typeof raw !== "string") return null;
  const result = new Map<string, string>();
  for (const piece of raw.split(";")) {
    const separator = piece.indexOf("=");
    if (separator < 1) continue;
    const key = piece.slice(0, separator).trim();
    if (result.has(key)) return null;
    result.set(key, piece.slice(separator + 1).trim());
  }
  return result;
}

function count(fields: Map<string, string>, key: string): number | null {
  const value = fields.get(key);
  if (!value || !/^(0|[1-9][0-9]{0,7})$/.test(value)) return null;
  return Number(value);
}

function rows(database: DatabaseSync, sql: string, ...args: (string | number)[]): Row[] {
  return database.prepare(sql).all(...args) as unknown as Row[];
}

function completeRows(database: DatabaseSync, date: string, eventTime: number, fields: Map<string, string>): boolean {
  const candidateCount = count(fields, "candidate_targets");
  const universeCount = count(fields, "stock_universe_saved");
  if (candidateCount === null || candidateCount < 1 || universeCount === null || universeCount < 1) return false;

  const ranking = rows(database, "SELECT rank, stock_code, observed_at, checked_at FROM toss_market_context_snapshots WHERE business_date=? AND source=? ORDER BY rank", date, SOURCE);
  if (ranking.length !== 20 || ranking.some((row, index) => row.rank !== index + 1 ||
      typeof row.stock_code !== "string" || capturedAt(row.observed_at, date, false, eventTime) === null ||
      capturedAt(row.checked_at, date, true, eventTime) === null) ||
      new Set(ranking.map(row => row.stock_code)).size !== 20) return false;

  const indices = rows(database, "SELECT index_series, fetched_at FROM market_index_daily WHERE business_date=? AND source=?", date, SOURCE);
  if (indices.length !== 2 || new Set(indices.map(row => row.index_series)).size !== 2 ||
      !["KOSPI", "KOSDAQ"].every(series => indices.some(row => row.index_series === series &&
        capturedAt(row.fetched_at, date, true, eventTime) !== null))) return false;

  const flows = rows(database, "SELECT market, investor_type, fetched_at FROM market_investor_flow_daily WHERE business_date=? AND source=?", date, SOURCE);
  const expectedFlows = ["KOSPI", "KOSDAQ"].flatMap(market => ["개인", "외국인", "기관"].map(investor => market + "/" + investor));
  if (flows.length !== 6 || new Set(flows.map(row => row.market + "/" + row.investor_type)).size !== 6 ||
      expectedFlows.some(key => !flows.some(row => row.market + "/" + row.investor_type === key &&
        capturedAt(row.fetched_at, date, true, eventTime) !== null))) return false;

  const universe = rows(database, "SELECT market, stock_code, security_type, fetched_at FROM toss_stock_universe_cache WHERE business_date=? AND source=?", date, SOURCE);
  const marketCounts = new Map<string, number>();
  for (const row of universe) {
    if (typeof row.market !== "string" || typeof row.stock_code !== "string" ||
        capturedAt(row.fetched_at, date, true, eventTime) === null) return false;
    marketCounts.set(row.market, (marketCounts.get(row.market) ?? 0) + 1);
  }
  const declared = fields.get("stock_universe_markets");
  const declaredCounts = new Map((declared ?? "").split(",").map(part => {
    const [market, value] = part.split(":");
    return [market, /^(0|[1-9][0-9]{0,7})$/.test(value ?? "") ? Number(value) : -1];
  }));
  if (universe.length !== universeCount || new Set(universe.map(row => row.stock_code)).size !== universeCount ||
      declaredCounts.size !== 3 ||
      !["KOSPI", "KOSDAQ", "KR_ETC"].every(market => declaredCounts.get(market) === (marketCounts.get(market) ?? 0)) ||
      (marketCounts.get("KOSPI") ?? 0) < 1 || (marketCounts.get("KOSDAQ") ?? 0) < 1 ||
      universe.some(row => typeof row.security_type !== "string" || !row.security_type ||
        !["KOSPI", "KOSDAQ", "KR_ETC"].includes(String(row.market)))) return false;

  const rankedCodes = ranking.map(row => String(row.stock_code));
  const stockRows = rows(database, "SELECT stock_code, market, fetched_at FROM stock_market_daily WHERE business_date=? AND source=?", date, SOURCE);
  const etfRows = rows(database, "SELECT etf_code, fetched_at FROM etf_daily_snapshots WHERE business_date=? AND source=?", date, SOURCE);
  const listings = new Map(universe.map(row => [row.stock_code, row]));
  const supplements = stockRows.filter(row => row.market === "KR");
  if (stockRows.length - supplements.length + etfRows.length !== 20 ||
      [...stockRows, ...etfRows].some(row => capturedAt(row.fetched_at, date, true, eventTime) === null) ||
      rankedCodes.some(code => {
        const member = listings.get(code);
        if (member?.security_type === "ETF") return etfRows.filter(row => row.etf_code === code).length !== 1;
        return member?.security_type !== "STOCK" ||
          stockRows.filter(row => row.stock_code === code && row.market === member.market).length !== 1;
      })) return false;

  const summaries = rows(database, "SELECT DISTINCT TRIM(stock_code) AS stock_code FROM daily_stock_summaries WHERE business_date=? AND stock_code GLOB '[0-9][0-9][0-9][0-9][0-9][0-9]'",
    date);
  const expectedCodes = new Set(summaries.map(row => row.stock_code));
  if (expectedCodes.size !== candidateCount || [...expectedCodes].some(code => !listings.has(code))) return false;
  // Non-ranked candidates carry the baseline price only and are outside the exchange Top20.
  if (supplements.length !== [...expectedCodes].filter(code => !rankedCodes.includes(String(code))).length ||
      new Set(supplements.map(row => row.stock_code)).size !== supplements.length ||
      supplements.some(row => !expectedCodes.has(row.stock_code) || rankedCodes.includes(String(row.stock_code)))) return false;
  const times = JSON.parse(fields.get("source_times") ?? "{}") as Record<string, unknown>;
  const required = ["ranking", "indices:KOSPI", "indices:KOSDAQ", "flow:KOSPI", "flow:KOSDAQ",
    "candles:KOSPI:" + date, "candles:KOSDAQ:" + date,
    ...[...expectedCodes].flatMap(code => ["price:" + code, "investor:" + code])];
  if (required.some(key => capturedAt(times[key], date, false, eventTime) === null)) return false;
  const baselines = rows(database, "SELECT stock_code, baseline_time, last_price, currency, fetched_at FROM toss_priority_quote_baselines WHERE business_date=? AND source=?", date, SOURCE);
  if (baselines.length !== candidateCount || baselines.some(row => typeof row.stock_code !== "string" ||
      row.baseline_time !== "20:00" || typeof row.last_price !== "number" || row.last_price <= 0 ||
      row.currency !== "KRW" || capturedAt(row.fetched_at, date, true, eventTime) === null) ||
      new Set(baselines.map(row => row.stock_code)).size !== candidateCount ||
      baselines.some(row => !expectedCodes.has(row.stock_code as string))) return false;

  const priorityFlows = rows(database, "SELECT stock_code, investor_type, net_buy_volume, fetched_at FROM stock_investor_flow_daily WHERE business_date=? AND source=?", date, SOURCE);
  const priorityKeys = new Set(priorityFlows.map(row => String(row.stock_code) + "/" + String(row.investor_type)));
  return priorityFlows.length === candidateCount * 2 && priorityKeys.size === candidateCount * 2 &&
    expectedCodes.size === candidateCount && [...expectedCodes].every(code =>
      ["외국인", "기관"].every(investor => priorityKeys.has(code + "/" + investor))) &&
    priorityFlows.every(row =>
    typeof row.stock_code === "string" && ["외국인", "기관"].includes(String(row.investor_type)) &&
    expectedCodes.has(row.stock_code) && typeof row.net_buy_volume === "number" &&
    capturedAt(row.fetched_at, date, true, eventTime) !== null) &&
    count(fields, "candidate_missing") === 0;
}

export function sharedFinalState(database: DatabaseSync, businessDate: string): SharedFinalState | null {
  const own = !database.isTransaction;
  if (own) database.exec("BEGIN");
  try { return readSharedFinalState(database, businessDate); }
  finally { if (own) database.exec("ROLLBACK"); }
}

function readSharedFinalState(database: DatabaseSync, businessDate: string): SharedFinalState | null {
  if (businessDate < POLICY_DATE) {
    const event = rows(database, "SELECT status, business_date, detail FROM operation_events WHERE component=? AND event_type=? AND business_date=? ORDER BY event_time DESC, id DESC LIMIT 1",
      "toss-market-context", "capture", businessDate)[0];
    if (!event || typeof event.status !== "string") return null;
    const detail = details(event.detail);
    const missing = detail?.get("missing_domains")?.split(",").filter(Boolean) ?? [];
    return { status: event.status, business_date: businessDate, missing_domains: missing,
      verified: event.status === "completed", candidate_codes: [] };
  }
  let event: Row | undefined;
  try {
    event = rows(database, "SELECT event_time, status, business_date, detail FROM operation_events WHERE component=? AND event_type=? AND business_date=? ORDER BY id DESC LIMIT 1",
      "toss-market-context", "capture", businessDate)[0];
  } catch {
    event = undefined;
  }
  const fail = (): SharedFinalState => ({
    status: event?.status === "failed" ? "failed" : "partial",
    business_date: businessDate, missing_domains: ["source_validation"], verified: false, candidate_codes: [],
  });
  const eventTime = event ? capturedAt(event.event_time, businessDate, true) : null;
  const detail = details(event?.detail);
  if (!event || event.status !== "completed" || event.business_date !== businessDate || eventTime === null ||
      detail?.get("owner") !== "shared_next" ||
      detail.get("scope") !== "toss_kr_top20_and_daily_candidates" ||
      detail.get("formal_proof") !== "1" ||
      !/^[A-F0-9]{64}$/.test(detail.get("roster_sha256") ?? "") ||
      !/^[A-F0-9]{64}$/.test(detail.get("packet_sha256") ?? "") ||
      detail.get("missing_domains") !== "-" || detail.get("source_issues") !== "[]" ||
      count(detail, "ranking_count") !== 20 || count(detail, "saved_count") !== 20) return fail();
  let candidateCodes: string[];
  try {
    const missing = verifyFinalProjection(database, businessDate, event, detail);
    if (missing.length) return { ...fail(), missing_domains: missing };
    const candidateRows = rows(database,
      "SELECT DISTINCT TRIM(stock_code) AS stock_code FROM daily_stock_summaries WHERE business_date=? AND stock_code GLOB '[0-9][0-9][0-9][0-9][0-9][0-9]'",
      businessDate);
    candidateCodes = candidateRows.map(row => String(row.stock_code)).sort();
    if (!completeRows(database, businessDate, eventTime, detail)) return fail();
  } catch {
    return fail();
  }
  return { status: event.status, business_date: businessDate, missing_domains: [], verified: true,
    candidate_codes: candidateCodes };
}

export function requiresSharedFinalProof(businessDate: string): boolean {
  return businessDate >= POLICY_DATE;
}

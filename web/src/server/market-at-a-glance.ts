import "server-only";

import type { DatabaseSync } from "node:sqlite";

import { isBusinessDate } from "../domain/daily.ts";
import { dateShift, isTradingBusinessDay, isTradingCalendarDateSupported } from "./observation-summary.ts";

const SOX_SOURCE_URL = "https://indexes.nasdaqomx.com/Index/History/SOX";
const SEOUL = "Asia/Seoul";
const NEW_YORK = "America/New_York";

export function localDateTime(value: Date, timeZone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(value).map(({ type, value }) => [type, value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}:${parts.second}` };
}

export function adjacentTradingDay(date: string, offset: -1 | 1): string | null {
  if (!isTradingCalendarDateSupported(date)) return null;
  for (let day = dateShift(date, offset); isTradingCalendarDateSupported(day); day = dateShift(day, offset)) {
    if (isTradingBusinessDay(day)) return day;
  }
  return null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

type StoredIndexRows = ReadonlyArray<Record<string, unknown>>;

function combinedTurnover(rows: StoredIndexRows): number | null {
  if (rows.length !== 2 || rows[0]?.fetched_at !== rows[1]?.fetched_at) return null;
  const kospi = finiteNumber(rows.find(row => row.index_series === "KOSPI")?.turnover);
  const kosdaq = finiteNumber(rows.find(row => row.index_series === "KOSDAQ")?.turnover);
  return kospi !== null && kospi >= 0 && kosdaq !== null && kosdaq >= 0 ? kospi + kosdaq : null;
}

function compareIndexMoves(kospi: number | null, kosdaq: number | null) {
  if (kospi === null || kosdaq === null) return null;
  const left = Number(kospi.toFixed(2));
  const right = Number(kosdaq.toFixed(2));
  const gap = Number((Math.abs(left) - Math.abs(right)).toFixed(2));
  const direction = left > 0 && right > 0 ? "up" : left < 0 && right < 0 ? "down"
    : left === 0 && right === 0 ? "flat" : left === 0 || right === 0 ? "one_flat" : "mixed";
  return { direction, gapPp: Math.abs(gap), widerMarket: gap > 0 ? "코스피" : gap < 0 ? "코스닥" : null } as const;
}

export type MarketAtGlance = {
  kospi: number | null;
  kosdaq: number | null;
  indexComparison: ReturnType<typeof compareIndexMoves>;
  turnoverChangePercent: number | null;
  foreignFlow: number | null;
  foreignFlowChange: number | null;
  institutionFlow: number | null;
  flowStoredAt: string | null;
  previousFlow: { date: string; amount: number } | null;
  comparisonDate: string | null;
  reversal: boolean;
};

export function buildMarketAtGlanceFromDatabase(database: DatabaseSync, date: string, now: Date): MarketAtGlance | null {
  if (!isTradingBusinessDay(date) || date > localDateTime(now, SEOUL).date) return null;

  const asOf = now.toISOString();
  const comparisonDate = adjacentTradingDay(date, -1);
  const indexQuery = database.prepare(`
    SELECT index_series, change_percent, turnover, fetched_at
    FROM market_index_daily
    WHERE business_date = ? AND source = 'toss_openapi' AND index_class = 'toss'
      AND ((index_series = 'KOSPI' AND index_name = '코스피') OR (index_series = 'KOSDAQ' AND index_name = '코스닥'))
      AND julianday(fetched_at) >= julianday(business_date || 'T00:00:00+09:00')
      AND julianday(fetched_at) < julianday(business_date || 'T00:00:00+09:00', '+1 day')
      AND julianday(fetched_at) <= julianday(?)
  `);
  const indices = indexQuery.all(date, asOf);
  const kospi = finiteNumber(indices.find((row) => row.index_series === "KOSPI")?.change_percent);
  const kosdaq = finiteNumber(indices.find((row) => row.index_series === "KOSDAQ")?.change_percent);
  const turnover = combinedTurnover(indices);
  const previousTurnover = turnover !== null && comparisonDate
    ? combinedTurnover(indexQuery.all(comparisonDate, asOf)) : null;
  const flow = database.prepare(`
    SELECT investor_type, net_buy_amount, fetched_at
    FROM market_investor_flow_daily
    WHERE business_date = ? AND source = 'toss_openapi' AND market = 'KOSPI'
      AND investor_type IN ('외국인', '기관') AND amount_unit = '원'
      AND julianday(fetched_at) >= julianday(business_date || 'T00:00:00+09:00')
      AND julianday(fetched_at) < julianday(business_date || 'T00:00:00+09:00', '+1 day')
      AND julianday(fetched_at) <= julianday(?)
  `);
  const flowRows = flow.all(date, asOf);
  const foreign = flowRows.find(row => row.investor_type === "외국인");
  const institution = flowRows.find(row => row.investor_type === "기관");
  const foreignFlow = finiteNumber(foreign?.net_buy_amount);
  const flowStoredAt = typeof foreign?.fetched_at === "string" ? foreign.fetched_at : null;
  const previousAmount = foreignFlow !== null && comparisonDate
    ? finiteNumber(flow.all(comparisonDate, asOf).find(row => row.investor_type === "외국인")?.net_buy_amount) : null;
  return {
    kospi,
    kosdaq,
    indexComparison: compareIndexMoves(kospi, kosdaq),
    turnoverChangePercent: turnover !== null && previousTurnover !== null && previousTurnover > 0
      ? (turnover - previousTurnover) / previousTurnover * 100 : null,
    foreignFlow,
    foreignFlowChange: foreignFlow !== null && previousAmount !== null ? foreignFlow - previousAmount : null,
    institutionFlow: flowStoredAt !== null && institution?.fetched_at === flowStoredAt
      ? finiteNumber(institution.net_buy_amount) : null,
    flowStoredAt,
    comparisonDate,
    previousFlow: previousAmount !== null && comparisonDate ? { date: comparisonDate, amount: previousAmount } : null,
    reversal: previousAmount !== null && foreignFlow !== null && previousAmount * foreignFlow < 0,
  };
}

export function parseInstant(value: unknown): Date | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
      !isBusinessDate(value.slice(0, 10))) return null;
  const time = new Date(value);
  return Number.isFinite(time.getTime()) ? time : null;
}

export function isUsRegularClose(local: ReturnType<typeof localDateTime>): boolean {
  const weekday = new Date(`${local.date}T00:00:00Z`).getUTCDay();
  return weekday >= 1 && weekday <= 5 && ["16:00:00", "13:00:00"].includes(local.time);
}

function verifiedSoxClose(raw: string | undefined, asOf: Date, previousKoreanDay: string, nextKoreanOpen: Date) {
  if (!raw) return null;
  let input: Record<string, unknown> | null;
  try { input = JSON.parse(raw); } catch { return null; }
  if (input?.sourceUrl !== SOX_SOURCE_URL || input.session !== "regular_close") return null;

  const { sessionDate } = input;
  const closedAt = parseInstant(input.closedAt);
  const publishedAt = parseInstant(input.publishedAt);
  const verifiedAt = parseInstant(input.verifiedAt);
  const nextCloseAt = parseInstant(input.nextCloseAt);
  const changePercent = finiteNumber(input.changePercent);
  if (!closedAt || !publishedAt || !verifiedAt || !nextCloseAt || changePercent === null ||
      changePercent < -100 || closedAt > publishedAt || publishedAt > verifiedAt || verifiedAt > asOf ||
      nextCloseAt <= asOf || nextCloseAt < nextKoreanOpen ||
      closedAt >= nextKoreanOpen || publishedAt >= nextKoreanOpen || verifiedAt >= nextKoreanOpen ||
      localDateTime(closedAt, SEOUL).date <= previousKoreanDay) return null;

  const usClose = localDateTime(closedAt, NEW_YORK);
  const nextUsClose = localDateTime(nextCloseAt, NEW_YORK);
  if (usClose.date !== sessionDate || nextUsClose.date <= usClose.date ||
      !isUsRegularClose(usClose) || !isUsRegularClose(nextUsClose)) return null;

  return {
    sessionDate: usClose.date, closedAt: closedAt.toISOString(), publishedAt: publishedAt.toISOString(),
    publishedKst: localDateTime(publishedAt, SEOUL),
    sourceUrl: SOX_SOURCE_URL, changePercent,
  };
}

export function verifiedJobsRelease(raw: string | undefined, asOf: Date, previousKoreanDay: string, nextKoreanOpen: Date) {
  if (!raw) return null;
  let input: Record<string, unknown> | null;
  try { input = JSON.parse(raw); } catch { return null; }
  const publishedAt = parseInstant(input?.publishedAt);
  const verifiedAt = parseInstant(input?.verifiedAt);
  const payrollChange = finiteNumber(input?.payrollChange);
  const unemploymentRate = finiteNumber(input?.unemploymentRate);
  const { referenceMonth, sourceUrl } = input ?? {};
  if (!publishedAt || !verifiedAt || payrollChange === null || !Number.isSafeInteger(payrollChange) ||
      unemploymentRate === null || unemploymentRate < 0 || unemploymentRate > 100 ||
      typeof referenceMonth !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(referenceMonth)) return null;

  const previousKoreanClose = new Date(`${previousKoreanDay}T15:30:00+09:00`);
  if (publishedAt <= previousKoreanClose || publishedAt > verifiedAt ||
      verifiedAt > asOf || verifiedAt >= nextKoreanOpen) return null;

  const release = localDateTime(publishedAt, NEW_YORK);
  const [year, month, day] = release.date.split("-");
  const archiveUrl = `https://www.bls.gov/news.release/archives/empsit_${month}${day}${year}.pdf`;
  if (sourceUrl !== archiveUrl || release.time !== "08:30:00" || referenceMonth >= release.date.slice(0, 7)) return null;

  return { sourceUrl: archiveUrl, referenceMonth, payrollChange, unemploymentRate,
    publishedAt: publishedAt.toISOString(), publishedKst: localDateTime(publishedAt, SEOUL) };
}

export function buildNextKoreaOpenWatch(
  date: string, now: Date, current: boolean,
  raw = process.env.STOCK_MONITOR_VERIFIED_SOX_CLOSE,
  rawJobs = process.env.STOCK_MONITOR_VERIFIED_US_JOBS_RELEASE,
) {
  const today = localDateTime(now, SEOUL);
  const base = current && today.date > date ? today.date : date;
  if (!isBusinessDate(base) || base > today.date) return { nextDate: null, sox: null, jobs: null };
  const preOpen = current && base === today.date && today.time < "09:00:00";
  const nextDate = preOpen && isTradingBusinessDay(base) ? base : adjacentTradingDay(base, 1);
  const previousKoreanDay = nextDate && adjacentTradingDay(nextDate, -1);
  if (!nextDate || !previousKoreanDay) return { nextDate, sox: null, jobs: null };
  const nextKoreanOpen = new Date(`${nextDate}T09:00:00+09:00`);
  const selectedEnd = new Date(`${dateShift(date, 1)}T00:00:00+09:00`);
  const asOf = !current && selectedEnd <= now ? new Date(selectedEnd.getTime() - 1) : now;
  return {
    nextDate,
    sox: verifiedSoxClose(raw, asOf, previousKoreanDay, nextKoreanOpen),
    jobs: verifiedJobsRelease(rawJobs, asOf, previousKoreanDay, nextKoreanOpen),
  };
}

export function readLocalSemiconductorWatch(
  raw: string, request: Pick<Headers, "get">, date: string, nextDate: string,
): readonly string[] | null {
  const host = request.get("host");
  const forwardedHost = request.get("x-forwarded-host");
  if (!host || !/^127\.0\.0\.1:\d{1,5}$/.test(host) || (forwardedHost && forwardedHost !== host) ||
      adjacentTradingDay(nextDate, -1) !== date) return null;

  let input: Record<string, unknown> | null;
  try { input = JSON.parse(raw); } catch { return null; }
  if (input?.observedDate !== date || input.nextDate !== nextDate) return null;
  const { stocks } = input;
  if (!Array.isArray(stocks) || stocks.length !== 2 || stocks[0] === stocks[1] ||
      !stocks.every(name => typeof name === "string" && /^[\p{L}\p{N} .-]{1,30}$/u.test(name) && name.trim() === name && name.length > 0)) {
    return null;
  }
  return stocks;
}

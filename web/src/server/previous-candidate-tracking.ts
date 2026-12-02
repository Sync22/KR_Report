import "server-only";

import type { DatabaseSync } from "node:sqlite";
import { statSync } from "node:fs";
import { resolve } from "node:path";

import { comparePreviousCandidates, type CandidateChange } from "../domain/candidate-change.ts";
import { buildCandidateObservationTimeline, type CandidateObservation } from "../domain/candidate-lifecycle.ts";
import { CANDIDATE_SELECTION_POLICY_VERSION, type CandidateDecision } from "../domain/candidate-decision.ts";
import { isBusinessDate } from "../domain/daily.ts";
import { buildCandidateDecisionSourceFromDatabase } from "./candidate-evidence.ts";
import { candidateDecisionLedgerSnapshotKey, readCandidateDecisionTimeline, sealCandidateDecision } from "./candidate-decision-ledger.ts";
import { isChartLabLocalHost } from "./chart-lab-local.ts";
import { isVerifiedTradingBusinessDay } from "./observation-summary.ts";
import { withReadOnlyDatabase } from "./sqlite.ts";

export type CandidateTrackingPreview = {
  date: string;
  previous_date: string | null;
  current_origin: CandidateDecision["origin"] | null;
  previous_origin: CandidateDecision["origin"] | null;
  today_top2: { stock_code: string; stock_name: string }[];
  changes: CandidateChange[];
  observations: CandidateObservation[];
  unavailable_reason: "CALENDAR_UNSUPPORTED" | "MISSING_PRIOR_DECISION" | "MISSING_CURRENT_DECISION" | "READ_FAILED" | null;
};

const previewCache = new Map<string, { preview: CandidateTrackingPreview; expiresAt: number | null }>();

export function isPreviousCandidateTrackingPreviewEnabled(host: string | null, forwardedHost: string | null): boolean {
  if (process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW !== "1") return false;
  const configuredPort = process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW_PORT?.trim();
  if (!configuredPort) return isChartLabLocalHost(host, forwardedHost);
  const port = Number(configuredPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || String(port) !== configuredPort) return false;
  const allowedHosts = new Set(["127.0.0.1:" + port, "localhost:" + port]);
  const requestHost = host?.trim().toLowerCase() ?? "";
  const forwarded = forwardedHost?.trim().toLowerCase();
  return allowedHosts.has(requestHost) && (!forwarded || allowedHosts.has(forwarded));
}

export function previousCandidateTradingDate(date: string): string | null {
  if (!isBusinessDate(date) || date < "2024-01-01" || date > "2026-12-31" || !isVerifiedTradingBusinessDay(date)) return null;
  const day = new Date(`${date}T00:00:00Z`);
  while (true) {
    day.setUTCDate(day.getUTCDate() - 1);
    const candidate = day.toISOString().slice(0, 10);
    if (candidate < "2024-01-01") return null;
    if (isVerifiedTradingBusinessDay(candidate)) return candidate;
  }
}

function resolveDecision(database: DatabaseSync, date: string, now: Date): CandidateDecision | null {
  const hasSummaries = database.prepare("SELECT 1 AS present FROM daily_stock_summaries WHERE business_date = ? LIMIT 1").get(date);
  if (!hasSummaries) return null;
  const source = buildCandidateDecisionSourceFromDatabase(database, date, now);
  return sealCandidateDecision({
    ...source,
    business_date: date,
    phase: "INITIAL",
    origin: "RECONSTRUCTED",
    captured_at: now.toISOString(),
    decision_as_of: null,
    policy_version: CANDIDATE_SELECTION_POLICY_VERSION,
    selector_revision: null,
    closed_observations: [],
  });
}

export function verifiedTradingDatesThrough(date: string): string[] {
  const dates: string[] = [];
  const day = new Date("2024-01-01T00:00:00Z");
  while (day.toISOString().slice(0, 10) <= date) {
    const businessDate = day.toISOString().slice(0, 10);
    if (isVerifiedTradingBusinessDay(businessDate)) dates.push(businessDate);
    day.setUTCDate(day.getUTCDate() + 1);
  }
  return dates;
}

function buildPreviousCandidateTrackingPreviewWithExpiry(
  database: DatabaseSync,
  date: string,
  ledgerRoot: string | undefined,
  now = new Date(),
): { preview: CandidateTrackingPreview; expiresAt: number | null } {
  const previousDate = previousCandidateTradingDate(date);
  if (!previousDate) return { preview: unavailable(date, null, "CALENDAR_UNSUPPORTED"), expiresAt: null };
  const ledgerDays = ledgerRoot ? readCandidateDecisionTimeline(ledgerRoot, date) : [];
  const ledgerByDate = new Map(ledgerDays.map((item) => [item.business_date, item]));
  let expiresAt: number | null = null;
  const days = verifiedTradingDatesThrough(date).map((business_date) => {
      const ledger = ledgerByDate.get(business_date);
      const initial = ledger?.initial ?? resolveDecision(database, business_date, now);
      const closures = ledger?.closures.filter((item) => {
        const receivedAt = Date.parse(item.received_at);
        if (receivedAt <= now.getTime()) return true;
        if (Number.isFinite(receivedAt)) expiresAt = expiresAt === null ? receivedAt : Math.min(expiresAt, receivedAt);
        return false;
      }) ?? [];
      return {
        business_date,
        initial,
        observation_references: ledger?.initial?.observations,
        close: ledger?.close ?? null,
        closures,
      };
    });
  const previous = days.find((item) => item.business_date === previousDate)?.initial ?? null;
  const current = days.find((item) => item.business_date === date)?.initial ?? null;
  const closures = days.find((item) => item.business_date === date)?.closures ?? [];
  const candidates = new Map(current?.population.map((row) => [row.stock_code, row.stock_name]) ?? []);
  return {
    preview: {
      date,
      previous_date: previousDate,
      current_origin: current?.origin ?? null,
      previous_origin: previous?.origin ?? null,
      today_top2: current?.top2.map((stock_code) => ({ stock_code, stock_name: candidates.get(stock_code) ?? stock_code })) ?? [],
      changes: comparePreviousCandidates(previous, current, date, closures),
      observations: buildCandidateObservationTimeline(days),
      unavailable_reason: !previous ? "MISSING_PRIOR_DECISION" : !current ? "MISSING_CURRENT_DECISION" : null,
    },
    expiresAt,
  };
}

export function buildPreviousCandidateTrackingPreviewFromDatabase(
  database: DatabaseSync,
  date: string,
  ledgerRoot: string | undefined,
  now = new Date(),
): CandidateTrackingPreview {
  return buildPreviousCandidateTrackingPreviewWithExpiry(database, date, ledgerRoot, now).preview;
}

function unavailable(date: string, previousDate: string | null, reason: CandidateTrackingPreview["unavailable_reason"]): CandidateTrackingPreview {
  return {
    date, previous_date: previousDate, current_origin: null, previous_origin: null,
    today_top2: [], changes: [], observations: [], unavailable_reason: reason,
  };
}

function databaseSnapshotKey(): string | null {
  const root = resolve(process.cwd(), "..");
  const database = resolve(root, process.env.STOCK_MONITOR_DB_PATH?.trim() || "data/stock_monitor.db");
  try {
    return [database, database + "-wal"].map((path) => {
      try {
        const status = statSync(path, { bigint: true });
        return path + ":" + status.dev + ":" + status.ino + ":" + status.size + ":" + status.mtimeNs + ":" + status.ctimeNs;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return path + ":missing";
        throw error;
      }
    }).join("|");
  } catch {
    return null;
  }
}

export function getPreviousCandidateTrackingPreview(date: string): CandidateTrackingPreview {
  const previousDate = previousCandidateTradingDate(date);
  if (!previousDate) return unavailable(date, null, "CALENDAR_UNSUPPORTED");
  try {
    const ledgerRoot = process.env.STOCK_MONITOR_CANDIDATE_TRACKING_LEDGER?.trim() || undefined;
    const beforeDatabaseKey = databaseSnapshotKey();
    const beforeLedgerKey = ledgerRoot ? candidateDecisionLedgerSnapshotKey(ledgerRoot, date) : "";
    const cacheKey = beforeDatabaseKey ? [date, beforeDatabaseKey, ledgerRoot ?? "", beforeLedgerKey].join("|") : null;
    const cached = cacheKey ? previewCache.get(cacheKey) : undefined;
    if (cached && (cached.expiresAt === null || cached.expiresAt > Date.now())) return cached.preview;
    if (cacheKey && cached) previewCache.delete(cacheKey);
    return withReadOnlyDatabase((database) => {
      database.exec("BEGIN");
      try {
        const { preview, expiresAt } = buildPreviousCandidateTrackingPreviewWithExpiry(database, date, ledgerRoot);
        const afterLedgerKey = ledgerRoot ? candidateDecisionLedgerSnapshotKey(ledgerRoot, date) : "";
        if (cacheKey && beforeDatabaseKey === databaseSnapshotKey() && beforeLedgerKey === afterLedgerKey) {
          for (const key of previewCache.keys()) if (key.startsWith(date + "|")) previewCache.delete(key);
          previewCache.set(cacheKey, { preview, expiresAt });
          if (previewCache.size > 12) previewCache.delete(previewCache.keys().next().value!);
        }
        return preview;
      } finally {
        database.exec("ROLLBACK");
      }
    });
  } catch {
    return unavailable(date, previousDate, "READ_FAILED");
  }
}

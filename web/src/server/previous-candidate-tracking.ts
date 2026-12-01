import "server-only";

import type { DatabaseSync } from "node:sqlite";

import { comparePreviousCandidates, type CandidateChange } from "../domain/candidate-change.ts";
import { CANDIDATE_SELECTION_POLICY_VERSION, type CandidateDecision } from "../domain/candidate-decision.ts";
import { isBusinessDate } from "../domain/daily.ts";
import { buildCandidateDecisionSourceFromDatabase } from "./candidate-evidence.ts";
import { readCandidateDecision, readCandidateObservationClosures, sealCandidateDecision } from "./candidate-decision-ledger.ts";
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
  unavailable_reason: "CALENDAR_UNSUPPORTED" | "MISSING_PRIOR_DECISION" | "MISSING_CURRENT_DECISION" | "READ_FAILED" | null;
};

export function isPreviousCandidateTrackingPreviewEnabled(host: string | null, forwardedHost: string | null): boolean {
  return process.env.STOCK_MONITOR_CANDIDATE_TRACKING_PREVIEW === "1" && isChartLabLocalHost(host, forwardedHost);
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

function resolveDecision(database: DatabaseSync, date: string, ledgerRoot: string | undefined, now: Date): CandidateDecision | null {
  const stored = ledgerRoot ? readCandidateDecision(ledgerRoot, date, "INITIAL") : null;
  if (stored) return stored;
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

export function buildPreviousCandidateTrackingPreviewFromDatabase(
  database: DatabaseSync,
  date: string,
  ledgerRoot: string | undefined,
  now = new Date(),
): CandidateTrackingPreview {
  const previousDate = previousCandidateTradingDate(date);
  if (!previousDate) return unavailable(date, null, "CALENDAR_UNSUPPORTED");
  const previous = resolveDecision(database, previousDate, ledgerRoot, now);
  const current = resolveDecision(database, date, ledgerRoot, now);
  const closures = ledgerRoot ? readCandidateObservationClosures(ledgerRoot, date).filter((item) => Date.parse(item.received_at) <= now.getTime()) : [];
  const candidates = new Map(current?.population.map((row) => [row.stock_code, row.stock_name]) ?? []);
  return {
    date,
    previous_date: previousDate,
    current_origin: current?.origin ?? null,
    previous_origin: previous?.origin ?? null,
    today_top2: current?.top2.map((stock_code) => ({ stock_code, stock_name: candidates.get(stock_code) ?? stock_code })) ?? [],
    changes: comparePreviousCandidates(previous, current, date, closures),
    unavailable_reason: !previous ? "MISSING_PRIOR_DECISION" : !current ? "MISSING_CURRENT_DECISION" : null,
  };
}

function unavailable(date: string, previousDate: string | null, reason: CandidateTrackingPreview["unavailable_reason"]): CandidateTrackingPreview {
  return {
    date, previous_date: previousDate, current_origin: null, previous_origin: null,
    today_top2: [], changes: [], unavailable_reason: reason,
  };
}

export function getPreviousCandidateTrackingPreview(date: string): CandidateTrackingPreview {
  try {
    return withReadOnlyDatabase((database) => {
      database.exec("BEGIN");
      try {
        return buildPreviousCandidateTrackingPreviewFromDatabase(
          database, date, process.env.STOCK_MONITOR_CANDIDATE_TRACKING_LEDGER?.trim() || undefined,
        );
      } finally {
        database.exec("ROLLBACK");
      }
    });
  } catch {
    return unavailable(date, previousCandidateTradingDate(date), "READ_FAILED");
  }
}

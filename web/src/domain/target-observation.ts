import { isBusinessDate } from "./daily.ts";
import type { TargetObservationResult } from "../server/target-observation.ts";

export type { TargetObservationResult };

export function isTargetOutcome(value: unknown): value is TargetObservationResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const outcome = value as Record<string, unknown>;
  return outcome.schema_version === 1 &&
    ["AS_OF_DECISION", "RETROSPECTIVE_OUTCOME"].includes(String(outcome.mode)) &&
    ["OBSERVING", "HIT", "ENDED_WITHOUT_HIT", "INSUFFICIENT_DATA"].includes(String(outcome.status)) &&
    ["VERIFIED", "PROVISIONAL", "UNKNOWN"].includes(String(outcome.evidence_level)) &&
    isBusinessDate(outcome.report_business_date) &&
    typeof outcome.target_price === "number" && Number.isFinite(outcome.target_price) &&
    ["expected_end", "observed_through", "observed_crossing_date", "first_hit_date", "outcome_observed_until"]
      .every((key) => outcome[key] === null || isBusinessDate(outcome[key])) &&
    ["hit_trading_days", "observed_crossing_trading_days"]
      .every((key) => outcome[key] === null || (typeof outcome[key] === "number" && Number.isInteger(outcome[key]) && outcome[key] >= 0)) &&
    ["missing_sessions", "suspended_sessions"].every((key) => {
      const dates = outcome[key];
      return Array.isArray(dates) && dates.every(isBusinessDate);
    }) && Array.isArray(outcome.reasons) && outcome.reasons.every((reason) => typeof reason === "string");
}

function tradingDay(days: number | null): string {
  return days === null ? "" : ` (${days === 0 ? "D0" : `D+${days}`})`;
}

export function targetOutcomeLabel(outcome: TargetObservationResult): string {
  const through = outcome.observed_through ? ` · 관측 ${outcome.observed_through}` : "";
  const missing = outcome.missing_sessions.length ? ` · 검증 공백 ${outcome.missing_sessions.length}거래일` : "";
  if (outcome.status === "HIT" && outcome.evidence_level === "VERIFIED") {
    if (outcome.first_hit_date) return `최초 도달 ${outcome.first_hit_date}${tradingDay(outcome.hit_trading_days)}${through}`;
    return `도달 확인 ${outcome.observed_crossing_date ?? ""}${tradingDay(outcome.observed_crossing_trading_days)} · 최초 도달일 미확정${missing}${through}`;
  }
  if (outcome.status === "OBSERVING") return `관측 중${through}`;
  if (outcome.status === "ENDED_WITHOUT_HIT" && outcome.evidence_level === "VERIFIED") return `관측 종료 · 목표 미달${through}`;
  const crossing = outcome.observed_crossing_date
    ? ` · 저장 가격 교차 ${outcome.observed_crossing_date}${tradingDay(outcome.observed_crossing_trading_days)}` : "";
  const qualification = outcome.evidence_level === "PROVISIONAL" ? " · 가격 근거 미확인" : "";
  const timing = outcome.reasons?.includes("D0_TIMING_UNKNOWN") ? " · 발표일 도달 시점 미확인" : "";
  return `자료 부족${crossing}${qualification}${timing}${missing}${through}`;
}

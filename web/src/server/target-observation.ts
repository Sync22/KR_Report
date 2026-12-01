import { isBusinessDate } from "../domain/daily.ts";
import { isVerifiedTradingBusinessDay } from "./observation-summary.ts";

export type TargetObservationMode = "AS_OF_DECISION" | "RETROSPECTIVE_OUTCOME";
export type TargetObservationStatus = "OBSERVING" | "HIT" | "ENDED_WITHOUT_HIT" | "INSUFFICIENT_DATA";
export type TargetObservationEvidence = "VERIFIED" | "PROVISIONAL" | "UNKNOWN";

export type TargetObservationPrice = {
  price_business_date: string;
  price_fetched_at: string | null;
  high_price: number | null;
  close_price: number | null;
  price_session?: string | null;
  adjustment_basis?: string | null;
  finality?: string | null;
  session_open_at?: string | null;
  session_close_at?: string | null;
  trading_status?: string | null;
};

export type TargetObservationInput = {
  mode: TargetObservationMode;
  report_business_date: string;
  report_published_at: string | null;
  report_collected_at: string | null;
  publication_time_verified?: boolean;
  decision_as_of: string | null;
  outcome_observed_until: string | null;
  target_price: number;
  horizon_days: number | null;
  prices: TargetObservationPrice[];
};

export type TargetObservationResult = {
  schema_version: 1;
  mode: TargetObservationMode;
  report_business_date: string;
  report_published_at: string | null;
  report_collected_at: string | null;
  decision_as_of: string | null;
  outcome_observed_until: string | null;
  target_price: number;
  status: TargetObservationStatus;
  evidence_level: TargetObservationEvidence;
  expected_end: string | null;
  observed_through: string | null;
  observed_crossing_date: string | null;
  observed_crossing_trading_days: number | null;
  first_hit_date: string | null;
  hit_trading_days: number | null;
  missing_sessions: string[];
  suspended_sessions: string[];
  reasons: string[];
};

type ParsedInstant = { date: Date; micros: number };
type ParsedPrice = {
  row: TargetObservationPrice;
  fetchedAt: ParsedInstant | null;
  openAt: ParsedInstant | null;
  closeAt: ParsedInstant | null;
  provenanceVerified: boolean;
};

const FIRST_SUPPORTED_YEAR = 2024;
const LAST_SUPPORTED_YEAR = 2026;
const OFFSET_TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/i;

function supportedMarketDate(value: string): boolean {
  if (!isBusinessDate(value)) return false;
  const year = Number(value.slice(0, 4));
  return year >= FIRST_SUPPORTED_YEAR && year <= LAST_SUPPORTED_YEAR;
}

function shiftDate(value: string, days: number): string {
  const [year, month, day] = value.split("-").map(Number);
  const shifted = new Date(0);
  shifted.setUTCHours(0, 0, 0, 0);
  shifted.setUTCFullYear(year, month - 1, day + days);
  return shifted.toISOString().slice(0, 10);
}

export function targetWindowEnd(reportDate: string, horizonDays: number | null): string | null {
  if (!supportedMarketDate(reportDate) || !Number.isInteger(horizonDays) || horizonDays === null || horizonDays < 0) {
    return null;
  }
  if (!isVerifiedTradingBusinessDay(reportDate)) return null;

  let date = reportDate;
  for (let sessions = 0; sessions < horizonDays; ) {
    date = shiftDate(date, 1);
    if (!supportedMarketDate(date)) return null;
    if (isVerifiedTradingBusinessDay(date)) sessions += 1;
  }
  return date;
}

export function targetTradingDaysAfter(reportDate: string, throughDate: string): number | null {
  if (!supportedMarketDate(reportDate) || !supportedMarketDate(throughDate) || throughDate < reportDate ||
      !isVerifiedTradingBusinessDay(reportDate)) return null;
  let sessions = 0;
  for (let date = shiftDate(reportDate, 1); date <= throughDate; date = shiftDate(date, 1)) {
    if (!supportedMarketDate(date)) return null;
    if (isVerifiedTradingBusinessDay(date)) sessions += 1;
  }
  return sessions;
}

function parseInstant(value: string | null | undefined): ParsedInstant | null {
  if (typeof value !== "string") return null;
  const match = OFFSET_TIMESTAMP.exec(value);
  if (!match) return null;
  const millis = Date.parse(`${match[1]}${match[3]}`);
  if (!Number.isFinite(millis)) return null;
  const micros = Math.floor(millis / 1000) * 1_000_000 + Number((match[2] ?? "").padEnd(6, "0"));
  return { date: new Date(millis), micros };
}

function kstDate(value: ParsedInstant): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(value.date);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "00";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function resultBase(input: TargetObservationInput): TargetObservationResult {
  return {
    schema_version: 1,
    mode: input.mode,
    report_business_date: input.report_business_date,
    report_published_at: input.report_published_at,
    report_collected_at: input.report_collected_at,
    decision_as_of: input.decision_as_of,
    outcome_observed_until: input.outcome_observed_until,
    target_price: input.target_price,
    status: "INSUFFICIENT_DATA",
    evidence_level: "UNKNOWN",
    expected_end: null,
    observed_through: null,
    observed_crossing_date: null,
    observed_crossing_trading_days: null,
    first_hit_date: null,
    hit_trading_days: null,
    missing_sessions: [],
    suspended_sessions: [],
    reasons: [],
  };
}

function addReason(result: TargetObservationResult, code: string): void {
  result.reasons = [...new Set([...result.reasons, code])].sort();
}

function positivePrice(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function isVerifiedPrice(row: TargetObservationPrice): boolean {
  const fetchedAt = parseInstant(row.price_fetched_at);
  const sessionOpen = parseInstant(row.session_open_at);
  const sessionClose = parseInstant(row.session_close_at);
  return fetchedAt !== null && sessionOpen !== null && sessionClose !== null &&
    row.price_session === "REGULAR" && row.adjustment_basis === "COMPARABLE" && row.finality === "FINAL" &&
    kstDate(sessionOpen) === row.price_business_date && kstDate(sessionClose) === row.price_business_date &&
    sessionOpen.micros < sessionClose.micros && fetchedAt.micros >= sessionClose.micros;
}

export function evaluateTargetObservation(input: TargetObservationInput): TargetObservationResult {
  const result = resultBase(input);
  const decisionAsOf = parseInstant(input.decision_as_of);
  const reportPublishedAt = parseInstant(input.report_published_at);
  const reportCollectedAt = parseInstant(input.report_collected_at);
  const reportDate = input.report_business_date;
  const target = input.target_price;
  const horizon = input.horizon_days;

  if (!supportedMarketDate(reportDate)) return finish(result, "UNSUPPORTED_CALENDAR");
  if (!isVerifiedTradingBusinessDay(reportDate)) return finish(result, "INVALID_REPORT_BUSINESS_DATE");
  if (!Number.isFinite(target) || target <= 0) return finish(result, "INVALID_TARGET_PRICE");
  if (horizon !== null && (!Number.isInteger(horizon) || horizon < 0)) return finish(result, "INVALID_HORIZON");

  const expectedEnd = targetWindowEnd(reportDate, horizon);
  result.expected_end = expectedEnd;
  if (horizon !== null && expectedEnd === null) return finish(result, "UNSUPPORTED_CALENDAR");

  let cutoffDate: string;
  if (input.mode === "AS_OF_DECISION") {
    if (!decisionAsOf) return finish(result, "MISSING_DECISION_AS_OF");
    if (!reportCollectedAt || reportCollectedAt.micros > decisionAsOf.micros ||
        (reportPublishedAt !== null && reportPublishedAt.micros > decisionAsOf.micros)) {
      return finish(result, "REPORT_NOT_AVAILABLE_AS_OF");
    }
    cutoffDate = kstDate(decisionAsOf);
    if (!supportedMarketDate(cutoffDate)) return finish(result, "UNSUPPORTED_CALENDAR");
    if (cutoffDate < reportDate) return finish(result, "REPORT_NOT_AVAILABLE_AS_OF");
  } else if (input.mode === "RETROSPECTIVE_OUTCOME") {
    if (!input.outcome_observed_until || !isBusinessDate(input.outcome_observed_until)) {
      return finish(result, "MISSING_OUTCOME_CUTOFF");
    }
    if (!supportedMarketDate(input.outcome_observed_until)) return finish(result, "UNSUPPORTED_CALENDAR");
    cutoffDate = input.outcome_observed_until;
    if (cutoffDate < reportDate) return finish(result, "INVALID_OUTCOME_CUTOFF");
  } else {
    return finish(result, "INVALID_MODE");
  }

  if (expectedEnd && cutoffDate > expectedEnd) cutoffDate = expectedEnd;
  const sessions = marketSessions(reportDate, cutoffDate);
  if (!sessions) return finish(result, "UNSUPPORTED_CALENDAR");

  const availablePrices: ParsedPrice[] = [];
  for (const row of input.prices) {
    if (!supportedMarketDate(row.price_business_date) || row.price_business_date < reportDate ||
        row.price_business_date > cutoffDate || !isVerifiedTradingBusinessDay(row.price_business_date)) continue;
    const fetchedAt = parseInstant(row.price_fetched_at);
    const sessionCloseAt = parseInstant(row.session_close_at);
    if (input.mode === "AS_OF_DECISION" && (!fetchedAt || fetchedAt.micros > decisionAsOf!.micros)) continue;
    if (input.mode === "AS_OF_DECISION" && row.finality === "FINAL" && sessionCloseAt &&
        sessionCloseAt.micros > decisionAsOf!.micros) continue;
    availablePrices.push({
      row,
      fetchedAt,
      openAt: parseInstant(row.session_open_at),
      closeAt: parseInstant(row.session_close_at),
      provenanceVerified: isVerifiedPrice(row),
    });
  }
  availablePrices.sort((a, b) => a.row.price_business_date.localeCompare(b.row.price_business_date) ||
    (a.fetchedAt?.micros ?? 0) - (b.fetchedAt?.micros ?? 0));
  const priceByDate = new Map(availablePrices.map((price) => [price.row.price_business_date, price]));
  result.observed_through = availablePrices.at(-1)?.row.price_business_date ?? null;
  if (availablePrices.length) {
    result.evidence_level = availablePrices.every((price) => price.provenanceVerified) ? "VERIFIED" : "PROVISIONAL";
  } else {
    addReason(result, "NO_PRICE_DATA");
  }

  let d0PostPublication = false;
  let d0IntradayPublication = false;
  let d0Ignored = false;
  let d0Unresolved = false;
  const reportDatePrice = priceByDate.get(reportDate);
  if (reportDatePrice) {
    const sessionOpen = reportDatePrice.openAt;
    const sessionClose = reportDatePrice.closeAt;
    const publicationIsVerified = input.publication_time_verified === true;
    if (publicationIsVerified && reportPublishedAt !== null && kstDate(reportPublishedAt) === reportDate &&
        sessionOpen !== null && sessionClose !== null && kstDate(sessionOpen) === reportDate &&
        kstDate(sessionClose) === reportDate && sessionOpen.micros < sessionClose.micros) {
      if (reportPublishedAt.micros <= sessionOpen.micros) d0PostPublication = true;
      else if (reportPublishedAt.micros >= sessionClose.micros) d0Ignored = true;
      else d0IntradayPublication = true;
    } else {
      addReason(result, "D0_TIMING_UNKNOWN");
    }
  } else if (input.mode === "RETROSPECTIVE_OUTCOME") {
    addReason(result, "MISSING_SESSIONS");
  }

  let verifiedCrossing: { date: string; tradingDays: number } | null = null;
  let provisionalCrossing: { date: string; tradingDays: number } | null = null;
  let unresolvedBeforeCrossing = false;
  const consideredPrices: ParsedPrice[] = [];
  for (const [tradingDays, session] of sessions.entries()) {
    if (verifiedCrossing) {
      const afterHit = priceByDate.get(session);
      if (!afterHit) result.missing_sessions.push(session);
      else if (afterHit.row.trading_status === "SUSPENDED" && afterHit.provenanceVerified) {
        result.suspended_sessions.push(session);
      }
      continue;
    }
    if (session === reportDate && d0Ignored) continue;
    const price = priceByDate.get(session);
    if (!price) {
      result.missing_sessions.push(session);
      unresolvedBeforeCrossing = true;
      continue;
    }
    consideredPrices.push(price);
    if (price.row.trading_status === "SUSPENDED") {
      if (price.provenanceVerified) result.suspended_sessions.push(session);
      else {
        result.missing_sessions.push(session);
        unresolvedBeforeCrossing = true;
      }
      continue;
    }

    const high = positivePrice(price.row.high_price);
    const close = positivePrice(price.row.close_price);
    if (high !== null && close !== null && high < close) {
      result.missing_sessions.push(session);
      unresolvedBeforeCrossing = true;
      addReason(result, "INVALID_HIGH_LOW_RELATIONSHIP");
      continue;
    }

    const timingUnknown = session === reportDate && !d0PostPublication;
    if (timingUnknown) {
      if (d0IntradayPublication && close !== null && close >= target) {
        const candidate = { date: session, tradingDays };
        if (price.provenanceVerified) {
          verifiedCrossing = candidate;
          continue;
        }
        provisionalCrossing ??= candidate;
        unresolvedBeforeCrossing = true;
        continue;
      }
      if (high !== null && high < target && price.provenanceVerified) continue;
      if ((high !== null && high >= target) || (close !== null && close >= target)) {
        d0Unresolved = true;
        result.missing_sessions.push(session);
        unresolvedBeforeCrossing = true;
      } else {
        result.missing_sessions.push(session);
        unresolvedBeforeCrossing = true;
      }
      continue;
    }

    const observedValue = high ?? close;
    if (observedValue === null) {
      result.missing_sessions.push(session);
      unresolvedBeforeCrossing = true;
      continue;
    }
    if (observedValue < target) {
      if (high === null) {
        result.missing_sessions.push(session);
        unresolvedBeforeCrossing = true;
      } else if (!price.provenanceVerified) {
        unresolvedBeforeCrossing = true;
      }
      continue;
    }

    const candidate = { date: session, tradingDays };
    if (price.provenanceVerified) {
      verifiedCrossing = candidate;
      continue;
    }
    provisionalCrossing ??= candidate;
    unresolvedBeforeCrossing = true;
  }

  if (d0Unresolved) addReason(result, "D0_TIMING_UNKNOWN");
  if (verifiedCrossing) result.evidence_level = "VERIFIED";
  else if (consideredPrices.length) {
    result.evidence_level = consideredPrices.every((price) => price.provenanceVerified) ? "VERIFIED" : "PROVISIONAL";
  }

  if (verifiedCrossing) {
    result.status = "HIT";
    result.observed_crossing_date = verifiedCrossing.date;
    result.observed_crossing_trading_days = verifiedCrossing.tradingDays;
    if (unresolvedBeforeCrossing) addReason(result, "FIRST_HIT_UNCERTAIN");
    else {
      result.first_hit_date = verifiedCrossing.date;
      result.hit_trading_days = verifiedCrossing.tradingDays;
    }
  } else if (provisionalCrossing) {
    result.observed_crossing_date = provisionalCrossing.date;
    result.observed_crossing_trading_days = provisionalCrossing.tradingDays;
    result.evidence_level = "PROVISIONAL";
    addReason(result, "PRICE_PROVENANCE_UNVERIFIED");
  } else if (result.missing_sessions.length || d0Unresolved) {
    addReason(result, "MISSING_SESSIONS");
  } else if (expectedEnd && cutoffDate >= expectedEnd) {
    result.status = "ENDED_WITHOUT_HIT";
  } else {
    result.status = "OBSERVING";
  }

  if (result.evidence_level === "UNKNOWN" && result.status !== "INSUFFICIENT_DATA") {
    result.status = "INSUFFICIENT_DATA";
    addReason(result, "PRICE_PROVENANCE_UNVERIFIED");
  }
  if (result.evidence_level === "PROVISIONAL" &&
      (result.status === "OBSERVING" || result.status === "ENDED_WITHOUT_HIT")) {
    result.status = "INSUFFICIENT_DATA";
    addReason(result, "PRICE_PROVENANCE_UNVERIFIED");
  }

  result.missing_sessions = [...new Set(result.missing_sessions)].sort();
  result.suspended_sessions = [...new Set(result.suspended_sessions)].sort();
  result.reasons.sort();
  return result;
}

function marketSessions(start: string, end: string): string[] | null {
  if (end < start) return null;
  const dates: string[] = [];
  for (let date = start; date <= end; date = shiftDate(date, 1)) {
    if (!supportedMarketDate(date)) return null;
    if (isVerifiedTradingBusinessDay(date)) dates.push(date);
  }
  return dates;
}

function finish(result: TargetObservationResult, code: string): TargetObservationResult {
  addReason(result, code);
  return result;
}

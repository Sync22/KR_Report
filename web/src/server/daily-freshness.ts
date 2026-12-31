import "server-only";

import type { DatabaseSync } from "node:sqlite";

import { isBusinessDate } from "../domain/daily.ts";
import { requiresSharedFinalProof, sharedFinalState } from "./shared-final-close.ts";

const SOURCE = "toss_openapi";
const ALLOWED_MISSING_DOMAINS = new Set([
  "top20",
  "security_metadata",
  "market_indices",
  "market_flow",
  "candidate_close_reassessment",
  "stock_universe",
  "source_validation",
]);

type SummaryRow = {
  stock_name: string;
  stock_code: string | null;
  mention_count: number;
};

type FreshnessItem = Record<string, unknown>;

type CaptureState = {
  status: string;
  business_date: string | null;
  missing_domains: string[];
  verified?: boolean;
  event_time?: string | null;
} | null;

type DailyFreshnessOptions = {
  reportCount: number;
  candidateStockCodes: readonly string[];
  tossOpenApiReady: boolean;
  tossMarketReferenceDate?: string | null;
  now?: Date;
};

type ReceiptSource = { table: string; timeColumn: string; filter?: string };

function offsetTime(value: unknown): { raw: string; milliseconds: number } | null {
  if (typeof value !== "string" ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? { raw: value, milliseconds } : null;
}

function storedEvidence(
  database: DatabaseSync,
  referenceDate: string | null,
  sources: readonly ReceiptSource[],
  capture: CaptureState,
  now: Date,
): Record<string, unknown> {
  if (!referenceDate) {
    const complete = capture?.status === "complete" || capture?.status === "completed";
    return {
      state: capture?.status === "empty" || complete && !capture.missing_domains?.length
        ? "empty" : capture ? "missing" : "unknown",
      row_count: 0,
      known_at: null,
      age_seconds: null,
      time_state: "no_receipt",
      unverified_count: 0,
    };
  }
  const rows = database.prepare(sources.map(({ table, timeColumn, filter }) =>
    `SELECT ${timeColumn} AS known_at FROM ${table} WHERE business_date = ? AND source = ?${filter ? ` AND ${filter}` : ""}`,
  ).join(" UNION ALL ")).all(...sources.flatMap(() => [referenceDate, SOURCE])) as unknown as Array<{ known_at: unknown }>;
  const valid = rows.flatMap((row) => {
    const value = row.known_at;
    if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return [];
    const time = Date.parse(value);
    return Number.isFinite(time) ? [{ value, time }] : [];
  }).sort((left, right) => right.time - left.time);
  const latest = valid[0];
  const age = latest && latest.time <= now.getTime() ? Math.floor((now.getTime() - latest.time) / 1000) : null;
  const proofCompleted = capture?.status === "complete" || capture?.status === "completed";
  const dataState = rows.length ? "present"
    : capture?.status === "empty" || proofCompleted && !(capture.missing_domains?.length) ? "empty"
      : capture?.status === "partial" || capture?.status === "failed" ? capture.status
        : capture ? "missing" : "unknown";
  const timeState = !latest ? rows.length ? "unverified" : "no_receipt" : age === null ? "future" : "verified";
  return {
    state: dataState,
    row_count: rows.length,
    known_at: age === null ? null : latest.value,
    age_seconds: age,
    time_state: timeState,
    unverified_count: rows.length - valid.length,
  };
}

function captureProof(capture: CaptureState, now: Date): Record<string, unknown> {
  const raw = capture?.event_time;
  const parsed = typeof raw === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(raw)
      ? Date.parse(raw) : NaN;
  const valid = Number.isFinite(parsed) && parsed <= now.getTime();
  return {
    status: capture?.status ?? "unknown",
    known_at: valid ? raw : null,
    age_seconds: valid ? Math.floor((now.getTime() - parsed) / 1000) : null,
    time_state: valid ? "verified" : Number.isFinite(parsed) ? "future" : "unverified",
  };
}

function status(referenceDate: string | null, businessDate: string): string {
  if (referenceDate === businessDate) return "exact";
  return referenceDate ? "stale" : "missing";
}

function freshnessItem(
  key: string,
  label: string,
  source: string,
  referenceDate: string | null,
  businessDate: string,
  available: boolean,
  dataScope: string,
  notice: string,
  count?: number,
): FreshnessItem {
  const item: FreshnessItem = {
    key,
    label,
    source,
    status: status(referenceDate, businessDate),
    reference_date: referenceDate,
    exact_date_available: referenceDate === businessDate,
    available,
    data_scope: dataScope,
    live_fetch: false,
    notice,
  };
  if (count !== undefined) item.count = count;
  return item;
}

function latestTossMarketDate(database: DatabaseSync, businessDate: string): string | null {
  const row = database.prepare(`
    SELECT business_date FROM (
      SELECT business_date FROM toss_market_context_snapshots
      WHERE business_date <= ? AND source = ?
      UNION
      SELECT business_date FROM stock_market_daily
      WHERE business_date <= ? AND source = ?
        AND (change_amount IS NOT NULL OR change_percent IS NOT NULL OR volume IS NOT NULL
             OR turnover IS NOT NULL OR market_cap IS NOT NULL OR listed_shares IS NOT NULL
             OR open_price IS NOT NULL OR high_price IS NOT NULL OR low_price IS NOT NULL)
      UNION
      SELECT business_date FROM etf_daily_snapshots
      WHERE business_date <= ? AND source = ?
      UNION
      SELECT business_date FROM market_index_daily
      WHERE business_date <= ? AND source = ?
    )
    ORDER BY business_date DESC
    LIMIT 1
  `).get(businessDate, SOURCE, businessDate, SOURCE, businessDate, SOURCE, businessDate, SOURCE) as
    | { business_date: string }
    | undefined;
  return row?.business_date ?? null;
}

function latestTossEtfDate(database: DatabaseSync, businessDate: string): string | null {
  const row = database.prepare(`
    SELECT business_date
    FROM etf_daily_snapshots
    WHERE business_date <= ? AND source = ?
    GROUP BY business_date
    ORDER BY business_date DESC
    LIMIT 1
  `).get(businessDate, SOURCE) as { business_date: string } | undefined;
  return row?.business_date ?? null;
}

function latestTossFlowDate(database: DatabaseSync, businessDate: string): string | null {
  const row = database.prepare(`
    SELECT business_date FROM (
      SELECT business_date FROM stock_investor_flow_daily
      WHERE business_date <= ? AND source = ?
      UNION
      SELECT business_date FROM market_investor_flow_daily
      WHERE business_date <= ? AND source = ?
      UNION
      SELECT business_date FROM investor_net_buy_top_daily
      WHERE business_date <= ? AND source = ?
    )
    ORDER BY business_date DESC
    LIMIT 1
  `).get(businessDate, SOURCE, businessDate, SOURCE, businessDate, SOURCE) as
    | { business_date: string }
    | undefined;
  return row?.business_date ?? null;
}

function tossCaptureState(database: DatabaseSync, businessDate: string): CaptureState {
  if (requiresSharedFinalProof(businessDate)) {
    const state = sharedFinalState(database, businessDate);
    const event = database.prepare(
      "SELECT event_time FROM operation_events WHERE component = ? AND event_type = ? AND business_date = ? ORDER BY id DESC LIMIT 1",
    ).get("toss-market-context", "capture", businessDate) as { event_time?: string } | undefined;
    return state ? {
      status: state.status, business_date: state.business_date, missing_domains: state.missing_domains,
      verified: state.verified,
      event_time: event?.event_time ?? null,
    } : { status: "partial", business_date: businessDate, missing_domains: ["source_validation"], verified: false };
  }
  const row = database.prepare(`
    SELECT status, business_date, detail, event_time
    FROM operation_events
    WHERE component = ? AND event_type = ? AND business_date = ?
    ORDER BY event_time DESC, id DESC
    LIMIT 1
  `).get("toss-market-context", "capture", businessDate) as
    | { status: string; business_date: string | null; detail: string | null; event_time: string }
    | undefined;
  if (!row) return null;

  const detail = row.detail ?? "";
  const missingPart = detail.split(";").find((part) => part.trim().startsWith("missing_domains="));
  const separator = missingPart?.indexOf("=") ?? -1;
  const missingRaw = missingPart && separator >= 0 ? missingPart.slice(separator + 1).trim() : "";
  return {
    status: row.status,
    business_date: row.business_date,
    missing_domains: missingRaw.split(",").filter((value) => ALLOWED_MISSING_DOMAINS.has(value)),
    event_time: row.event_time,
  };
}

function candidateFlowItem(
  database: DatabaseSync,
  businessDate: string,
  candidateStockCodes: readonly string[],
): FreshnessItem | null {
  const summaries = database.prepare(`
    SELECT stock_name, stock_code, mention_count
    FROM daily_stock_summaries
    WHERE business_date = ?
    ORDER BY mention_count DESC, stock_name ASC
  `).all(businessDate) as unknown as SummaryRow[];
  const ordered = summaries.filter((summary) => summary.stock_code);
  const requestedCodes = candidateStockCodes.map((code) => String(code).trim()).filter(Boolean);
  const byCode = new Map<string, SummaryRow>();
  for (const summary of ordered) byCode.set(String(summary.stock_code).trim(), summary);
  const preferred = requestedCodes.flatMap((code) => {
    const summary = byCode.get(code);
    return summary ? [summary] : [];
  });
  const preferredCodes = new Set(preferred.map((summary) => String(summary.stock_code).trim()));
  const orderedCandidates = [
    ...preferred,
    ...ordered.filter((summary) => !preferredCodes.has(String(summary.stock_code).trim())),
  ];
  const selected = requestedCodes.length
    ? orderedCandidates.slice(0, requestedCodes.length)
    : orderedCandidates.slice(0, 3);
  const expectedCount = requestedCodes.length || selected.length;
  if (!selected.length) return null;

  const fromDate = new Date(`${businessDate}T00:00:00.000Z`);
  fromDate.setUTCDate(fromDate.getUTCDate() - 60);
  const flowDatesByCode = new Map<string, string[]>();
  const flowRows = database.prepare(`
    SELECT business_date
    FROM stock_investor_flow_daily
    WHERE business_date BETWEEN ? AND ?
      AND stock_code = ?
      AND source = ?
    ORDER BY business_date DESC, investor_type ASC
  `);
  const availableDates: string[] = [];
  for (const summary of selected) {
    const stockCode = summary.stock_code as string;
    let dates = flowDatesByCode.get(stockCode);
    if (!dates) {
      dates = [...new Set((flowRows.all(
        fromDate.toISOString().slice(0, 10),
        businessDate,
        stockCode,
        SOURCE,
      ) as unknown as Array<{ business_date: string }>).map((row) => row.business_date))].sort().reverse();
      flowDatesByCode.set(stockCode, dates);
    }
    if (dates.length) availableDates.push(dates[0]!);
  }
  if (!availableDates.length) return null;

  const exactCount = availableDates.filter((referenceDate) => referenceDate === businessDate).length;
  const freshnessStatus = expectedCount && exactCount === expectedCount
    ? "exact"
    : exactCount
      ? "partial"
      : "stale";
  return {
    key: "investor_flow",
    label: "Investor flow",
    display_label: "후보 수급",
    source: SOURCE,
    status: freshnessStatus,
    reference_date: [...availableDates].sort().reverse()[0]!,
    reference_dates: [...new Set(availableDates)].sort().reverse(),
    exact_date_available: freshnessStatus === "exact",
    available: true,
    data_scope: "stored_toss_close_priority_flow",
    coverage_count: availableDates.length,
    candidate_count: expectedCount,
    live_fetch: false,
    notice: "Selected candidates with stored Toss close investor-flow references.",
  };
}

function applyCaptureState(item: FreshnessItem, captureState: CaptureState, businessDate: string, now: Date): void {
  const checked = offsetTime(captureState?.event_time);
  const proofAge = checked && checked.milliseconds <= now.getTime()
    ? Math.floor((now.getTime() - checked.milliseconds) / 1000) : null;
  item.data_state = item.reference_date === businessDate ? "present"
    : item.reference_date ? "stale"
      : captureState?.status === "empty" ? "empty"
        : captureState?.status === "partial" || captureState?.status === "failed" ? captureState.status
          : captureState ? "missing" : "unknown";
  item.capture_proof = {
    status: captureState?.status ?? "unknown",
    known_at: proofAge === null ? null : checked?.raw ?? null,
    age_seconds: proofAge,
    time_state: !checked ? "unverified" : proofAge === null ? "future" : "verified",
  };
  if (!captureState) return;
  item.capture_status = captureState.status;
  item.capture_date = captureState.business_date;
  item.missing_domains = captureState.missing_domains;
  if (captureState.verified === false) {
    item.status = "partial";
    item.reference_date = null;
    item.exact_date_available = false;
    item.available = false;
    item.missing_domains = ["source_validation"];
    item.notice = "정식 공용 종가 원장과 저장 행의 정합성을 확인하지 못했습니다.";
    return;
  }
  if (["partial", "empty", "failed"].includes(captureState.status) && item.reference_date === captureState.business_date) {
    item.status = captureState.status === "empty" ? "missing" : "partial";
    item.exact_date_available = false;
  }
}

export function buildDailySourceFreshnessFromDatabase(
  database: DatabaseSync,
  businessDate: string,
  options: DailyFreshnessOptions,
): Record<string, unknown> {
  if (!isBusinessDate(businessDate)) throw new RangeError("Invalid daily source freshness date");
  const now = options.now ?? new Date();

  const tossReferenceDate = options.tossMarketReferenceDate === undefined
    ? latestTossMarketDate(database, businessDate)
    : options.tossMarketReferenceDate;
  const tossEtfReferenceDate = latestTossEtfDate(database, businessDate);
  const flowReferenceDate = latestTossFlowDate(database, businessDate);
  const reportReferenceDate = options.reportCount > 0 ? businessDate : null;
  const investorFlowItem = candidateFlowItem(database, businessDate, options.candidateStockCodes);
  const items = [
    freshnessItem(
      "reports",
      "Naver reports",
      "naver_research",
      reportReferenceDate,
      businessDate,
      options.reportCount > 0,
      "stored_daily_summaries",
      "Stored Naver research reports for the selected date.",
      options.reportCount,
    ),
    freshnessItem(
      "toss_market",
      "Toss market",
      SOURCE,
      tossReferenceDate,
      businessDate,
      tossReferenceDate !== null,
      "stored_toss_close_market_snapshot",
      "Stored Toss close snapshot for market, turnover, and indices.",
    ),
    freshnessItem(
      "toss_etf",
      "Toss ETF",
      SOURCE,
      tossEtfReferenceDate,
      businessDate,
      tossEtfReferenceDate !== null,
      "stored_toss_close_etf_snapshot",
      "Stored Toss Top20 ETF turnover reference; constituents are not loaded.",
    ),
    investorFlowItem ?? freshnessItem(
      "investor_flow",
      "Investor flow",
      SOURCE,
      flowReferenceDate,
      businessDate,
      flowReferenceDate !== null,
      "stored_toss_close_market_flow",
      "Stored Toss close market flow reference.",
    ),
    {
      key: "toss_openapi",
      label: "Toss OpenAPI",
      source: SOURCE,
      status: options.tossOpenApiReady ? "configured" : "disabled",
      reference_date: null,
      exact_date_available: false,
      available: false,
      configured: options.tossOpenApiReady,
      data_scope: options.tossOpenApiReady ? "web_view_priority_top_2_prices_on_demand" : "not_configured",
      live_fetch: false,
      affects_ordering: false,
      notice: options.tossOpenApiReady
        ? "Toss OpenAPI is configured; current prices are fetched only on an explicit top-two request."
        : "Toss OpenAPI web-view current prices require .env.toss-openapi credentials and live opt-in.",
    },
  ];
  const capture = tossCaptureState(database, businessDate);
  const sources: Record<string, readonly ReceiptSource[]> = {
    toss_market: [
      { table: "toss_market_context_snapshots", timeColumn: "checked_at" },
      { table: "stock_market_daily", timeColumn: "fetched_at", filter: "(change_amount IS NOT NULL OR change_percent IS NOT NULL OR volume IS NOT NULL OR turnover IS NOT NULL OR market_cap IS NOT NULL OR listed_shares IS NOT NULL OR open_price IS NOT NULL OR high_price IS NOT NULL OR low_price IS NOT NULL)" },
      { table: "market_index_daily", timeColumn: "fetched_at" },
    ],
    toss_etf: [{ table: "etf_daily_snapshots", timeColumn: "fetched_at" }],
    investor_flow: [
      { table: "stock_investor_flow_daily", timeColumn: "fetched_at" },
      { table: "market_investor_flow_daily", timeColumn: "fetched_at" },
      { table: "investor_net_buy_top_daily", timeColumn: "fetched_at" },
    ],
  };
  for (const item of items) {
    const key = String(item.key);
    if (sources[key]) item.stored_evidence = storedEvidence(database, item.reference_date as string | null, sources[key]!, capture, now);
    if (key === "toss_market") applyCaptureState(item, capture, businessDate, now);
    else if (key === "toss_etf" || key === "investor_flow") item.capture_proof = captureProof(capture, now);
  }
  if (requiresSharedFinalProof(businessDate) && capture?.verified === false) {
    applyCaptureState(items[2]!, capture, businessDate, now);
    applyCaptureState(items[3]!, capture, businessDate, now);
  }

  return {
    source: "stored_source_freshness",
    read_only: true,
    business_date: businessDate,
    live_fetch: false,
    scoring: false,
    recommendation: false,
    items,
  };
}

import "server-only";

import type { DatabaseSync } from "node:sqlite";

export type ReportEvidence = {
  status: "published" | "legacy_unverified" | "unavailable" | "incomplete";
  summary_count: number | null;
  stored_count: number;
  message: string | null;
};

export function hasReportMembership(database: DatabaseSync): boolean {
  return Number(database.prepare(`
    SELECT COUNT(*) AS count
    FROM sqlite_master
    WHERE type = 'table' AND name IN ('report_membership_days', 'report_membership_members', 'report_membership_legacy_boundary')
  `).get()?.count) === 3;
}

// Published days use exactly the identities in the manifest. For older days,
// only rows already present at migration can be exposed as legacy evidence.
export function reportRowsSource(database: DatabaseSync, useCanonicalStockCode = true): string {
  if (!hasReportMembership(database)) {
    return "(SELECT reports.rowid AS id, reports.*, 0 AS membership_verified FROM reports)";
  }
  const code = useCanonicalStockCode
    ? "CASE WHEN d.business_date IS NULL THEN r.stock_code ELSE m.stock_code END" : "r.stock_code";
  return `(
    SELECT r.rowid AS id, r.identity_key, r.business_date, r.stock_name,
           ${code} AS stock_code,
           r.title, r.broker_name, r.published_at, r.collected_at, r.target_price_value,
           r.opinion_normalized, r.source_url, r.source_id, (d.business_date IS NOT NULL) AS membership_verified
    FROM reports r
    LEFT JOIN report_membership_days d ON d.business_date = r.business_date
    LEFT JOIN report_membership_members m
      ON m.business_date = r.business_date AND m.identity_key = r.identity_key
    WHERE m.identity_key IS NOT NULL OR (
      d.business_date IS NULL AND r.rowid <= (
        SELECT last_report_id FROM report_membership_legacy_boundary WHERE singleton = 1
      )
    )
  )`;
}

export function hasPublishedReportDay(database: DatabaseSync, businessDate: string): boolean {
  return hasReportMembership(database) && !!database.prepare(
    "SELECT 1 FROM report_membership_days WHERE business_date = ?",
  ).get(businessDate);
}

export function classifyReportEvidence(
  published: boolean, membershipCount: number, summaryCount: number | null, storedCount: number,
): ReportEvidence {
  let status: ReportEvidence["status"];
  let message: string | null;
  if (published && membershipCount === storedCount && membershipCount === (summaryCount ?? 0)) {
    status = "published";
    message = null;
  } else if (published) {
    status = "incomplete";
    message = `집계 ${summaryCount ?? 0}건 · 확인 가능한 저장 리포트 ${storedCount}건 · 구성 일부 확인 불가`;
  } else if (summaryCount !== null || storedCount > 0) {
    status = "legacy_unverified";
    message = summaryCount !== null
      ? `과거 집계 ${summaryCount}건 · 확인 가능한 저장 리포트 ${storedCount}건 · 집계 구성 미확인`
      : `확인 가능한 저장 리포트 ${storedCount}건 · 게시 집계 미확인`;
  } else {
    status = "unavailable";
    message = "선택일 리포트 집계·저장 내역을 확인할 수 없습니다.";
  }
  return { status, summary_count: summaryCount, stored_count: storedCount, message };
}

export function reportEvidenceForStock(
  database: DatabaseSync, businessDate: string, stockCode: string, summaryCount: number | null, storedRowCount: number,
): ReportEvidence {
  const published = hasPublishedReportDay(database, businessDate);
  const membershipCount = published ? Number(database.prepare(`
    SELECT COUNT(*) AS count FROM report_membership_members WHERE business_date = ? AND stock_code = ?
  `).get(businessDate, stockCode)?.count) : 0;
  return classifyReportEvidence(published, membershipCount, summaryCount, storedRowCount);
}

export function reportCountsSource(database: DatabaseSync): string {
  return `(
    SELECT business_date, stock_code, SUM(mention_count) AS report_count
    FROM daily_stock_summaries
    GROUP BY business_date, stock_code
    UNION ALL
    SELECT r.business_date, r.stock_code, COUNT(*) AS report_count
    FROM ${reportRowsSource(database)} r
    WHERE r.membership_verified = 0 AND NOT EXISTS (
      SELECT 1 FROM daily_stock_summaries s
      WHERE s.business_date = r.business_date AND s.stock_code IS r.stock_code
    )
    GROUP BY r.business_date, r.stock_code
  )`;
}

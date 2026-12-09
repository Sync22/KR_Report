import { isBusinessDate } from "./daily.ts";

type Count = { reports: number; stocks: number };
type SectorRow = Count & ({ name: string; mapping: "dated"; snapshotDate: string } |
  { name: string; mapping: "latest"; snapshotDate: null });

export type MainSectorBrief = {
  totalReports: number;
  rows: SectorRow[];
  unknown: Count | null;
  status: "ranked" | "no-reports" | "no-mapped-sector";
};

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function readMainSectorBrief(value: unknown, date: string): MainSectorBrief | null {
  const data = record(value);
  if (!data || data.business_date !== date || !count(data.report_count) || !Array.isArray(data.sectors)) return null;
  if (!data.report_count) return { totalReports: 0, rows: [], unknown: null, status: "no-reports" };
  const rows: SectorRow[] = [];
  let unknown: Count | null = null;
  for (const value of data.sectors) {
    const row = record(value);
    if (!row || row.business_date !== date || typeof row.sector_name !== "string" ||
        !count(row.report_count) || !count(row.stock_count) || !row.report_count || !row.stock_count) continue;
    const reports = row.report_count, stocks = row.stock_count;
    const name = row.sector_name.trim();
    const snapshotDate = row.snapshot_date;
    const dated = row.mapping_source === "dated_snapshot" && isBusinessDate(snapshotDate) && snapshotDate <= date;
    const latest = row.mapping_source === "latest_mapping_fallback" && snapshotDate === null;
    if (!dated && !latest) continue;
    if (name === "" || name === "N/A" || name === "업종 미확인") {
      unknown = { reports, stocks };
    } else if (dated) {
      rows.push({ name, reports, stocks, mapping: "dated", snapshotDate });
    } else {
      rows.push({ name, reports, stocks, mapping: "latest", snapshotDate: null });
    }
  }
  rows.sort((a,b) => b.reports - a.reports || b.stocks - a.stocks || a.name.localeCompare(b.name, "ko"));
  return { totalReports: data.report_count, rows: rows.slice(0, 3), unknown, status: rows.length ? "ranked" : "no-mapped-sector" };
}

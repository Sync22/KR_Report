import "server-only";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isBusinessDate, type ObservedReportSummary, type ObservedReportStock } from "../domain/daily.ts";

const historicalPin = "62d6232c7a6621588676b5084271b0f0fb158799edcb2eaac7cd1c59ebdb514b";
const maxBytes = 2 * 1024 * 1024;
const digest = (x: Buffer | string) => createHash("sha256").update(x).digest("hex");
function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return "{" + Object.keys(obj).sort().map(k => JSON.stringify(k) + ":" + canonical(obj[k])).join(",") + "}";
  }
  return JSON.stringify(value);
}
function record(x: unknown): x is Record<string, unknown> { return !!x && typeof x === "object" && !Array.isArray(x); }
function readPinned(root: string, path: string, pin: string): Record<string, unknown> | null {
  try {
    const base = realpathSync(root), file = realpathSync(path);
    if (!file.startsWith(base + sep) || lstatSync(path).isSymbolicLink() || lstatSync(path).size > maxBytes) return null;
    const raw = readFileSync(file);
    if (digest(raw) !== pin) return null;
    const value: unknown = JSON.parse(raw.toString("utf8"));
    return record(value) ? value : null;
  } catch { return null; }
}
function validStocks(value: unknown, date: string): ObservedReportStock[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 1000) return null;
  const result: ObservedReportStock[] = [];
  for (const v of value) {
    if (!record(v) || v.business_date !== date || typeof v.stock_name !== "string" || !v.stock_name.trim() ||
        !(v.stock_code === null || typeof v.stock_code === "string") ||
        typeof v.mention_count !== "number" || !Number.isInteger(v.mention_count) || v.mention_count < 1 ||
        typeof v.broker_display !== "string" || typeof v.dominant_opinion !== "string" ||
        ![v.target_price_min,v.target_price_max].every(n => n === null || (typeof n === "number" && Number.isFinite(n) && n >= 0))) return null;
    result.push({business_date:date,stock_name:v.stock_name,stock_code:v.stock_code as string|null,
      mention_count:v.mention_count,broker_display:v.broker_display,dominant_opinion:v.dominant_opinion,
      target_price_min:v.target_price_min as number|null,target_price_max:v.target_price_max as number|null});
  }
  return result;
}
function build(database: DatabaseSync, date: string, ids: unknown, stocks: unknown, summaryPin: unknown,
  observedAt: unknown, scope: ObservedReportSummary["scope"], sourceSha256: string): ObservedReportSummary | null {
  if (!Array.isArray(ids) || !ids.length || ids.length > 1000 || ids.some(id => typeof id !== "string" || !/^\d+$/.test(id)) ||
      new Set(ids).size !== ids.length || typeof observedAt !== "string" || !Number.isFinite(Date.parse(observedAt)) ||
      typeof summaryPin !== "string" || digest(canonical(stocks)) !== summaryPin) return null;
  const valid = validStocks(stocks,date);
  if (!valid) return null;
  const saved = new Set((database.prepare("SELECT source_id FROM reports WHERE business_date=?").all(date) as unknown as {source_id:string|null}[]).map(x=>x.source_id));
  if (ids.some(id => !saved.has(id))) return null;
  return {scope, business_date:date, observed_at:observedAt, report_count:ids.length, summary_stock_count:valid.length,
    source_sha256:sourceSha256, complete:false, formal_eligible:false, stocks:valid};
}
export function readObservedReportSummary(database: DatabaseSync, date: string, dataRoot=resolve(process.cwd(),"..","data")): ObservedReportSummary | null {
  if (!isBusinessDate(date)) return null;
  const privateRoot=join(dataRoot,"private");
  // Future actual date-window receipts are immutable content-addressed files.
  try {
    const dir=join(privateRoot,"report-observations",date);
    const files=readdirSync(dir).filter(n=>/^[a-f0-9]{64}\.json$/.test(n));
    const results: ObservedReportSummary[]=[];
    for (const name of files.slice(0,200)) {
      const f=readPinned(privateRoot,join(dir,name),name.slice(0,64));
      const x=f?.date_window_observation;
      if (!f || f.business_date!==date || !record(x) || x.authoritative_complete!==false || x.formal_top2_eligible!==false ||
          x.canonical_summary_eligible!==false || !record(x.evidence) ||
          (x.state!=="DATE_WINDOW_VISIBLE_VERIFIED" && x.state!=="DATE_BOUNDARY_OBSERVED_DOM_PARTIAL")) continue;
      const r=build(database,date,x.evidence.target_ids,x.observed_summary_rows,x.observed_summary_sha256,f.captured_at,x.state as ObservedReportSummary["scope"],name.slice(0,64));
      if(r)results.push(r);
    }
    if(results.length)return results.sort((a,b)=>Date.parse(b.observed_at)-Date.parse(a.observed_at))[0];
  }catch{/* independent observation missing must never affect formal snapshot */}
  // Historical reconstructed scope is pinned to the exact installed evidence file, not a canonical table.
  try {
    const folder=join(privateRoot,"historical-recovery","2026-12-24_28");
    const f=readPinned(privateRoot,join(folder,"report-recovery.json"),historicalPin);
    if (!f || f.canonical_write!==false || f.provider_calls!==0 || !record(f.dates) || !record(f.dates[date]))return null;
    const d=f.dates[date] as Record<string,unknown>;
    if (d.formal_eligible!==false || !Array.isArray(d.observed_report_rows) || !Array.isArray(d.archives))return null;
    const ids=d.observed_report_rows.map(x=>record(x)&&x.business_date===date ? x.source_id : null);
    const times=d.archives.flatMap(x=>record(x)&&typeof x.captured_at==="string" ? [x.captured_at] : []).sort();
    return build(database,date,ids,d.observed_summary_rows,d.observed_summary_sha256,times.at(-1),"HISTORICAL_ARCHIVE_RECONCILED_OBSERVATION",historicalPin);
  }catch{return null;}
}

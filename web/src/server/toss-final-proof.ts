import "server-only";
import {createHash} from "node:crypto";
import {lstatSync, readFileSync, realpathSync} from "node:fs";
import {dirname, join, resolve} from "node:path";
import type {DatabaseSync} from "node:sqlite";

// The same typed table rows are sealed by final_ledger.py BEFORE the SQLite commit.
const domains = {
  toss_market_context_snapshots: "top20", stock_market_daily: "top20", etf_daily_snapshots: "top20",
  market_index_daily: "market_indices", market_investor_flow_daily: "market_flow",
  toss_priority_quote_baselines: "candidate_close_reassessment",
  stock_investor_flow_daily: "candidate_close_reassessment", toss_stock_universe_cache: "stock_universe",
};
const sha = (raw: Buffer | string) => createHash("sha256").update(raw).digest("hex").toUpperCase();
function read(path: string, pin: string): unknown {
  const file = lstatSync(path);
  if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1 || file.size > 8 * 1024 * 1024 ||
      realpathSync.native(path) !== resolve(path)) throw Error("INVALID_EVIDENCE_FILE");
  const raw = readFileSync(path);
  if (sha(raw) !== pin) throw Error("EVIDENCE_MISMATCH");
  return JSON.parse(raw.toString("utf8"));
}
function obj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
function encode(value: unknown) {
  if (value === null) return null;
  if (typeof value === "string") return "s" + value;
  if (typeof value === "bigint") return "i" + value.toString();
  if (typeof value === "number" && Number.isFinite(value)) {
    const bytes = Buffer.allocUnsafe(8);
    bytes.writeDoubleBE(value || 0);
    return "r" + bytes.toString("hex");
  }
  throw Error("UNSUPPORTED_LEDGER_VALUE");
}
function matches(db: DatabaseSync, date: string, table: keyof typeof domains, proof: unknown) {
  if (!obj(proof) || !Array.isArray(proof.rows) || !Array.isArray(proof.columns)) return false;
  const stmt = db.prepare("SELECT * FROM " + table + " WHERE business_date=? AND source=?");
  stmt.setReadBigInts(true);
  const columns = stmt.columns().map(column => column.name);
  if (JSON.stringify(columns) !== JSON.stringify(proof.columns)) return false;
  const wanted = new Set(proof.rows.map(values => JSON.stringify(values)));
  if (wanted.size !== proof.rows.length) return false;
  for (const row of stmt.iterate(date, "toss_openapi")) {
    if (!wanted.delete(JSON.stringify(columns.map(k => encode(row[k]))))) return false;
  }
  return wanted.size === 0;
}

export function verifyFinalProjection(db: DatabaseSync, date: string, event: Record<string, unknown>, fields: Map<string,string>) {
  const pin = fields.get("ledger_sha256"), tail = "; ledger_sha256=" + pin;
  if (!pin || !/^[A-F0-9]{64}$/.test(pin) || typeof event.detail !== "string" || !event.detail.endsWith(tail) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Error("MISSING_LEDGER_SEAL");
  const file = db.prepare("PRAGMA database_list").all().find(row => row.name === "main")?.file;
  if (typeof file !== "string" || !file) throw Error("UNBOUND_LEDGER");
  const root = dirname(file), folder = join(root, "toss-final-close", date);
  const doc = read(join(folder, "ledger-v2-" + pin + ".json"), pin);
  if (!obj(doc) || doc.schema !== 2 || doc.eventAt !== event.event_time || doc.date !== date ||
      doc.scope !== "toss_kr_top20_and_daily_candidates" || doc.source !== "toss_openapi" ||
      doc.detailSha256 !== sha(event.detail.slice(0, -tail.length)) || !Array.isArray(doc.cohort) ||
      doc.packetSha256 !== fields.get("packet_sha256") || doc.rosterSha256 !== fields.get("roster_sha256") ||
      typeof doc.packet !== "string" || !/^attempt-0[1-3]\.json$/.test(doc.packet) || !obj(doc.tables) ||
      Object.keys(doc.tables).length !== Object.keys(domains).length) throw Error("UNVERIFIED_SEAL");
  const packet = read(join(folder, doc.packet), fields.get("packet_sha256")!);
  const roster = read(join(root, "toss-final-authority", date + ".json"), fields.get("roster_sha256")!);
  if (!obj(packet) || packet.date !== date || packet.state !== "COLLECTED" || !obj(packet.errors) ||
      Object.keys(packet.errors).length || JSON.stringify(packet.symbols) !== JSON.stringify(doc.cohort) ||
      !obj(roster) || roster.date !== date || roster.source !== "KRX" || roster.scope !== "KR_ALL_LISTED" ||
      roster.complete !== true) throw Error("UNVERIFIED_SOURCE");
  const count = db.prepare("SELECT count(*) AS n FROM operation_events WHERE business_date=? AND component='toss-market-context' AND event_type IN ('capture','manual-capture') AND status IN ('completed','partial')").get(date);
  if (count?.n !== 1) throw Error("AMBIGUOUS_CAPTURE");
  const missing = new Set<string>();
  for (const table of Object.keys(domains) as (keyof typeof domains)[]) {
    try {
      if (!matches(db,date,table,doc.tables[table])) missing.add(domains[table]);
    } catch (error) {
      if (!(error instanceof Error) || !/no such (table|column):/i.test(error.message)) throw error;
      missing.add(domains[table]);
    }
  }
  const symbols = db.prepare("SELECT TRIM(stock_code) AS code FROM daily_stock_summaries WHERE business_date=? ORDER BY TRIM(stock_code)")
    .all(date).map(row => row.code);
  if (JSON.stringify(symbols) !== JSON.stringify(doc.cohort)) missing.add("candidate_close_reassessment");
  if (missing.has("stock_universe")) {
    missing.add("top20");
    missing.add("candidate_close_reassessment");
  }
  return [...missing].sort();
}

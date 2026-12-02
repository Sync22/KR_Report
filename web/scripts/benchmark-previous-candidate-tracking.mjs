import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, rmSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

import { buildPreviousCandidateTrackingPreviewFromDatabase, getPreviousCandidateTrackingPreview, verifiedTradingDatesThrough } from "../src/server/previous-candidate-tracking.ts";
import { CANDIDATE_SELECTION_POLICY_VERSION } from "../src/domain/candidate-decision.ts";
import { sealCandidateDecision, writeCandidateDecision } from "../src/server/candidate-decision-ledger.ts";
import { buildCandidateDecisionSourceFromDatabase } from "../src/server/candidate-evidence.ts";

const selectedDate = "2026-12-02";
const projectRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const webRoot = join(projectRoot, "web");
const cases = [5, 30, 219];
const samples = 5;

const schema = [
  "CREATE TABLE daily_stock_summaries (business_date TEXT NOT NULL, stock_name TEXT NOT NULL, stock_code TEXT, mention_count INTEGER NOT NULL, broker_display TEXT NOT NULL, target_price_min INTEGER, target_price_max INTEGER, dominant_opinion TEXT, generated_at TEXT NOT NULL)",
  "CREATE TABLE reports (stock_name TEXT NOT NULL, stock_code TEXT, title TEXT NOT NULL, broker_name TEXT NOT NULL, published_at TEXT NOT NULL, business_date TEXT NOT NULL, target_price_raw TEXT, target_price_value INTEGER, opinion_raw TEXT, opinion_normalized TEXT, collected_at TEXT NOT NULL, source_url TEXT, source_id TEXT, identity_key TEXT NOT NULL)",
  "CREATE TABLE stock_market_daily (business_date TEXT NOT NULL, stock_code TEXT NOT NULL, stock_name TEXT NOT NULL, market TEXT NOT NULL, section_name TEXT, close_price INTEGER, change_amount INTEGER, change_percent REAL, open_price INTEGER, high_price INTEGER, low_price INTEGER, volume INTEGER, turnover INTEGER, market_cap INTEGER, listed_shares INTEGER, fetched_at TEXT NOT NULL, source TEXT NOT NULL)",
  "CREATE TABLE stock_investor_flow_daily (business_date TEXT NOT NULL, stock_code TEXT NOT NULL, stock_name TEXT, market TEXT, investor_type TEXT NOT NULL, sell_volume INTEGER, buy_volume INTEGER, net_buy_volume INTEGER, sell_amount INTEGER, buy_amount INTEGER, net_buy_amount INTEGER, volume_unit TEXT, amount_unit TEXT, candidate_score INTEGER, candidate_reasons TEXT, fetched_at TEXT NOT NULL, source TEXT NOT NULL)",
  "CREATE TABLE market_index_daily (business_date TEXT NOT NULL, index_series TEXT NOT NULL, index_class TEXT NOT NULL, index_name TEXT NOT NULL, close_index REAL, change_amount REAL, change_percent REAL, open_index REAL, high_index REAL, low_index REAL, volume INTEGER, turnover INTEGER, market_cap INTEGER, fetched_at TEXT NOT NULL, source TEXT NOT NULL)",
  "CREATE TABLE market_investor_flow_daily (business_date TEXT NOT NULL, market TEXT NOT NULL, investor_type TEXT NOT NULL, sell_volume INTEGER, buy_volume INTEGER, net_buy_volume INTEGER, sell_amount INTEGER, buy_amount INTEGER, net_buy_amount INTEGER, volume_unit TEXT, amount_unit TEXT, fetched_at TEXT NOT NULL, source TEXT NOT NULL)",
  "CREATE TABLE toss_priority_quote_baselines (business_date TEXT NOT NULL, stock_code TEXT NOT NULL, stock_name TEXT, baseline_time TEXT NOT NULL, last_price INTEGER, currency TEXT, source TEXT NOT NULL, fetched_at TEXT NOT NULL)",
  "CREATE TABLE news_intelligence_runs (run_id TEXT PRIMARY KEY, target_date TEXT NOT NULL, stock_name TEXT NOT NULL, stock_code TEXT, aliases_json TEXT NOT NULL, source_mode TEXT NOT NULL, page_limit INTEGER NOT NULL, full_day_complete INTEGER NOT NULL, live_fetch INTEGER NOT NULL, parsed_count INTEGER NOT NULL, deduped_count INTEGER NOT NULL, matched_count INTEGER NOT NULL, operator_summary_snapshot TEXT NOT NULL, warnings_json TEXT NOT NULL, created_at TEXT NOT NULL)",
  "CREATE TABLE report_linked_news_evidence (run_id TEXT NOT NULL, evidence_key TEXT NOT NULL, target_date TEXT NOT NULL, stock_code TEXT, stock_name TEXT NOT NULL, related_report_count INTEGER NOT NULL, related_report_source_ids_json TEXT NOT NULL, daily_summary_presence INTEGER NOT NULL, candidate_priority_presence INTEGER NOT NULL, candidate_observation_priority TEXT, krx_reference_presence INTEGER NOT NULL, krx_reference_date TEXT, krx_turnover INTEGER, investor_flow_presence INTEGER NOT NULL, source_lane TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, source TEXT NOT NULL, published_at TEXT NOT NULL, url TEXT NOT NULL, matched_alias TEXT NOT NULL, match_reason TEXT NOT NULL, match_scope TEXT NOT NULL, relevance TEXT NOT NULL, relevance_reason TEXT NOT NULL, sentiment TEXT NOT NULL, sentiment_score INTEGER NOT NULL, event_types_json TEXT NOT NULL, stock_impact TEXT NOT NULL, impact_explanation TEXT NOT NULL, evidence_case TEXT NOT NULL, operator_recommendation TEXT NOT NULL, recommendation_reason TEXT NOT NULL, operator_summary_snapshot TEXT NOT NULL, created_at TEXT NOT NULL, canonical_url TEXT NOT NULL, lineage_type TEXT NOT NULL, lineage_reason TEXT NOT NULL)",
  "CREATE TABLE operation_events (id INTEGER PRIMARY KEY, event_time TEXT NOT NULL, component TEXT NOT NULL, event_type TEXT NOT NULL, status TEXT NOT NULL, business_date TEXT, detail TEXT)",
].join(";\n");

function sampleStats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    median_ms: Number(sorted[Math.floor(sorted.length / 2)].toFixed(2)),
    min_ms: Number(sorted[0].toFixed(2)),
    max_ms: Number(sorted.at(-1).toFixed(2)),
  };
}

function measureOne(run) {
  global.gc?.();
  const heapBefore = process.memoryUsage().heapUsed;
  const rssBefore = process.memoryUsage().rss;
  const start = performance.now();
  const result = run();
  const memoryAfter = process.memoryUsage();
  return {
    elapsed_ms: performance.now() - start,
    heap_delta_mib: Number(((memoryAfter.heapUsed - heapBefore) / 1024 / 1024).toFixed(2)),
    rss_delta_mib: Number(((memoryAfter.rss - rssBefore) / 1024 / 1024).toFixed(2)),
    ...result,
  };
}

function measure(label, run) {
  const cold = measureOne(run);
  const repeated = Array.from({ length: samples }, () => measureOne(run));
  return {
    label,
    cold_ms: Number(cold.elapsed_ms.toFixed(2)),
    cold_heap_delta_mib: cold.heap_delta_mib,
    cold_rss_delta_mib: cold.rss_delta_mib,
    repeat_median_ms: sampleStats(repeated.map((item) => item.elapsed_ms)).median_ms,
    repeat_max_ms: Number(Math.max(...repeated.map((item) => item.elapsed_ms)).toFixed(2)),
    repeat_heap_delta_mib_median: sampleStats(repeated.map((item) => item.heap_delta_mib)).median_ms,
    repeat_rss_delta_mib_median: sampleStats(repeated.map((item) => item.rss_delta_mib)).median_ms,
    observation_count: cold.observation_count,
    checkpoint_count: cold.checkpoint_count,
  };
}

function countFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).reduce((count, entry) => {
    const path = join(directory, entry.name);
    return count + (entry.isDirectory() ? countFiles(path) : Number(entry.isFile() && entry.name.endsWith(".json")));
  }, 0);
}

function fileBytes(directory) {
  return readdirSync(directory, { withFileTypes: true }).reduce((total, entry) => {
    const path = join(directory, entry.name);
    return total + (entry.isDirectory() ? fileBytes(path) : statSync(path).size);
  }, 0);
}

function createLedger(database, directory, dates) {
  mkdirSync(directory, { recursive: true });
  for (const date of dates) {
    const source = buildCandidateDecisionSourceFromDatabase(database, date);
    for (const phase of ["INITIAL", "CLOSE"]) {
      const capturedAt = `${date}T20:05:00.000000+09:00`;
      const decision = sealCandidateDecision({
        ...source,
        business_date: date,
        phase,
        close_top2: phase === "CLOSE" ? source.close_top2 ?? source.top2 : source.close_top2,
        origin: "CAPTURED",
        captured_at: capturedAt,
        decision_as_of: capturedAt,
        policy_version: CANDIDATE_SELECTION_POLICY_VERSION,
        selector_revision: "synthetic-benchmark",
        closed_observations: [],
      });
      writeCandidateDecision(directory, decision);
    }
  }
}

function makeCase(root, storedDays) {
  const caseRoot = join(root, String(storedDays));
  mkdirSync(caseRoot);
  const databasePath = join(caseRoot, "synthetic.db");
  const database = new DatabaseSync(databasePath);
  database.exec(schema);
  database.exec("PRAGMA user_version = 13");
  const dates = verifiedTradingDatesThrough(selectedDate).slice(-storedDays);
  const insert = database.prepare("INSERT INTO daily_stock_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const addReport = database.prepare("INSERT INTO reports VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const addMarket = database.prepare("INSERT INTO stock_market_daily VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const addFlow = database.prepare("INSERT INTO stock_investor_flow_daily VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const addQuote = database.prepare("INSERT INTO toss_priority_quote_baselines VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const addIndex = database.prepare("INSERT INTO market_index_daily VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const addMarketFlow = database.prepare("INSERT INTO market_investor_flow_daily VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const names = Array.from({ length: 6 }, (_, index) => `Synthetic ${index + 1}`);
  const codes = Array.from({ length: 6 }, (_, index) => String(index + 1).padStart(6, "0"));
  for (const [dayIndex, date] of dates.entries()) {
    const fetchedAt = `${date}T20:00:00+09:00`;
    for (const [candidateIndex, code] of codes.entries()) {
      const name = names[candidateIndex];
      const target = 100000 + candidateIndex * 1000 + dayIndex;
      const publishedAt = `${date}T09:00:00+09:00`;
      const collectedAt = `${date}T09:05:00+09:00`;
      insert.run(date, name, code, candidateIndex + 2, "Broker A (1), Broker B (1)", target, target + 1000, "N/A", fetchedAt);
      for (const [brokerIndex, broker] of ["Broker A", "Broker B"].entries()) {
        const sourceId = `${date}-${code}-${brokerIndex}`;
        addReport.run(name, code, `Synthetic report ${sourceId}`, broker, publishedAt, date,
          String(target + brokerIndex * 1000), target + brokerIndex * 1000, null, "N/A", collectedAt,
          `https://example.test/reports/${sourceId}`, sourceId, sourceId);
      }
      addMarket.run(date, code, name, "KOSPI", null, target, 1000, 1, target - 500, target + 500,
        target - 1000, 1000, 100000000, null, null, fetchedAt, "toss_openapi");
      for (const investor of ["개인", "외국인", "기관합계"]) {
        addFlow.run(date, code, name, "KOSPI", investor, 10, 20, 10, 1000, 2000, 1000,
          "주", "원", null, null, fetchedAt, "toss_openapi");
      }
      addQuote.run(date, code, name, "20:00", target, "KRW", "toss_openapi", fetchedAt);
    }
    addIndex.run(date, "KOSPI", "stock", "코스피", 2600 + dayIndex, 10, 0.4, null, null, null, 0, 0, null, `${date}T15:30:00+09:00`, "toss_openapi");
    for (const investor of ["개인", "외국인", "기관합계"]) {
      addMarketFlow.run(date, "KOSPI", investor, 10, 20, 10, 1000, 2000, 1000, "주", "원", fetchedAt, "toss_openapi");
    }
  }
  const dataCounts = {
    candidate_days: dates.length,
    summary_rows: database.prepare("SELECT COUNT(*) AS count FROM daily_stock_summaries").get().count,
    report_rows: database.prepare("SELECT COUNT(*) AS count FROM reports").get().count,
    stock_market_rows: database.prepare("SELECT COUNT(*) AS count FROM stock_market_daily").get().count,
    stock_flow_rows: database.prepare("SELECT COUNT(*) AS count FROM stock_investor_flow_daily").get().count,
    quote_rows: database.prepare("SELECT COUNT(*) AS count FROM toss_priority_quote_baselines").get().count,
  };
  const ledgerRoot = join(caseRoot, "ledger");
  createLedger(database, ledgerRoot, dates);
  database.close();
  return { caseRoot, databasePath, ledgerRoot, dates, dataCounts };
}

function summarizePreview(preview) {
  if (preview.unavailable_reason) throw new Error(`Preview failed: ${preview.unavailable_reason}`);
  return {
    observation_count: preview.observations.length,
    checkpoint_count: preview.observations.reduce((sum, item) => sum + item.checkpoints.length, 0),
  };
}

const originalCwd = process.cwd();
const temporaryRoot = mkdtempSync(join(tmpdir(), "candidate-tracking-benchmark-"));
const results = [];
try {
  process.chdir(webRoot);
  for (const storedDays of cases) {
    const fixture = makeCase(temporaryRoot, storedDays);
    process.env.STOCK_MONITOR_DB_PATH = fixture.databasePath;

    delete process.env.STOCK_MONITOR_CANDIDATE_TRACKING_LEDGER;
    results.push({
      ...measure(`${storedDays}_days_db_only`, () => summarizePreview(getPreviousCandidateTrackingPreview(selectedDate))),
      data_counts: fixture.dataCounts,
    });

    process.env.STOCK_MONITOR_CANDIDATE_TRACKING_LEDGER = join(fixture.caseRoot, "empty-ledger");
    mkdirSync(process.env.STOCK_MONITOR_CANDIDATE_TRACKING_LEDGER);
    results.push({
      ...measure(`${storedDays}_days_empty_ledger`, () => summarizePreview(getPreviousCandidateTrackingPreview(selectedDate))),
      data_counts: fixture.dataCounts,
    });

    process.env.STOCK_MONITOR_CANDIDATE_TRACKING_LEDGER = fixture.ledgerRoot;
    results.push(measure(`${storedDays}_days_full_ledger`, () => summarizePreview(getPreviousCandidateTrackingPreview(selectedDate))));
    results.at(-1).ledger_files = countFiles(fixture.ledgerRoot);
    results.at(-1).ledger_bytes = fileBytes(fixture.ledgerRoot);
    results.at(-1).data_counts = fixture.dataCounts;
  }
  process.stdout.write(JSON.stringify({
    node: process.version,
    platform: process.platform,
    architecture: process.arch,
    timed_path: "DailyTabPage.getPreviousCandidateTrackingPreview(date), shared with MainPanel and CandidatePanel",
    selected_date: selectedDate,
    saved_days: cases,
    decision_files_per_saved_day: 2,
    repeated_samples: samples,
    results,
  }, null, 2) + "\n");
} finally {
  process.chdir(originalCwd);
  delete process.env.STOCK_MONITOR_DB_PATH;
  delete process.env.STOCK_MONITOR_CANDIDATE_TRACKING_LEDGER;
  try {
    rmSync(temporaryRoot, { recursive: true, force: true });
  } catch (error) {
    process.stderr.write(`Temporary fixture cleanup failed: ${String(error)}\n`);
  }
}

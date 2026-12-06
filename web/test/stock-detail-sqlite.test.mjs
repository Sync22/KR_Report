import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { isStockDetailSnapshot } from "../src/domain/stocks.ts";
import confirmedReportFixtures from "../src/server/confirmed-report-fixtures.json" with { type: "json" };

const businessDate = "2026-10-08";
const stockCode = "005930";

function createPythonFixture(root) {
  const script = String.raw`
import json, sys
from datetime import date, datetime
from pathlib import Path
from stock_monitor.config import RuntimeConfig
from stock_monitor.db.repository import StockMonitorRepository
from stock_monitor.models import (
    EtfDailySnapshot, NewsIntelligenceRun, Report, ReportLinkedNewsEvidenceRecord,
    KrxStockMetadataSnapshot, StockInvestorFlowDaily, StockMarketDailySnapshot,
)
import stock_monitor.cli as cli

root = Path(sys.argv[1])
business_date = date.fromisoformat(sys.argv[2])
code = sys.argv[3]
config = RuntimeConfig.from_env(root_dir=root)
config.ensure_runtime_dirs()
repository = StockMonitorRepository(config.db_path, timezone=config.timezone)
repository.initialize()

repository.insert_reports([
    Report(stock_name="삼성전자", stock_code=code, title="업황 회복", broker_name="NH투자증권",
           published_at=datetime(2026, 10, 8, 9, 0), business_date=business_date,
           collected_at=datetime(2026, 10, 8, 9, 5), target_price_value=110000,
           opinion_normalized="buy", source_url="https://stock.naver.com/research/company/1",
           source_id="1", identity_key="detail-1"),
    Report(stock_name="삼성전자", stock_code=code, title="목표가와 의견 없음", broker_name="신한투자증권",
           published_at=datetime(2026, 10, 8, 10, 30), business_date=business_date,
           collected_at=datetime(2026, 10, 8, 10, 35), target_price_value=None,
           opinion_normalized="N/A", source_url="https://stock.naver.com/research/company/2",
           source_id="2", identity_key="detail-2"),
    Report(stock_name="삼성전자", stock_code=code, title="이전 목표가", broker_name="NH투자증권",
           published_at=datetime(2026, 10, 7, 9, 0), business_date=date(2026, 10, 7),
           collected_at=datetime(2026, 10, 7, 9, 5), target_price_value=95000,
           opinion_normalized="neutral", source_url="https://stock.naver.com/research/company/3",
           source_id="3", identity_key="detail-3"),
])
# Treat these fixture rows as saved before the migration.
with repository.connect() as connection, connection:
    connection.execute("UPDATE report_membership_legacy_boundary SET last_report_id = (SELECT MAX(id) FROM reports)")
repository.upsert_stock_market_daily([
    StockMarketDailySnapshot(business_date=date(2026, 10, 8), stock_code=code, stock_name="삼성전자",
        market="KOSPI", close_price=100000, change_percent=1.2, volume=10000, turnover=500000000,
        fetched_at=datetime(2026, 10, 8, 20, 0), source="toss_openapi"),
    StockMarketDailySnapshot(business_date=date(2026, 10, 8), stock_code=code, stock_name="삼성전자",
        market="KOSPI", close_price=101000, change_percent=2.2, high_price=112000, volume=11000,
        turnover=550000000, fetched_at=datetime(2026, 10, 8, 20, 1), source="krx"),
    StockMarketDailySnapshot(business_date=date(2026, 10, 9), stock_code=code, stock_name="삼성전자",
        market="KOSPI", close_price=108000, change_percent=6.9, high_price=111000, volume=12000,
        turnover=600000000, fetched_at=datetime(2026, 10, 9, 20, 0), source="krx"),
    StockMarketDailySnapshot(business_date=date(2026, 10, 7), stock_code=code, stock_name="삼성전자",
        market="KOSPI", close_price=99000, change_percent=-0.5, volume=9000, turnover=450000000,
        fetched_at=datetime(2026, 10, 7, 20, 0), source="toss_openapi"),
])
repository.upsert_stock_investor_flow_daily([
    StockInvestorFlowDaily(business_date=date(2026, 10, 8), stock_code=code, stock_name="삼성전자",
        market="STK", investor_type="개인", net_buy_volume=-50, net_buy_amount=-100,
        volume_unit="주", amount_unit="원", fetched_at=datetime(2026, 10, 8, 20, 0), source="toss_openapi"),
    StockInvestorFlowDaily(business_date=date(2026, 10, 8), stock_code=code, stock_name="삼성전자",
        market="STK", investor_type="외국인", net_buy_volume=100, net_buy_amount=200,
        volume_unit="주", amount_unit="원", fetched_at=datetime(2026, 10, 8, 20, 0), source="toss_openapi"),
    StockInvestorFlowDaily(business_date=date(2026, 10, 7), stock_code=code, stock_name="삼성전자",
        market="STK", investor_type="개인", net_buy_volume=10, net_buy_amount=20,
        volume_unit="주", amount_unit="원", fetched_at=datetime(2026, 10, 7, 20, 0), source="toss_openapi"),
])
repository.upsert_krx_stock_metadata([
    KrxStockMetadataSnapshot(business_date=date(2026, 10, 7), standard_code="BEFORE", stock_code="000660",
        stock_name="기준일 이전 이름", market="KOSPI", fetched_at=datetime(2026, 10, 7, 18, 0)),
    KrxStockMetadataSnapshot(business_date=date(2026, 10, 9), standard_code="AFTER", stock_code="000660",
        stock_name="선택일 이후 이름", market="KOSPI", fetched_at=datetime(2026, 10, 9, 18, 0)),
])
repository.upsert_etf_daily_snapshots([
    EtfDailySnapshot(business_date=business_date, etf_code="069500", etf_name="Toss KODEX 200",
        fetched_at=datetime(2026, 10, 8, 20, 0), source="toss_openapi", close_price=40000,
        change_percent=1.1, turnover=500000000, underlying_index_name="KOSPI"),
    EtfDailySnapshot(business_date=business_date, etf_code="069500", etf_name="KRX KODEX 200",
        fetched_at=datetime(2026, 10, 8, 20, 1), source="krx", close_price=99999,
        change_percent=9.9, turnover=9999999999, underlying_index_name="KRX KOSPI"),
])
repository.save_news_intelligence_observation(
    NewsIntelligenceRun(run_id="detail-news-run", target_date=business_date, stock_name="삼성전자", stock_code=code,
        aliases=(), source_mode="preview", page_limit=1, full_day_complete=False, live_fetch=True,
        parsed_count=3, deduped_count=3, matched_count=3, operator_summary_snapshot="operator only",
        warnings=(), created_at=datetime(2026, 10, 8, 10, 0)),
    [
        ReportLinkedNewsEvidenceRecord(run_id="detail-news-run", evidence_key="detail-news-direct", target_date=business_date,
            stock_code=code, stock_name="삼성전자", related_report_count=1, related_report_source_ids=("1",),
            daily_summary_presence=True, candidate_priority_presence=True, candidate_observation_priority="priority",
            krx_reference_presence=True, krx_reference_date=business_date, krx_turnover=1000000,
            investor_flow_presence=True, source_lane="mainnews", title="삼성전자 AI 공급 계약 확대",
            summary="삼성전자가 AI 공급 계약을 확대했다.", source="한국경제", published_at=datetime(2026, 10, 8, 9, 10),
            url="https://news.example.test/direct", matched_alias="삼성전자", match_reason="stock_name",
            match_scope="title", relevance="direct", relevance_reason="종목명이 제목에 등장합니다.",
            sentiment="Positive", sentiment_score=82, event_types=("Contract",), stock_impact="Strong Positive",
            impact_explanation="stored evidence", evidence_case="direct_positive", operator_recommendation="operator_only",
            recommendation_reason="operator only", operator_summary_snapshot="operator only",
            created_at=datetime(2026, 10, 8, 10, 0), canonical_url="https://news.example.test/direct",
            lineage_type="independent", lineage_reason="verified"),
        ReportLinkedNewsEvidenceRecord(run_id="detail-news-run", evidence_key="detail-news-market", target_date=business_date,
            stock_code=code, stock_name="삼성전자", related_report_count=1, related_report_source_ids=("1",),
            daily_summary_presence=True, candidate_priority_presence=True, candidate_observation_priority="priority",
            krx_reference_presence=True, krx_reference_date=date(2026, 10, 7), krx_turnover=900000,
            investor_flow_presence=True, source_lane="mainnews", title="삼성전자 반도체 시장 변동성 주의",
            summary="시장 변동성 주의가 이어졌다.", source="연합뉴스", published_at=datetime(2026, 10, 8, 9, 20),
            url="https://news.example.test/market", matched_alias="삼성전자", match_reason="stock_name",
            match_scope="title", relevance="market_context", relevance_reason="시장 맥락",
            sentiment="Caution", sentiment_score=20, event_types=("Risk/Caution",), stock_impact="Negative",
            impact_explanation="stored evidence", evidence_case="market_caution", operator_recommendation="operator_only",
            recommendation_reason="operator only", operator_summary_snapshot="operator only",
            created_at=datetime(2026, 10, 8, 10, 1), canonical_url="https://news.example.test/market",
            lineage_type="independent", lineage_reason="verified"),
        ReportLinkedNewsEvidenceRecord(run_id="detail-news-run", evidence_key="detail-news-risk-only", target_date=business_date,
            stock_code=code, stock_name="삼성전자", related_report_count=1, related_report_source_ids=("1",),
            daily_summary_presence=True, candidate_priority_presence=True, candidate_observation_priority="priority",
            krx_reference_presence=False, krx_reference_date=None, krx_turnover=None,
            investor_flow_presence=False, source_lane="mainnews", title="삼성전자 공급망 주의 문구",
            summary="확인할 사항이 남아 있다.", source="연합뉴스", published_at=datetime(2026, 10, 8, 9, 25),
            url="https://news.example.test/risk-only", matched_alias="삼성전자", match_reason="stock_name",
            match_scope="title", relevance="indirect", relevance_reason="보조 매칭",
            sentiment="Neutral", sentiment_score=0, event_types=("Risk/Caution",), stock_impact="Neutral",
            impact_explanation="stored evidence", evidence_case="risk_only", operator_recommendation="operator_only",
            recommendation_reason="operator only", operator_summary_snapshot="operator only",
            created_at=datetime(2026, 10, 8, 10, 2), canonical_url="https://news.example.test/risk-only",
            lineage_type="independent", lineage_reason="verified"),
    ],
)
with repository.connect() as connection:
    connection.execute(
        "INSERT INTO daily_stock_summaries (business_date, stock_name, stock_code, mention_count, broker_display, target_price_min, target_price_max, dominant_opinion, generated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (business_date.isoformat(), "삼성전자", code, 2, "NH투자증권, 신한투자증권", 110000, 110000, "buy", "2026-10-08T20:00:00"),
    )
    connection.commit()
snapshot = cli.build_web_view_stock_detail_snapshot(
    config, repository, business_date=business_date, stock_code=code,
    now=datetime(2026, 10, 8, 16, 0),
)
empty_snapshot = cli.build_web_view_stock_detail_snapshot(
    config, repository, business_date=business_date, stock_code="000660", now=datetime(2026, 10, 8, 16, 0),
)
print(json.dumps({"database_path": str(config.db_path.resolve()), "snapshot": snapshot, "empty_snapshot": empty_snapshot}, ensure_ascii=False, separators=(",", ":")))
`;
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const pythonPath = [resolve(projectRoot, "src"), process.env.PYTHONPATH].filter(Boolean).join(";");
  const env = { ...process.env, PYTHONPATH: pythonPath, PYTHONIOENCODING: "utf-8", STOCK_MONITOR_TIMEZONE: "Asia/Seoul" };
  delete env.STOCK_MONITOR_DB_PATH;
  const result = spawnSync("python", ["-c", script, root, businessDate, stockCode], {
    cwd: projectRoot,
    env,
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message || "Python stock detail fixture failed");
  return JSON.parse(result.stdout);
}

test("stock detail shares dated report evidence and preserves the Python DTO's market and news fields", async () => {
  const root = mkdtempSync(join(tmpdir(), "stock-monitor-stock-detail-"));
  const previousDatabasePath = process.env.STOCK_MONITOR_DB_PATH;
  const previousTimezone = process.env.STOCK_MONITOR_TIMEZONE;
  const previousOverlayPath = process.env.STOCK_MONITOR_ROTATION_OVERLAY_COORDINATES_PATH;
  try {
    const overlayPath = join(root, "rotation_overlay_coordinates.json");
    writeFileSync(overlayPath, "{}");
    writeFileSync(join(root, "rotation_etf_candidates.json"), JSON.stringify({
      mappings: [{ category_type: "sector", category_display_name: "N/A", etf_codes: ["069500"] }],
    }));
    process.env.STOCK_MONITOR_ROTATION_OVERLAY_COORDINATES_PATH = overlayPath;
    const { database_path: databasePath, snapshot: pythonSnapshot, empty_snapshot: pythonEmptySnapshot } = createPythonFixture(root);
    process.env.STOCK_MONITOR_DB_PATH = databasePath;
    process.env.STOCK_MONITOR_TIMEZONE = "Asia/Seoul";
    const beforeRead = statSync(databasePath);
    const service = await import("../src/server/stock-detail.ts").catch(() => null);
    assert.equal(typeof service?.getStockDetailSnapshot, "function", "direct stock detail SQLite reader exists");
    const snapshot = service.getStockDetailSnapshot(businessDate, stockCode);
    const emptySnapshot = service.getStockDetailSnapshot(businessDate, "000660");
    const afterRead = statSync(databasePath);
    assert.equal(afterRead.size, beforeRead.size);
    assert.equal(afterRead.mtimeMs, beforeRead.mtimeMs);
    assert.equal(isStockDetailSnapshot(snapshot, businessDate, stockCode), true);
    const { now: _pythonNow, target_price_trail: _pythonTrail, ...expected } = pythonSnapshot;
    const { now: _nextNow, target_price_trail: _nextTrail, report_evidence: legacyEvidence, ...actual } = snapshot;
    assert.deepEqual(actual, expected);
    assert.equal(legacyEvidence.status, "legacy_unverified");
    assert.equal(legacyEvidence.summary_count, 2);
    assert.equal(legacyEvidence.stored_count, 2);
    assert.equal(snapshot.target_price_trail.direction, "up");
    assert.match(snapshot.target_price_trail.summary, /NH투자증권 · 2026-10-07 대비 · 목표가 ↑ 95,000 → 110,000/);
    assert.equal(snapshot.target_price_trail.items[0].direction, snapshot.target_price_trail.direction);
    assert.equal(snapshot.target_price_trail.items[0].previous_business_date, "2026-10-07");
    const { now: _pythonEmptyNow, target_price_trail: _pythonEmptyTrail, report_empty_state: _pythonEmptyState, ...expectedEmpty } = pythonEmptySnapshot;
    const { now: _nextEmptyNow, target_price_trail: _nextEmptyTrail, report_empty_state: _nextEmptyState,
      report_evidence: emptyEvidence, ...actualEmpty } = emptySnapshot;
    assert.deepEqual(actualEmpty, expectedEmpty);
    assert.equal(emptyEvidence.status, "unavailable");
    assert.match(emptySnapshot.report_empty_state, /집계·저장 내역을 확인할 수 없습니다/);
    assert.equal(snapshot.market_reference.close_price, 100000);
    assert.equal(snapshot.target_price_progress.validation_available, false);
    assert.equal(snapshot.target_price_progress.validation_notice, "mixed_price_basis_unverified");
    assert.equal(snapshot.target_price_progress.hit_min_horizon_days, null);
    assert.equal(snapshot.target_price_progress.hit_max_horizon_days, null);
    assert.equal(snapshot.target_price_progress.max_progress_to_min_percent, null);
    assert.equal(snapshot.target_price_progress.max_progress_to_max_percent, null);
    assert.equal(snapshot.reports.find((report) => report.broker_name === "신한투자증권")?.target_price_display, "목표가 없음");
    assert.equal(snapshot.reports.find((report) => report.broker_name === "신한투자증권")?.opinion_display, "의견 없음");
    const journey = snapshot.target_journey.items[0];
    assert.equal(journey.status, "in_progress");
    assert.ok(journey.observed_through);
    assert.equal(journey.observation.schema_version, 1);
    assert.equal(journey.observation.mode, "RETROSPECTIVE_OUTCOME");
    assert.equal(journey.observation.report_business_date, businessDate);
    assert.equal(journey.observation.report_published_at, "2026-10-08T09:00:00");
    assert.equal(journey.observation.report_collected_at, "2026-10-08T09:05:00");
    assert.equal(journey.observation.decision_as_of, null);
    assert.equal(journey.observation.outcome_observed_until, businessDate);
    assert.equal(journey.observation.status, "INSUFFICIENT_DATA");
    assert.equal(journey.observation.evidence_level, "PROVISIONAL");
    assert.equal(journey.observation.observed_through, businessDate);
    assert.equal(journey.observation.observed_crossing_date, null);
    assert.equal(journey.observation.first_hit_date, null);
    assert.equal(journey.observation.hit_trading_days, null);
    assert.equal(journey.current_attainment_percent, null);
    assert.equal(journey.max_attainment_percent, null);
    assert.equal(snapshot.investor_flow_tabs.reference_date, businessDate);
    assert.equal(snapshot.news_observation_detail.krx_reference_status, "exact");
    assert.equal(snapshot.news_observation_detail.direct_count, 1);
    assert.equal(snapshot.news_observation_detail.caution_count, 2);
    assert.equal(snapshot.news_observation_detail.market_context_count, 1);
    assert.equal(snapshot.news_observation_detail.news_digest[0].evidence_label, "종목 직접 매칭");
    assert.equal(snapshot.related_context.etf_source, "manual_mapping_stored_toss_etf_snapshot");
    assert.equal(snapshot.related_context.categories[0].related_etfs[0].etf_name, "Toss KODEX 200");
    const publicJson = JSON.stringify(snapshot);
    for (const key of ["operator_recommendation", "operator_summary_snapshot", "sentiment_score", "stock_impact"]) {
      assert.equal(publicJson.includes(key), false);
    }
    assert.equal(emptySnapshot.market_reference, null);
    assert.equal(emptySnapshot.stock_name, "기준일 이전 이름");
    assert.deepEqual(emptySnapshot.value_context.missing_labels, ["report", "toss", "current_price", "turnover", "investor_flow"]);
    assert.equal(emptySnapshot.value_context.news_collection_status, "next_check_needed");

    const database = new DatabaseSync(databasePath);
    try {
      const rawReport = database.prepare(`
        INSERT INTO reports (identity_key, stock_name, stock_code, title, broker_name, published_at, business_date,
                             target_price_value, opinion_normalized, collected_at)
        VALUES (?, '삼성전자', ?, ?, 'NH투자증권', ?, ?, ?, 'buy', ?)
      `);
      const addReport = (key, code, date, target) => {
        const stamp = date + "T11:00:00";
        rawReport.run(key, code, key, stamp, date, target, stamp);
      };
      const updateSource = database.prepare("UPDATE reports SET source_url = ?, source_id = ? WHERE identity_key = ?");
      updateSource.run("https://stock.naver.com.evil.invalid/research/company/3", "3", "detail-3");
      const wrongHost = service.getStockDetailSnapshot(businessDate, stockCode);
      assert.equal(wrongHost.target_price_trail.direction, null);
      assert.equal(wrongHost.target_price_trail.items[0].direction, null);
      updateSource.run("https://stock.naver.com/research/company/31", "3", "detail-3");
      assert.equal(service.getStockDetailSnapshot(businessDate, stockCode).target_price_trail.direction, null);
      updateSource.run(null, "3", "detail-3");
      assert.equal(service.getStockDetailSnapshot(businessDate, stockCode).target_price_trail.direction, null);
      updateSource.run("https://stock.naver.com/research/company/3", "3", "detail-3");
      addReport("unmatched-latest", stockCode, businessDate, 130000);
      database.prepare("UPDATE reports SET broker_name = '비교 대상 없는 증권사' WHERE identity_key = ?").run("unmatched-latest");
      updateSource.run("https://stock.naver.com/research/company/4", "4", "unmatched-latest");
      database.exec("UPDATE report_membership_legacy_boundary SET last_report_id = (SELECT MAX(id) FROM reports)");
      const newerDifferentBroker = service.getStockDetailSnapshot(businessDate, stockCode);
      assert.equal(newerDifferentBroker.report_evidence.status, "legacy_unverified");
      assert.equal(newerDifferentBroker.target_price_trail.current_target_price, 130000);
      assert.equal(newerDifferentBroker.target_price_trail.items[0].direction, null);
      assert.match(newerDifferentBroker.target_price_trail.summary, /NH투자증권.*95,000 → 110,000/);
      database.prepare("DELETE FROM reports WHERE identity_key = ?").run("unmatched-latest");

      const stockReportFixture = confirmedReportFixtures.find((report) => report.stock_code === stockCode &&
        report.business_date === "2026-05-08" && report.target_price_value !== null);
      assert.ok(stockReportFixture);
      const fixtureFields = Object.keys(stockReportFixture);
      database.prepare(`INSERT INTO reports (${fixtureFields.join(", ")})
                        VALUES (${fixtureFields.map(() => "?").join(", ")})`).run(...Object.values(stockReportFixture));
      addReport("url-less-unclassified", stockCode, "2026-05-08", 121000);
      database.exec("UPDATE report_membership_legacy_boundary SET last_report_id = (SELECT MAX(id) FROM reports)");
      const fixtureDay = service.getStockDetailSnapshot("2026-05-08", stockCode);
      assert.deepEqual(fixtureDay.reports.map((item) => item.title), ["url-less-unclassified"]);
      assert.match(fixtureDay.report_evidence.message, /확인된 테스트 자료 1건/);
      assert.equal(fixtureDay.target_price_trail.current_target_price, 121000);
      assert.equal(fixtureDay.target_price_trail.items.length, 1);
      assert.equal(fixtureDay.target_price_trail.direction, null);
      database.prepare("UPDATE reports SET collected_at = ? WHERE identity_key = ?")
        .run("2026-05-08T18:00:01", stockReportFixture.identity_key);
      const nearMatch = service.getStockDetailSnapshot("2026-05-08", stockCode);
      assert.equal(nearMatch.reports.length, 2);
      assert.doesNotMatch(nearMatch.report_evidence.message, /확인된 테스트 자료/);
      database.prepare("DELETE FROM reports WHERE identity_key IN (?, ?)")
        .run(stockReportFixture.identity_key, "url-less-unclassified");
      database.prepare(`
        INSERT INTO daily_stock_summaries (business_date, stock_name, stock_code, mention_count, broker_display,
                                          target_price_min, target_price_max, dominant_opinion, generated_at)
        VALUES ('2026-10-06', '이전 저장 이름', '005930', 2, '증권사 둘', 81000, 85000, 'buy', '2026-10-06T20:00:00')
      `).run();
      addReport("later-date", stockCode, "2026-10-09", 150000);
      const aggregateOnly = service.getStockDetailSnapshot("2026-10-06", stockCode);
      assert.equal(aggregateOnly.stock_name, "이전 저장 이름");
      assert.equal(aggregateOnly.report_evidence.summary_count, 2);
      assert.equal(aggregateOnly.report_evidence.stored_count, 0);
      assert.match(aggregateOnly.report_empty_state, /과거 집계 2건.*구성 미확인/);
      assert.equal(aggregateOnly.target_price_trail.current_target_price, null);
      assert.equal(aggregateOnly.target_price_trail.direction, null);

      database.prepare("UPDATE reports SET stock_code = NULL WHERE identity_key = 'detail-1'").run();
      database.prepare("INSERT INTO report_membership_days VALUES (?, ?)").run(businessDate, "2026-10-08T20:00:00");
      const addMember = database.prepare("INSERT INTO report_membership_members VALUES (?, ?, ?, '삼성전자', ?)");
      addMember.run(businessDate, "detail-1", stockCode, "same_day_exact_name");
      addMember.run(businessDate, "detail-2", stockCode, "direct_code");
      addReport("unpublished-current", stockCode, businessDate, 130000);
      const published = service.getStockDetailSnapshot(businessDate, stockCode);
      assert.equal(published.report_evidence.status, "published");
      assert.deepEqual(published.reports.map((report) => report.title), ["목표가와 의견 없음", "업황 회복"]);
      assert.ok(published.reports.every((report) => report.stock_code === stockCode));
      assert.equal(published.target_price_trail.latest_report_date, businessDate);
      assert.equal(published.target_price_trail.current_target_price, 110000);
      assert.equal(published.target_price_trail.direction, "up");
      assert.match(published.target_price_trail.summary, /NH투자증권 · 2026-10-07 대비 · 목표가 ↑ 95,000 → 110,000/);

      const knownZero = service.getStockDetailSnapshot(businessDate, "000660");
      assert.equal(knownZero.report_evidence.status, "published");
      assert.equal(knownZero.report_evidence.stored_count, 0);
      assert.match(knownZero.report_empty_state, /선택일 저장 리포트가 없습니다/);
      assert.equal(knownZero.target_price_trail.direction, null);

      database.prepare("UPDATE reports SET target_price_value = 110000 WHERE identity_key = 'detail-3'").run();
      assert.equal(service.getStockDetailSnapshot(businessDate, stockCode).target_price_trail.direction, "flat");
      addReport("conflicting-prior", stockCode, "2026-10-07", 93000);
      assert.equal(service.getStockDetailSnapshot(businessDate, stockCode).target_price_trail.direction, "flat");
      database.prepare("INSERT INTO report_membership_days VALUES (?, ?)").run("2026-10-07", "2026-10-07T20:00:00");
      addMember.run("2026-10-07", "detail-3", stockCode, "direct_code");
      addMember.run("2026-10-07", "conflicting-prior", stockCode, "direct_code");
      const conflict = service.getStockDetailSnapshot(businessDate, stockCode);
      assert.equal(conflict.target_price_trail.direction, null);
      assert.match(conflict.target_price_trail.summary, /비교 목표가를 확인할 수 없습니다/);
      assert.doesNotMatch(conflict.target_price_trail.summary, /최근 조정 없음|유지/);
    } finally {
      database.close();
    }
  } finally {
    if (previousDatabasePath === undefined) delete process.env.STOCK_MONITOR_DB_PATH;
    else process.env.STOCK_MONITOR_DB_PATH = previousDatabasePath;
    if (previousTimezone === undefined) delete process.env.STOCK_MONITOR_TIMEZONE;
    else process.env.STOCK_MONITOR_TIMEZONE = previousTimezone;
    if (previousOverlayPath === undefined) delete process.env.STOCK_MONITOR_ROTATION_OVERLAY_COORDINATES_PATH;
    else process.env.STOCK_MONITOR_ROTATION_OVERLAY_COORDINATES_PATH = previousOverlayPath;
    rmSync(root, { recursive: true, force: true });
  }
});

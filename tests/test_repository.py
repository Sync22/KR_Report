import json
import os
import sqlite3
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import date, datetime
from pathlib import Path
from threading import Event

import pytest

from stock_monitor.db import repository as repository_module
from stock_monitor.db import schema as schema_module
from stock_monitor.db.repository import StockMonitorRepository
from stock_monitor.db.schema import SCHEMA_STATEMENTS, SCHEMA_VERSION, SchemaMigration
from stock_monitor.models import (
    AppSetting,
    CategoryCatalogItem,
    CategoryMembershipSnapshot,
    EtfDailySnapshot,
    InvestorNetBuyTopDaily,
    KrxStockMetadataSnapshot,
    MarketIndexDailySnapshot,
    MarketInvestorFlowDaily,
    NewsIntelligenceRun,
    OperationEvent,
    Opinion,
    Report,
    ReportLinkedNewsEvidenceRecord,
    StockInvestorFlowDaily,
    StockMarketDailySnapshot,
    StockMetadata,
    StockThemeMembership,
    TossPriorityQuoteBaseline,
    TossMarketContextSnapshot,
    TossStockUniverseEntry,
    WorkerState,
)


def _report(
    *,
    identity_key: str | None = None,
    source_id: str | None = "91999",
    stock_name: str = "삼성전자",
    stock_code: str | None = "005930",
    business_date: date = date(2026, 4, 24),
    collected_at: datetime = datetime(2026, 4, 25, 8, 0, 0),
    published_at: datetime = datetime(2026, 4, 24, 0, 0, 0),
    title: str = "업황 회복 가시화",
    source_url: str = "https://stock.naver.com/research/company/91999",
) -> Report:
    return Report(
        stock_name=stock_name,
        stock_code=stock_code,
        title=title,
        broker_name="NH투자증권",
        published_at=published_at,
        collected_at=collected_at,
        business_date=business_date,
        target_price_raw="92000",
        target_price_value=92000,
        opinion_raw="Buy",
        opinion_normalized=Opinion.BUY.value,
        source_url=source_url,
        source_id=source_id,
        identity_key=identity_key,
    )


def test_insert_reports_skips_existing_source_id_even_if_identity_scheme_changed(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()

    legacy_report = _report(identity_key="legacy-identity")
    current_report = _report()

    first = repository.insert_reports([legacy_report])
    second = repository.insert_reports([current_report])

    assert first.inserted == 1
    assert second.inserted == 0
    assert len(repository.list_reports_for_business_date(date(2026, 4, 24))) == 1


def test_rebuild_daily_summaries_holds_a_write_lock_while_reading_reports(tmp_path, monkeypatch) -> None:
    database_path = tmp_path / "stock_monitor.db"
    repository = StockMonitorRepository(database_path)
    repository.initialize()
    business_date = date(2026, 4, 24)
    repository.insert_reports([_report(business_date=business_date)])

    build_started = Event()
    release_build = Event()
    build_groups = repository_module.build_daily_summary_groups
    original_connect = repository.connect
    transaction_states_at_report_read: list[bool] = []

    @contextmanager
    def track_connection():
        with original_connect() as connection:
            connection.set_trace_callback(
                lambda statement: transaction_states_at_report_read.append(connection.in_transaction)
                if "FROM reports" in statement
                else None
            )
            yield connection

    def pause_build(reports, *, timezone, generated_at):
        build_started.set()
        assert release_build.wait(timeout=5)
        return build_groups(reports, timezone=timezone, generated_at=generated_at)

    monkeypatch.setattr(repository_module, "build_daily_summary_groups", pause_build)
    monkeypatch.setattr(repository, "connect", track_connection)

    with ThreadPoolExecutor(max_workers=1) as executor:
        future = executor.submit(repository.rebuild_daily_summaries, business_date)
        try:
            assert build_started.wait(timeout=3)
            probe = sqlite3.connect(database_path, timeout=0)
            probe.execute("PRAGMA busy_timeout = 0")
            try:
                with pytest.raises(sqlite3.OperationalError, match="locked"):
                    probe.execute("BEGIN IMMEDIATE")
            finally:
                probe.rollback()
                probe.close()
        finally:
            release_build.set()

        assert len(future.result(timeout=3)) == 1

    assert transaction_states_at_report_read == [True]


def _read_report_publication(repository, business_date):
    with repository.connect() as connection:
        date_key = business_date.isoformat()
        day = connection.execute(
            "SELECT generated_at FROM report_membership_days WHERE business_date = ?", (date_key,)
        ).fetchone()
        members = connection.execute(
            """
            SELECT identity_key, stock_code, stock_name, match_method
            FROM report_membership_members
            WHERE business_date = ?
            ORDER BY identity_key
            """,
            (date_key,),
        ).fetchall()
    return day["generated_at"] if day else None, [tuple(member) for member in members]


def test_summary_publication_uses_the_same_primary_report_membership(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "published.db")
    repository.initialize()
    business_date = date(2026, 4, 24)
    other_date = date(2026, 4, 23)
    base = _report(
        source_id="same-day-direct",
        stock_name="Primary Issuer",
        title="Primary Issuer vs Other Issuer",
    )
    same_day = _report(
        source_id="same-day-resolved", stock_name="Primary  Issuer", stock_code=None, title="Same-day note"
    )
    other_day = _report(
        source_id="different-day-uncoded",
        stock_name="Primary Issuer",
        stock_code=None,
        business_date=other_date,
        published_at=datetime(2026, 4, 23),
        title="Previous day's note",
    )
    own_report = _report(
        source_id="other-issuer", stock_name="Other Issuer", stock_code="000660", title="Other Issuer only"
    )
    assert repository.insert_reports([base, same_day, own_report, other_day]).inserted == 4
    assert repository.insert_reports([same_day]).inserted == 0

    summaries = repository.rebuild_daily_summaries(business_date)
    assert {summary.stock_code: summary.mention_count for summary in summaries} == {"005930": 2, "000660": 1}
    timestamp, membership = _read_report_publication(repository, business_date)
    assert {summary.generated_at.isoformat() for summary in summaries} == {timestamp}
    assert set(membership) == {
        (base.with_identity().identity_key, "005930", "Primary Issuer", "direct_code"),
        (same_day.with_identity().identity_key, "005930", "Primary Issuer", "same_day_exact_name"),
        (own_report.with_identity().identity_key, "000660", "Other Issuer", "direct_code"),
    }

    assert repository.rebuild_daily_summaries(other_date)[0].stock_code is None
    assert _read_report_publication(repository, other_date)[1] == [
        (other_day.with_identity().identity_key, None, "Primary Issuer", "unlinked")
    ]

    empty_date = date(2026, 4, 22)
    assert _read_report_publication(repository, empty_date) == (None, [])
    assert repository.rebuild_daily_summaries(empty_date) == []
    zero_timestamp, zero_members = _read_report_publication(repository, empty_date)
    assert zero_timestamp is not None
    assert zero_members == []


def test_refresh_keeps_last_publication_on_failure_and_can_replace_equal_count_members(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "previous.db")
    repository.initialize()
    business_date = date(2026, 4, 24)
    first = _report(source_id="first", stock_name="Shared Name", title="First")
    blank = _report(source_id="blank", stock_name="Shared Name", stock_code=None, title="No stored code")
    repository.insert_reports([first, blank])
    first_summary = repository.rebuild_daily_summaries(business_date)
    first_publication = _read_report_publication(repository, business_date)

    conflicting = _report(source_id="conflict", stock_name="Shared Name", stock_code="000660", title="Conflict")
    replacement = _report(source_id="replacement", stock_name="Shared Name", title="Second direct")
    repository.insert_reports([conflicting, replacement])
    assert len(repository.list_reports_for_business_date(business_date)) == 4
    assert _read_report_publication(repository, business_date) == first_publication

    with repository.connect() as connection, connection:
        connection.execute(
            """
            CREATE TRIGGER fail_report_publication BEFORE INSERT ON report_membership_members
            BEGIN SELECT RAISE(ABORT, 'publication failed'); END
            """
        )
    with pytest.raises(sqlite3.IntegrityError, match="publication failed"):
        repository.rebuild_daily_summaries(business_date)
    assert _read_report_publication(repository, business_date) == first_publication
    assert repository.list_daily_summaries(business_date) == first_summary

    with repository.connect() as connection, connection:
        connection.execute("DROP TRIGGER fail_report_publication")
    summary = repository.rebuild_daily_summaries(business_date)
    _, membership = _read_report_publication(repository, business_date)
    assert {item.stock_code: item.mention_count for item in summary} == {"005930": 2, "000660": 1, None: 1}
    assert {identity for identity, code, _, _ in membership if code == "005930"} == {
        first.with_identity().identity_key, replacement.with_identity().identity_key
    }
    assert (blank.with_identity().identity_key, None, "Shared Name", "unlinked") in membership


def test_legacy_aggregate_remains_until_raw_groups_cover_it(tmp_path) -> None:
    database_path = tmp_path / "old.db"
    with sqlite3.connect(database_path) as connection:
        for statement in SCHEMA_STATEMENTS:
            connection.execute(statement)
        for migration in schema_module.SCHEMA_MIGRATIONS:
            if migration.version <= 13:
                for statement in migration.statements:
                    connection.execute(statement)
        connection.execute("PRAGMA user_version = 13")
        connection.execute(
            """
            INSERT INTO daily_stock_summaries (
                business_date, stock_name, stock_code, mention_count, broker_display, dominant_opinion, generated_at
            ) VALUES ('2026-04-24', 'Primary Issuer', '005930', 2, 'Legacy(2)', 'N/A', '2026-04-24T18:00:00')
            """
        )
    repository = StockMonitorRepository(database_path)
    assert repository.migrate_schema(dry_run=True).pending_versions == (14,)
    assert repository.migrate_schema().current_version == 14
    business_date = date(2026, 4, 24)
    legacy = repository.list_daily_summaries(business_date)
    assert legacy[0].mention_count == 2
    assert repository.rebuild_daily_summaries(business_date) == legacy
    assert _read_report_publication(repository, business_date) == (None, [])

    first = _report(source_id="primary", stock_name="Primary Issuer", title="A primary row")
    different = _report(
        source_id="other", stock_name="Other Issuer", stock_code="000660", title="A different issuer's row"
    )
    repository.insert_reports([first, different])
    assert len(repository.list_reports_for_business_date(business_date)) == 2
    assert repository.rebuild_daily_summaries(business_date) == legacy
    assert _read_report_publication(repository, business_date) == (None, [])

    repository.insert_reports([_report(source_id="second", stock_name="Primary Issuer", title="Second primary row")])
    summaries = repository.rebuild_daily_summaries(business_date)
    assert {item.stock_code: item.mention_count for item in summaries} == {"005930": 2, "000660": 1}
    assert _read_report_publication(repository, business_date)[0] is not None


def test_repository_initializes_fk_and_schema_version(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()

    with repository.connect() as connection:
        foreign_keys = connection.execute("PRAGMA foreign_keys").fetchone()[0]
        busy_timeout = connection.execute("PRAGMA busy_timeout").fetchone()[0]
        cache_size = connection.execute("PRAGMA cache_size").fetchone()[0]
        temp_store = connection.execute("PRAGMA temp_store").fetchone()[0]
        synchronous = connection.execute("PRAGMA synchronous").fetchone()[0]
        user_version = connection.execute("PRAGMA user_version").fetchone()[0]
        migration_rows = connection.execute(
            "SELECT version, name FROM schema_migrations ORDER BY version"
        ).fetchall()
        snapshot_tables = {
            row["name"]
            for row in connection.execute(
                """
                SELECT name
                FROM sqlite_master
                WHERE type = 'table'
                  AND name IN (
                      'stock_market_daily',
                      'etf_daily_snapshots',
                      'krx_stock_metadata',
                      'market_index_daily',
                      'app_settings',
                      'admin_audit_log',
                      'stock_investor_flow_daily',
                      'market_investor_flow_daily',
                      'investor_net_buy_top_daily',
                      'category_master',
                          'category_membership_snapshots',
                          'toss_priority_quote_baselines',
                          'toss_market_context_snapshots',
                          'toss_stock_universe_cache',
                          'chart_alert_outbox'
                  )
                """
            ).fetchall()
        }

    assert foreign_keys == 1
    assert busy_timeout == 30_000
    assert cache_size == -32768
    assert temp_store == 2
    assert synchronous == 1
    assert user_version == SCHEMA_VERSION
    assert [(row["version"], row["name"]) for row in migration_rows] == [
        (1, "baseline_schema"),
        (2, "krx_market_snapshots"),
        (3, "app_settings_and_audit_log"),
        (4, "krx_investor_flow_tables"),
        (5, "category_snapshots"),
        (6, "news_intelligence_observation"),
        (7, "news_intelligence_reference_dates"),
        (8, "toss_priority_quote_baselines"),
        (9, "toss_market_context_snapshots"),
        (10, "news_evidence_lineage"),
        (11, "toss_stock_universe_cache"),
        (12, "chart_alert_outbox"),
        (13, "daily_summary_fragment_attempted_at"),
        (14, "report_membership"),
    ]
    assert snapshot_tables == {
        "stock_market_daily",
        "etf_daily_snapshots",
        "krx_stock_metadata",
        "market_index_daily",
        "app_settings",
        "admin_audit_log",
        "stock_investor_flow_daily",
        "market_investor_flow_daily",
        "investor_net_buy_top_daily",
        "category_master",
        "category_membership_snapshots",
        "toss_priority_quote_baselines",
        "toss_market_context_snapshots",
        "toss_stock_universe_cache",
        "chart_alert_outbox",
    }


def test_repository_read_session_reuses_connection_for_nested_reads(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()

    with repository.read_session():
        with repository.connect() as first_connection:
            with repository.connect() as second_connection:
                assert second_connection is first_connection


def test_repository_read_session_rejects_sqlite_writes(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()

    with repository.read_session():
        with repository.connect() as connection:
            try:
                connection.execute("CREATE TABLE forbidden_read_session_write (id INTEGER)")
            except sqlite3.OperationalError as error:
                assert "readonly" in str(error).lower()
            else:
                raise AssertionError("read_session must reject SQLite writes")


def test_repository_saves_toss_priority_quote_baselines(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    business_date = date(2026, 6, 18)
    row = TossPriorityQuoteBaseline(
        business_date=business_date,
        stock_code="005930",
        stock_name="삼성전자",
        baseline_time="20:00",
        last_price=72000,
        currency="KRW",
        source="toss_openapi",
        fetched_at=datetime(2026, 6, 18, 20, 0, 3),
    )

    repository.save_toss_priority_quote_baselines([row])

    assert repository.list_toss_priority_quote_baselines(
        business_date=business_date,
        stock_codes=["005930"],
    ) == [row]


def test_repository_replays_latest_toss_market_context_snapshot(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    business_date = date(2026, 7, 10)
    earlier = datetime(2026, 7, 10, 15, 0, 0)
    latest = datetime(2026, 7, 10, 15, 15, 0)
    rows = [
        TossMarketContextSnapshot(
            business_date=business_date,
            observed_at=latest,
            rank=rank,
            stock_code=stock_code,
            trading_amount=amount,
            trading_volume=volume,
            source="toss_openapi",
            checked_at=latest,
        )
        for rank, stock_code, amount, volume in ((1, "005930", 1000, 100), (2, "000660", 900, 90))
    ]
    repository.save_toss_market_context_snapshots(
        [
            TossMarketContextSnapshot(
                business_date=business_date,
                observed_at=earlier,
                rank=1,
                stock_code="005930",
                trading_amount=800,
                trading_volume=80,
                source="toss_openapi",
                checked_at=earlier,
            ),
            *rows,
        ]
    )

    assert repository.list_latest_toss_market_context_snapshot(business_date=business_date) == rows


def test_repository_searches_only_latest_toss_stock_universe_snapshot(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    first_date = date(2026, 9, 28)
    second_date = date(2026, 9, 29)
    first_rows = [
        TossStockUniverseEntry(
            business_date=first_date,
            market="KOSPI",
            stock_code="005930",
            stock_name="삼성전자",
            security_type="STOCK",
            is_common_share=True,
            isin_code="KR7005930003",
            fetched_at=datetime(2026, 9, 28, 20, 5),
        ),
        TossStockUniverseEntry(
            business_date=first_date,
            market="KOSPI",
            stock_code="069500",
            stock_name="KODEX 200",
            security_type="ETF",
            is_common_share=False,
            isin_code="KR7069500007",
            fetched_at=datetime(2026, 9, 28, 20, 5),
        ),
    ]
    repository.upsert_toss_stock_universe_cache(first_rows)
    assert repository.latest_toss_stock_universe_snapshot_date() == first_date
    assert [row.stock_code for row in repository.search_toss_stock_universe("KODEX")] == ["069500"]

    repository.upsert_toss_stock_universe_cache(
        [
            TossStockUniverseEntry(
                business_date=second_date,
                market="KOSPI",
                stock_code="005930",
                stock_name="삼성전자",
                security_type="STOCK",
                is_common_share=True,
                isin_code="KR7005930003",
                fetched_at=datetime(2026, 9, 29, 20, 5),
            )
        ]
    )

    assert repository.latest_toss_stock_universe_snapshot_date() == second_date
    assert repository.search_toss_stock_universe("KODEX") == []
    assert repository.search_toss_stock_universe("삼성", as_of_date=first_date) == []
    assert [row.stock_code for row in repository.search_toss_stock_universe("삼성", as_of_date=second_date)] == [
        "005930"
    ]

    stale_write_count = repository.upsert_toss_stock_universe_cache(first_rows)
    assert stale_write_count == 0
    assert repository.latest_toss_stock_universe_snapshot_date() == second_date
    assert repository.search_toss_stock_universe("KODEX") == []


def test_repository_gets_toss_stock_universe_market_as_of_date_without_future_rows(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    before_selected_date = date(2026, 7, 9)
    after_selected_date = date(2026, 7, 11)
    repository.upsert_toss_stock_universe_cache(
        [
            TossStockUniverseEntry(
                business_date=before_selected_date,
                market="KOSDAQ",
                stock_code="035420",
                stock_name="NAVER",
                security_type="STOCK",
                is_common_share=True,
                isin_code="KR7035420009",
                fetched_at=datetime(2026, 7, 9, 20, 5),
            )
        ]
    )
    repository.upsert_toss_stock_universe_cache(
        [
            TossStockUniverseEntry(
                business_date=after_selected_date,
                market="KOSPI",
                stock_code="035420",
                stock_name="NAVER",
                security_type="STOCK",
                is_common_share=True,
                isin_code="KR7035420009",
                fetched_at=datetime(2026, 7, 11, 20, 5),
            )
        ]
    )

    entry = repository.get_toss_stock_universe_entry_as_of(
        "035420",
        as_of_date=date(2026, 7, 10),
    )

    assert entry is not None
    assert entry.business_date == before_selected_date
    assert entry.market == "KOSDAQ"


def test_latest_toss_market_snapshot_date_ignores_candidate_only_rows(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    captured_date = date(2026, 7, 9)
    candidate_only_date = date(2026, 7, 10)
    captured_at = datetime(2026, 7, 9, 20, 5)
    repository.save_toss_market_context_snapshots(
        [
            TossMarketContextSnapshot(
                business_date=captured_date,
                observed_at=captured_at,
                rank=1,
                stock_code="005930",
                trading_amount=1000,
                trading_volume=100,
                source="toss_openapi",
                checked_at=captured_at,
            )
        ]
    )
    repository.upsert_stock_market_daily(
        [
            StockMarketDailySnapshot(
                business_date=candidate_only_date,
                stock_code="000660",
                stock_name="SK하이닉스",
                market="KOSPI",
                close_price=180_000,
                fetched_at=datetime(2026, 7, 10, 20, 5),
                source="toss_openapi",
            )
        ]
    )

    assert repository.latest_toss_market_snapshot_date() == captured_date
    assert repository.list_recent_toss_market_snapshot_dates(on_or_before=candidate_only_date, limit=5) == [
        captured_date
    ]


def test_latest_toss_market_snapshot_date_keeps_stored_market_rows(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    market_date = date(2026, 7, 9)
    repository.upsert_stock_market_daily(
        [
            StockMarketDailySnapshot(
                business_date=market_date,
                stock_code="005930",
                stock_name="삼성전자",
                market="KOSPI",
                close_price=100_000,
                change_percent=1.2,
                volume=1000,
                turnover=2_300_000_000_000,
                fetched_at=datetime(2026, 7, 9, 20, 5),
                source="toss_openapi",
            )
        ]
    )

    assert repository.latest_toss_market_snapshot_date() == market_date
    assert repository.list_recent_toss_market_snapshot_dates(on_or_before=market_date, limit=5) == [market_date]


def test_repository_initializes_news_intelligence_observation_tables(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()

    with repository.connect() as connection:
        tables = {
            row["name"]
            for row in connection.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
            ).fetchall()
        }
        indexes = {
            row["name"]
            for row in connection.execute(
                "SELECT name FROM sqlite_master WHERE type = 'index'"
            ).fetchall()
        }
        user_version = connection.execute("PRAGMA user_version").fetchone()[0]
        evidence_columns = {
            row["name"]: row["dflt_value"]
            for row in connection.execute("PRAGMA table_info(report_linked_news_evidence)").fetchall()
        }

    assert user_version == SCHEMA_VERSION
    assert "news_intelligence_runs" in tables
    assert "report_linked_news_evidence" in tables
    assert "idx_news_intelligence_runs_target_stock" in indexes
    assert "idx_report_linked_news_target_stock" in indexes
    assert "idx_report_linked_news_report_context" in indexes
    assert "idx_report_linked_news_url" in indexes
    assert evidence_columns["canonical_url"] == "''"
    assert evidence_columns["lineage_type"] == "'unknown'"
    assert evidence_columns["lineage_reason"] == "'legacy_row_unverified'"


def test_repository_saves_and_lists_report_linked_news_evidence(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()

    repository.save_news_intelligence_observation(
        _news_intelligence_run(),
        [_news_evidence()],
    )

    runs = repository.list_news_intelligence_runs(target_date=date(2026, 6, 1), stock_code="005930")
    rows = repository.list_report_linked_news_evidence(run_id="news-run-1")

    assert len(runs) == 1
    assert runs[0].aliases == ("삼전",)
    assert runs[0].warnings == ()
    assert runs[0].live_fetch is True
    assert len(rows) == 1
    assert rows[0].evidence_case == "report_direct_positive_news"
    assert rows[0].related_report_source_ids == ("91999", "92000")
    assert rows[0].event_types == ("Contract", "Earnings")
    assert rows[0].krx_reference_date == date(2026, 5, 29)
    assert rows[0].krx_turnover == 1_200_000_000
    assert rows[0].lineage_type == "unknown"
    assert rows[0].lineage_reason == "legacy_row_unverified"


def test_repository_news_intelligence_save_is_idempotent_within_run(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()

    run = _news_intelligence_run()
    evidence = _news_evidence()
    repository.save_news_intelligence_observation(run, [evidence])
    repository.save_news_intelligence_observation(run, [evidence])

    rows = repository.list_report_linked_news_evidence(run_id=run.run_id)

    assert len(rows) == 1


def test_repository_news_intelligence_preserves_repeated_runs(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()

    repository.save_news_intelligence_observation(
        _news_intelligence_run("news-run-1"),
        [_news_evidence(run_id="news-run-1", evidence_key="article-key")],
    )
    repository.save_news_intelligence_observation(
        _news_intelligence_run("news-run-2"),
        [_news_evidence(run_id="news-run-2", evidence_key="article-key")],
    )

    runs = repository.list_news_intelligence_runs(target_date=date(2026, 6, 1), stock_code="005930")
    rows = repository.list_report_linked_news_evidence(target_date=date(2026, 6, 1), stock_code="005930")

    assert {run.run_id for run in runs} == {"news-run-1", "news-run-2"}
    assert len(rows) == 2
    assert {row.run_id for row in rows} == {"news-run-1", "news-run-2"}


def test_repository_lists_news_evidence_for_runs_with_per_run_limit(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    repository.save_news_intelligence_observation(
        _news_intelligence_run("news-run-1"),
        [
            _news_evidence(run_id="news-run-1", evidence_key="run-1-a"),
            _news_evidence(run_id="news-run-1", evidence_key="run-1-b", url="https://example.test/run-1-b"),
        ],
    )
    repository.save_news_intelligence_observation(
        _news_intelligence_run("news-run-2"),
        [_news_evidence(run_id="news-run-2", evidence_key="run-2-a", url="https://example.test/run-2-a")],
    )

    rows = repository.list_report_linked_news_evidence_for_run_ids(
        ("news-run-1", "news-run-2"),
        limit_per_run=1,
    )

    assert len(rows) == 2
    assert {row.run_id for row in rows} == {"news-run-1", "news-run-2"}


def test_repository_news_intelligence_stores_json_fields_without_public_surface(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()

    repository.save_news_intelligence_observation(
        _news_intelligence_run(),
        [_news_evidence()],
    )

    with repository.connect() as connection:
        run_row = connection.execute("SELECT aliases_json, warnings_json FROM news_intelligence_runs").fetchone()
        evidence_row = connection.execute(
            "SELECT related_report_source_ids_json, event_types_json FROM report_linked_news_evidence"
        ).fetchone()

    assert json.loads(run_row["aliases_json"]) == ["삼전"]
    assert json.loads(run_row["warnings_json"]) == []
    assert json.loads(evidence_row["related_report_source_ids_json"]) == ["91999", "92000"]
    assert json.loads(evidence_row["event_types_json"]) == ["Contract", "Earnings"]


def test_repository_enable_wal_mode_sets_file_database_to_wal(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()

    mode = repository.enable_wal_mode()

    with repository.connect() as connection:
        current_mode = connection.execute("PRAGMA journal_mode").fetchone()[0]

    assert mode == "wal"
    assert current_mode == "wal"


def test_repository_migrate_schema_dry_run_does_not_create_database(tmp_path) -> None:
    db_path = tmp_path / "stock_monitor.db"
    repository = StockMonitorRepository(db_path)

    status = repository.migrate_schema(dry_run=True)

    assert status.current_version == 0
    assert status.target_version == SCHEMA_VERSION
    assert status.applied_versions == ()
    assert status.pending_versions == ()
    assert not db_path.exists()


def test_repository_migrate_schema_reports_existing_status(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()

    status = repository.migrate_schema(dry_run=True)

    assert status.current_version == SCHEMA_VERSION
    assert status.target_version == SCHEMA_VERSION
    assert status.applied_versions == tuple(range(1, SCHEMA_VERSION + 1))
    assert status.pending_versions == ()


def test_repository_migrates_v9_news_evidence_without_losing_legacy_row(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    repository.save_news_intelligence_observation(
        _news_intelligence_run(),
        [_news_evidence()],
    )
    with repository.connect() as connection:
        with connection:
            connection.execute("ALTER TABLE report_linked_news_evidence DROP COLUMN canonical_url")
            connection.execute("ALTER TABLE report_linked_news_evidence DROP COLUMN lineage_type")
            connection.execute("ALTER TABLE report_linked_news_evidence DROP COLUMN lineage_reason")
            connection.execute("ALTER TABLE daily_summary_delivery_fragments DROP COLUMN attempted_at")
            connection.execute("DELETE FROM schema_migrations WHERE version = 10")
            connection.execute("DELETE FROM schema_migrations WHERE version = 13")
            connection.execute("DROP TABLE report_membership_members")
            connection.execute("DROP TABLE report_membership_days")
            connection.execute("DROP TABLE report_membership_legacy_boundary")
            connection.execute("DELETE FROM schema_migrations WHERE version = 14")
            connection.execute("PRAGMA user_version = 9")

    status = repository.migrate_schema()
    rows = repository.list_report_linked_news_evidence(run_id="news-run-1")
    rerun_status = repository.migrate_schema()

    assert status.current_version == SCHEMA_VERSION
    assert len(rows) == 1
    assert rows[0].title == _news_evidence().title
    assert rows[0].url == _news_evidence().url
    assert rows[0].canonical_url == ""
    assert rows[0].lineage_type == "unknown"
    assert rows[0].lineage_reason == "legacy_row_unverified"
    assert rerun_status.current_version == SCHEMA_VERSION
    assert rerun_status.pending_versions == ()


def test_repository_initialize_seeds_migration_history_for_existing_v1_database(tmp_path) -> None:
    db_path = tmp_path / "stock_monitor.db"
    with sqlite3.connect(db_path) as connection:
        for statement in SCHEMA_STATEMENTS:
            connection.execute(statement)
        connection.execute("PRAGMA user_version = 1")
        connection.execute(
            """
            INSERT INTO reports (
                identity_key,
                stock_name,
                stock_code,
                title,
                broker_name,
                published_at,
                business_date,
                opinion_normalized,
                collected_at
            ) VALUES (
                'legacy-row',
                '삼성전자',
                '005930',
                '업황 회복 가시화',
                'NH투자증권',
                '2026-04-24T00:00:00',
                '2026-04-24',
                '매수',
                '2026-04-25T08:00:00'
            )
            """
        )

    repository = StockMonitorRepository(db_path)
    repository.initialize()

    with repository.connect() as connection:
        report_count = connection.execute("SELECT COUNT(*) FROM reports").fetchone()[0]
        migration_rows = connection.execute(
            "SELECT version, name FROM schema_migrations ORDER BY version"
        ).fetchall()

    assert report_count == 1
    assert [(row["version"], row["name"]) for row in migration_rows] == [
        (1, "baseline_schema"),
        (2, "krx_market_snapshots"),
        (3, "app_settings_and_audit_log"),
        (4, "krx_investor_flow_tables"),
        (5, "category_snapshots"),
        (6, "news_intelligence_observation"),
        (7, "news_intelligence_reference_dates"),
        (8, "toss_priority_quote_baselines"),
        (9, "toss_market_context_snapshots"),
        (10, "news_evidence_lineage"),
        (11, "toss_stock_universe_cache"),
        (12, "chart_alert_outbox"),
        (13, "daily_summary_fragment_attempted_at"),
        (14, "report_membership"),
    ]


def test_repository_initialize_is_noop_after_migration_history_seed(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    repository.initialize()

    with repository.connect() as connection:
        migration_count = connection.execute("SELECT COUNT(*) FROM schema_migrations").fetchone()[0]

    assert migration_count == SCHEMA_VERSION


def test_krx_snapshot_tables_enforce_daily_source_keys(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()

    with repository.connect() as connection:
        with connection:
            connection.execute(
                """
                INSERT INTO stock_market_daily (
                    business_date,
                    stock_code,
                    stock_name,
                    market,
                    close_price,
                    fetched_at,
                    source
                ) VALUES (
                    '2026-05-07',
                    '005930',
                    '삼성전자',
                    'KOSPI',
                    100000,
                    '2026-05-08T20:00:00',
                    'krx'
                )
                """
            )
            try:
                connection.execute(
                    """
                    INSERT INTO stock_market_daily (
                        business_date,
                        stock_code,
                        stock_name,
                        market,
                        close_price,
                        fetched_at,
                        source
                    ) VALUES (
                        '2026-05-07',
                        '005930',
                        '삼성전자',
                        'KOSPI',
                        100000,
                        '2026-05-08T20:01:00',
                        'krx'
                    )
                    """
                )
            except sqlite3.IntegrityError as exc:
                assert "UNIQUE" in str(exc)
            else:
                raise AssertionError("stock_market_daily should be unique by date, stock, and source")


def test_repository_upserts_stock_market_daily_snapshot(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    first = StockMarketDailySnapshot(
        business_date=date(2026, 5, 7),
        stock_code="005930",
        stock_name="삼성전자",
        market="KOSPI",
        close_price=100000,
        fetched_at=datetime(2026, 5, 8, 20, 0, 0),
    )
    second = StockMarketDailySnapshot(
        business_date=date(2026, 5, 7),
        stock_code="005930",
        stock_name="삼성전자",
        market="KOSPI",
        close_price=101000,
        fetched_at=datetime(2026, 5, 8, 20, 1, 0),
    )

    assert repository.upsert_stock_market_daily([first]) == 1
    assert repository.upsert_stock_market_daily([second]) == 1

    with repository.connect() as connection:
        row = connection.execute(
            "SELECT COUNT(*) AS count, close_price FROM stock_market_daily WHERE stock_code = '005930'"
        ).fetchone()

    assert row["count"] == 1
    assert row["close_price"] == 101000


def test_repository_lists_stock_market_daily_by_turnover(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    repository.upsert_stock_market_daily(
        [
            StockMarketDailySnapshot(
                business_date=date(2026, 5, 7),
                stock_code="005930",
                stock_name="삼성전자",
                market="KOSPI",
                turnover=10,
                fetched_at=datetime(2026, 5, 8, 20, 0, 0),
            ),
            StockMarketDailySnapshot(
                business_date=date(2026, 5, 7),
                stock_code="000660",
                stock_name="SK하이닉스",
                market="KOSPI",
                turnover=30,
                fetched_at=datetime(2026, 5, 8, 20, 0, 0),
            ),
        ]
    )

    rows = repository.list_stock_market_daily_by_turnover(date(2026, 5, 7), market="KOSPI", limit=1)

    assert len(rows) == 1
    assert rows[0].stock_code == "000660"


def test_repository_lists_stock_market_daily_for_codes_by_exact_date(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    repository.upsert_stock_market_daily(
        [
            StockMarketDailySnapshot(
                business_date=date(2026, 5, 7),
                stock_code="005930",
                stock_name="삼성전자",
                market="KOSPI",
                close_price=100000,
                change_percent=1.2,
                turnover=10,
                fetched_at=datetime(2026, 5, 8, 20, 0, 0),
            ),
            StockMarketDailySnapshot(
                business_date=date(2026, 5, 7),
                stock_code="000660",
                stock_name="SK하이닉스",
                market="KOSPI",
                close_price=200000,
                fetched_at=datetime(2026, 5, 8, 20, 0, 0),
            ),
            StockMarketDailySnapshot(
                business_date=date(2026, 5, 8),
                stock_code="005930",
                stock_name="삼성전자",
                market="KOSPI",
                close_price=101000,
                fetched_at=datetime(2026, 5, 8, 20, 0, 0),
            ),
        ]
    )

    rows = repository.list_stock_market_daily_for_codes(date(2026, 5, 7), ["005930", "005930", ""])

    assert len(rows) == 1
    assert rows[0].stock_code == "005930"
    assert rows[0].close_price == 100000
    assert rows[0].change_percent == 1.2


def test_repository_upserts_stock_investor_flow_daily(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    first = StockInvestorFlowDaily(
        business_date=date(2026, 5, 8),
        stock_code="329180",
        stock_name="HD현대중공업",
        market="KOSPI",
        investor_type="외국인",
        sell_volume=100,
        buy_volume=130,
        net_buy_volume=30,
        sell_amount=1_000_000,
        buy_amount=1_400_000,
        net_buy_amount=400_000,
        volume_unit="주",
        amount_unit="원",
        candidate_score=80,
        candidate_reasons="report;turnover",
        fetched_at=datetime(2026, 5, 8, 16, 50, 0),
    )
    updated = StockInvestorFlowDaily(
        business_date=date(2026, 5, 8),
        stock_code="329180",
        stock_name="HD현대중공업",
        market="KOSPI",
        investor_type="외국인",
        sell_volume=120,
        buy_volume=160,
        net_buy_volume=40,
        sell_amount=1_200_000,
        buy_amount=1_700_000,
        net_buy_amount=500_000,
        volume_unit="주",
        amount_unit="원",
        candidate_score=90,
        candidate_reasons="report;turnover;theme",
        fetched_at=datetime(2026, 5, 8, 16, 55, 0),
    )

    assert repository.upsert_stock_investor_flow_daily([first]) == 1
    assert repository.upsert_stock_investor_flow_daily([updated]) == 1

    rows = repository.list_stock_investor_flow_daily(date(2026, 5, 8), "329180")

    assert len(rows) == 1
    assert rows[0].investor_type == "외국인"
    assert rows[0].net_buy_volume == 40
    assert rows[0].net_buy_amount == 500_000
    assert rows[0].candidate_score == 90
    assert rows[0].candidate_reasons == "report;turnover;theme"


def test_repository_upserts_market_flow_and_net_buy_top_tables(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    fetched_at = datetime(2026, 5, 8, 16, 50, 0)

    assert repository.upsert_market_investor_flow_daily(
        [
            MarketInvestorFlowDaily(
                business_date=date(2026, 5, 8),
                market="KOSPI",
                investor_type="기관합계",
                sell_volume=1_000,
                buy_volume=1_300,
                net_buy_volume=300,
                sell_amount=10_000_000,
                buy_amount=13_000_000,
                net_buy_amount=3_000_000,
                volume_unit="주",
                amount_unit="원",
                fetched_at=fetched_at,
            )
        ]
    ) == 1
    assert repository.upsert_investor_net_buy_top_daily(
        [
            InvestorNetBuyTopDaily(
                business_date=date(2026, 5, 8),
                market="KOSPI",
                investor_type="외국인",
                rank=1,
                stock_code="005930",
                stock_name="삼성전자",
                net_buy_volume=2_000,
                net_buy_amount=20_000_000,
                fetched_at=fetched_at,
            )
        ]
    ) == 1

    market_rows = repository.list_market_investor_flow_daily(date(2026, 5, 8), "KOSPI")
    top_rows = repository.list_investor_net_buy_top_daily(date(2026, 5, 8), "KOSPI", "외국인")

    assert [(row.investor_type, row.net_buy_amount) for row in market_rows] == [("기관합계", 3_000_000)]
    assert [(row.rank, row.stock_code, row.net_buy_amount) for row in top_rows] == [
        (1, "005930", 20_000_000)
    ]


def test_repository_lists_recent_investor_flow_dates(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    fetched_at = datetime(2026, 5, 8, 16, 50, 0)
    repository.upsert_market_investor_flow_daily(
        [
            MarketInvestorFlowDaily(
                business_date=date(2026, 5, 8),
                market="STK",
                investor_type="외국인",
                net_buy_amount=1_000,
                fetched_at=fetched_at,
            ),
            MarketInvestorFlowDaily(
                business_date=date(2026, 5, 7),
                market="STK",
                investor_type="외국인",
                net_buy_amount=900,
                fetched_at=fetched_at,
            ),
        ]
    )
    repository.upsert_stock_investor_flow_daily(
        [
            StockInvestorFlowDaily(
                business_date=date(2026, 5, 6),
                stock_code="005930",
                stock_name="삼성전자",
                market="STK",
                investor_type="외국인",
                net_buy_amount=800,
                fetched_at=fetched_at,
            )
        ]
    )
    repository.upsert_investor_net_buy_top_daily(
        [
            InvestorNetBuyTopDaily(
                business_date=date(2026, 5, 9),
                market="STK",
                investor_type="foreign",
                rank=1,
                stock_code="005930",
                stock_name="삼성전자",
                net_buy_amount=2_000,
                fetched_at=fetched_at,
            )
        ]
    )

    dates = repository.list_recent_investor_flow_dates(on_or_before=date(2026, 5, 8), limit=3)

    assert dates == [date(2026, 5, 8), date(2026, 5, 7), date(2026, 5, 6)]


def test_repository_lists_reports_for_stock_on_business_date(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    first = _report(identity_key="identity-a", source_id="91999")
    second = _report(
        identity_key="identity-b",
        source_id="92000",
        published_at=datetime(2026, 4, 24, 1, 0, 0),
    )
    other_stock = _report(
        identity_key="identity-c",
        source_id="92001",
        stock_name="SK하이닉스",
        stock_code="000660",
    )
    other_date = _report(
        identity_key="identity-d",
        source_id="92002",
        business_date=date(2026, 4, 25),
        published_at=datetime(2026, 4, 25, 1, 0, 0),
    )
    repository.insert_reports([first, second, other_stock, other_date])

    reports = repository.list_reports_for_stock_on_business_date(date(2026, 4, 24), "005930")

    assert [report.identity_key for report in reports] == ["identity-b", "identity-a"]


def test_repository_returns_latest_krx_snapshot_date(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()

    assert repository.latest_krx_snapshot_date() is None

    repository.upsert_stock_market_daily(
        [
            StockMarketDailySnapshot(
                business_date=date(2026, 5, 7),
                stock_code="005930",
                stock_name="삼성전자",
                market="KOSPI",
                fetched_at=datetime(2026, 5, 8, 20, 0, 0),
            )
        ]
    )

    assert repository.latest_krx_snapshot_date() == date(2026, 5, 7)


def test_repository_counts_and_deletes_old_krx_snapshots_only(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    repository.upsert_stock_market_daily(
        [
            StockMarketDailySnapshot(
                business_date=date(2026, 1, 1),
                stock_code="005930",
                stock_name="삼성전자",
                market="KOSPI",
                fetched_at=datetime(2026, 1, 2, 20, 0, 0),
            ),
            StockMarketDailySnapshot(
                business_date=date(2026, 5, 7),
                stock_code="000660",
                stock_name="SK하이닉스",
                market="KOSPI",
                fetched_at=datetime(2026, 5, 8, 20, 0, 0),
            ),
        ]
    )
    repository.upsert_etf_daily_snapshots(
        [
            EtfDailySnapshot(
                business_date=date(2026, 1, 1),
                etf_code="069500",
                etf_name="KODEX 200",
                fetched_at=datetime(2026, 1, 2, 20, 0, 0),
            )
        ]
    )
    repository.upsert_market_index_daily(
        [
            MarketIndexDailySnapshot(
                business_date=date(2026, 1, 1),
                index_series="KOSPI",
                index_class="대표",
                index_name="코스피",
                fetched_at=datetime(2026, 1, 2, 20, 0, 0),
            )
        ]
    )
    repository.insert_reports([_report(business_date=date(2026, 1, 2), published_at=datetime(2026, 1, 2, 10), collected_at=datetime(2026, 1, 2, 11), source_id="old-report")])

    counts = repository.count_krx_snapshots_before(date(2026, 2, 1))
    deleted = repository.delete_krx_snapshots_before(date(2026, 2, 1))

    assert counts == {
        "stock_market_daily": 1,
        "etf_daily_snapshots": 1,
        "market_index_daily": 1,
    }
    assert deleted == counts
    assert repository.count_krx_snapshots_before(date(2026, 2, 1)) == {
        "stock_market_daily": 0,
        "etf_daily_snapshots": 0,
        "market_index_daily": 0,
    }
    assert len(repository.list_stock_market_daily_by_turnover(date(2026, 5, 7), market="KOSPI")) == 1
    with repository.connect() as connection:
        assert connection.execute("SELECT COUNT(*) FROM reports").fetchone()[0] == 1


def test_repository_counts_krx_snapshot_rows_for_date_by_endpoint(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    repository.upsert_stock_market_daily(
        [
            StockMarketDailySnapshot(
                business_date=date(2026, 5, 7),
                stock_code="005930",
                stock_name="삼성전자",
                market="KOSPI",
                fetched_at=datetime(2026, 5, 8, 20, 0, 0),
            )
        ]
    )
    repository.upsert_etf_daily_snapshots(
        [
            EtfDailySnapshot(
                business_date=date(2026, 5, 7),
                etf_code="069500",
                etf_name="KODEX 200",
                fetched_at=datetime(2026, 5, 8, 20, 0, 0),
            )
        ]
    )
    repository.upsert_market_index_daily(
        [
            MarketIndexDailySnapshot(
                business_date=date(2026, 5, 7),
                index_series="KOSPI",
                index_class="대표",
                index_name="코스피",
                fetched_at=datetime(2026, 5, 8, 20, 0, 0),
            )
        ]
    )

    counts = repository.count_krx_snapshot_rows_for_date(date(2026, 5, 7))

    assert counts["stock-kospi-daily"] == 1
    assert counts["stock-kosdaq-daily"] == 0
    assert counts["etf-daily"] == 1
    assert counts["index-kospi-daily"] == 1
    assert counts["index-kosdaq-daily"] == 0


def test_repository_initialize_fails_for_newer_database_version(tmp_path) -> None:
    db_path = tmp_path / "stock_monitor.db"
    with sqlite3.connect(db_path) as connection:
        connection.execute("PRAGMA user_version = 999")

    repository = StockMonitorRepository(db_path)

    try:
        repository.initialize()
    except RuntimeError as exc:
        assert "newer than supported version" in str(exc)
    else:
        raise AssertionError("initialize should reject a database newer than this code supports")


def test_repository_enforces_fragment_parent_run_fk(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()

    with repository.connect() as connection:
        with connection:
            try:
                connection.execute(
                    """
                    INSERT INTO daily_summary_delivery_fragments (
                        run_id,
                        fragment_index,
                        status,
                        message_text,
                        message_hash
                    ) VALUES ('missing-run', 0, 'pending', 'message', 'hash')
                    """
                )
            except sqlite3.IntegrityError as exc:
                assert "FOREIGN KEY" in str(exc)
            else:
                raise AssertionError("foreign key constraint should reject orphan fragments")


def test_insert_reports_uses_database_unique_indexes_for_legacy_duplicates(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    first = _report(identity_key="identity-a", source_id=None)
    second = _report(identity_key="identity-b", source_id=None)

    result = repository.insert_reports([first, second])

    assert result.attempted == 2
    assert result.inserted == 1
    assert len(repository.list_reports_for_business_date(date(2026, 4, 24))) == 1


def test_insert_reports_can_queue_intraday_batches_by_business_date(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()

    first = _report(identity_key="identity-a", source_id="91999")
    second = _report(
        identity_key="identity-b",
        source_id="92000",
        business_date=date(2026, 4, 27),
        collected_at=datetime(2026, 4, 27, 8, 30, 0),
        published_at=datetime(2026, 4, 27, 0, 0, 0),
    )

    result = repository.insert_reports([first, second], queue_intraday_alerts=True)

    assert result.inserted == 2
    assert len(result.intraday_batch_ids) == 2

    batches = repository.list_pending_intraday_alert_batches()
    assert len(batches) == 2
    assert [batch.business_date.isoformat() for batch in batches] == ["2026-04-24", "2026-04-27"]

    queued_reports = repository.list_reports_for_intraday_batch(batches[0].batch_id)
    assert len(queued_reports) == 1
    assert queued_reports[0].identity_key == "identity-a"


def test_repository_marks_multiple_intraday_batches_sent_together(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    first = _report(identity_key="identity-a", source_id="91999")
    second = _report(
        identity_key="identity-b",
        source_id="92000",
        title="memory rebound",
        published_at=datetime(2026, 4, 24, 1, 0, 0),
    )
    result = repository.insert_reports([first], queue_intraday_alerts=True)
    result = repository.insert_reports([second], queue_intraday_alerts=True)
    batch_ids = tuple(batch.batch_id for batch in repository.list_pending_intraday_alert_batches())

    repository.mark_intraday_alert_batches_sent(
        batch_ids,
        sent_at=datetime(2026, 4, 24, 9, 30, 0),
        message_id="message-1",
    )

    assert len(batch_ids) == 2
    assert repository.count_pending_intraday_alert_batches() == 0


def test_insert_reports_skips_source_id_duplicates_before_intraday_queueing(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()

    api_report = _report(identity_key="api-identity", source_id="91999")
    dom_report = _report(
        identity_key="dom-identity",
        source_id="91999",
        source_url="https://m.stock.naver.com/research/company/91999?foo=bar",
        title="DOM fallback duplicate",
    )

    result = repository.insert_reports([api_report, dom_report], queue_intraday_alerts=True)

    assert result.attempted == 2
    assert result.inserted == 1
    assert len(result.intraday_batch_ids) == 1
    assert len(repository.list_reports_for_business_date(date(2026, 4, 24))) == 1

    queued_reports = repository.list_reports_for_intraday_batch(result.intraday_batch_ids[0])
    assert len(queued_reports) == 1
    assert queued_reports[0].identity_key == "api-identity"

    with repository.connect() as connection:
        queued_count = connection.execute("SELECT COUNT(*) FROM intraday_alert_batch_reports").fetchone()[0]
    assert queued_count == 1


def test_repository_lists_intraday_batch_summaries_by_business_date(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()

    first = _report(identity_key="identity-a", source_id="91999")
    second = _report(
        identity_key="identity-b",
        source_id="92000",
        published_at=datetime(2026, 4, 24, 1, 0, 0),
    )
    third = _report(identity_key="identity-c", source_id="92001", stock_name="SK하이닉스", stock_code="000660")
    result = repository.insert_reports([first, second, third], queue_intraday_alerts=True)
    batch_id = result.intraday_batch_ids[0]
    repository.mark_intraday_alert_batch_sent(
        batch_id,
        sent_at=datetime(2026, 4, 24, 8, 35, 0),
        message_id="telegram-message-id",
    )
    with repository.connect() as connection:
        with connection:
            connection.execute(
                "UPDATE intraday_alert_batches SET created_at = ? WHERE batch_id = ?",
                ("2026-04-24T08:30:00", batch_id),
            )

    fourth = _report(identity_key="identity-d", source_id="92002", stock_name="LG전자", stock_code="066570")
    second_result = repository.insert_reports([fourth], queue_intraday_alerts=True)
    second_batch_id = second_result.intraday_batch_ids[0]
    repository.mark_intraday_alert_batch_failed(
        second_batch_id,
        attempted_at=datetime(2026, 4, 24, 9, 5, 0),
        error_detail="network timeout",
    )
    with repository.connect() as connection:
        with connection:
            connection.execute(
                "UPDATE intraday_alert_batches SET created_at = ? WHERE batch_id = ?",
                ("2026-04-24T09:00:00", second_batch_id),
            )

    summaries = repository.list_intraday_alert_batch_summaries(date(2026, 4, 24))

    assert [item.created_at.isoformat() for item in summaries] == [
        "2026-04-24T08:30:00",
        "2026-04-24T09:00:00",
    ]
    assert summaries[0].status == "sent"
    assert summaries[0].report_count == 3
    assert summaries[0].stock_count == 2
    assert summaries[1].status == "failed"
    assert summaries[1].report_count == 1
    assert summaries[1].stock_count == 1


def test_repository_records_recent_operation_events(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    event_time = datetime(2026, 5, 6, 8, 30, 0)

    repository.record_operation_event(
        OperationEvent(
            event_time=event_time,
            component="poll",
            event_type="manual-poll",
            status="success",
            business_date=date(2026, 5, 6),
            detail="inserted=3",
        )
    )

    events = repository.list_recent_operation_events(limit=1)
    assert len(events) == 1
    assert events[0].component == "poll"
    assert events[0].event_type == "manual-poll"
    assert events[0].business_date == date(2026, 5, 6)


def test_repository_filters_operation_events_without_recent_limit_truncation(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    target_date = date(2026, 5, 20)
    target_time = datetime(2026, 5, 20, 0, 10, 0)
    repository.record_operation_event(
        OperationEvent(
            event_time=target_time,
            component="krx",
            event_type="openapi-availability-probe",
            status="not_published",
            business_date=target_date,
            detail='{"endpoint":"stock-kospi-daily","called_at":"2026-05-20T08:00:00+09:00"}',
        )
    )

    for index in range(2100):
        repository.record_operation_event(
            OperationEvent(
                event_time=datetime(2026, 5, 21, 9, 0, 0),
                component="poll",
                event_type="manual-poll",
                status="success",
                business_date=date(2026, 5, 21),
                detail=f"noise={index}",
            )
        )

    events = repository.list_operation_events(
        component="krx",
        event_type="openapi-availability-probe",
        business_date=target_date,
        limit=None,
        ascending=True,
    )

    assert len(events) == 1
    assert events[0].component == "krx"
    assert events[0].event_type == "openapi-availability-probe"
    assert events[0].business_date == target_date
    assert events[0].detail and "stock-kospi-daily" in events[0].detail


def test_repository_manages_operator_pause_and_no_run_dates(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    updated_at = datetime(2026, 5, 6, 9, 0, 0)

    repository.set_operator_pause(paused=True, updated_at=updated_at, detail="test pause")
    repository.add_run_suppressed_date(date(2026, 6, 2), updated_at=updated_at, detail="personal off")

    assert repository.is_operator_paused() is True
    assert repository.is_db_run_suppressed_date(date(2026, 6, 2)) is True
    assert repository.list_db_run_suppressed_dates() == [date(2026, 6, 2)]

    repository.set_operator_pause(paused=False, updated_at=updated_at)
    repository.remove_run_suppressed_date(date(2026, 6, 2))

    assert repository.is_operator_paused() is False
    assert repository.is_db_run_suppressed_date(date(2026, 6, 2)) is False
    assert repository.list_db_run_suppressed_dates() == []


def test_repository_upserts_worker_state_without_mixing_operator_controls(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()

    repository.upsert_worker_state(
        WorkerState(
            worker_name="telegram_command_loop",
            status="starting",
            updated_at=datetime(2026, 5, 6, 8, 0, 0),
            last_started_at=datetime(2026, 5, 6, 8, 0, 0),
            interval_seconds=60,
            end_time="16:30",
        )
    )
    repository.upsert_worker_state(
        WorkerState(
            worker_name="telegram_command_loop",
            status="ok",
            updated_at=datetime(2026, 5, 6, 8, 1, 0),
            last_success_at=datetime(2026, 5, 6, 8, 1, 0),
            interval_seconds=60,
            end_time="16:30",
        )
    )

    state = repository.get_worker_state("telegram_command_loop")

    assert state is not None
    assert state.status == "ok"
    assert state.last_started_at == datetime(2026, 5, 6, 8, 0, 0)
    assert state.last_success_at == datetime(2026, 5, 6, 8, 1, 0)
    assert state.interval_seconds == 60
    assert state.end_time == "16:30"
    assert repository.list_operator_controls() == []


def test_repository_clears_worker_error_on_recovery_state(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()

    repository.upsert_worker_state(
        WorkerState(
            worker_name="telegram_command_loop",
            status="error",
            updated_at=datetime(2026, 5, 6, 8, 0, 0),
            last_error_at=datetime(2026, 5, 6, 8, 0, 0),
            last_error="telegram timeout",
        )
    )
    repository.upsert_worker_state(
        WorkerState(
            worker_name="telegram_command_loop",
            status="ok",
            updated_at=datetime(2026, 5, 6, 8, 1, 0),
            last_success_at=datetime(2026, 5, 6, 8, 1, 0),
        )
    )

    state = repository.get_worker_state("telegram_command_loop")

    assert state is not None
    assert state.status == "ok"
    assert state.last_error_at is None
    assert state.last_error is None


def test_repository_stores_app_setting_and_audit_log(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    updated_at = datetime(2026, 5, 9, 10, 0, 0)

    repository.set_app_setting(
        AppSetting(
            setting_key="daily_summary_min_mention_count",
            setting_value="3",
            value_type="int",
            updated_at=updated_at,
            updated_by="test",
            detail="noise reduction",
            restart_required=False,
        ),
        audit_actor="test",
        audit_detail="noise reduction",
    )

    setting = repository.get_app_setting("daily_summary_min_mention_count")
    logs = repository.list_admin_audit_logs()

    assert setting is not None
    assert setting.setting_value == "3"
    assert setting.value_type == "int"
    assert setting.updated_by == "test"
    assert setting.detail == "noise reduction"
    assert setting.restart_required is False
    assert len(logs) == 1
    assert logs[0].setting_key == "daily_summary_min_mention_count"
    assert logs[0].old_value is None
    assert logs[0].new_value == "3"
    assert logs[0].status == "success"


def test_repository_skips_duplicate_app_setting_audit_rows(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    setting = AppSetting(
        setting_key="notification_default_limit",
        setting_value="7",
        value_type="int",
        updated_at=datetime(2026, 5, 9, 10, 0, 0),
        updated_by="test",
        detail="same value",
        restart_required=False,
    )

    repository.set_app_setting(setting, audit_actor="test", audit_detail="first")
    repository.set_app_setting(setting, audit_actor="test", audit_detail="second")

    assert len(repository.list_admin_audit_logs()) == 1


def test_repository_resumes_daily_summary_delivery_fragments(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    business_date = date(2026, 4, 24)
    started_at = datetime(2026, 4, 25, 8, 0, 0)

    run = repository.start_or_resume_daily_summary_run(
        business_date=business_date,
        channel="telegram",
        summary_signature="signature-a",
        messages=["fragment 1", "fragment 2"],
        started_at=started_at,
    )
    assert run.total_fragments == 2
    assert [fragment.fragment_index for fragment in repository.list_pending_daily_summary_fragments(run.run_id)] == [0, 1]

    first_attempt_at = datetime(2026, 4, 25, 8, 0, 30)
    assert repository.claim_daily_summary_fragment(run.run_id, 0, attempted_at=first_attempt_at)
    repository.mark_daily_summary_fragment_sent(
        run.run_id,
        0,
        attempted_at=first_attempt_at,
        message_id="message-1",
        sent_at=datetime(2026, 4, 25, 8, 1, 0),
    )
    second_attempt_at = datetime(2026, 4, 25, 8, 1, 30)
    assert repository.claim_daily_summary_fragment(run.run_id, 1, attempted_at=second_attempt_at)
    repository.mark_daily_summary_fragment_failed(
        run.run_id,
        1,
        attempted_at=second_attempt_at,
        error_detail="network",
        failed_at=datetime(2026, 4, 25, 8, 2, 0),
    )

    resumed = repository.start_or_resume_daily_summary_run(
        business_date=business_date,
        channel="telegram",
        summary_signature="signature-a",
        messages=["fragment 1", "fragment 2"],
        started_at=datetime(2026, 4, 25, 8, 3, 0),
    )
    pending = repository.list_pending_daily_summary_fragments(resumed.run_id)

    assert resumed.run_id == run.run_id
    assert resumed.finished_at is None
    assert resumed.last_error is None
    assert [fragment.fragment_index for fragment in pending] == [1]
    assert pending[0].message_text == "fragment 2"

    retry_attempt_at = datetime(2026, 4, 25, 8, 3, 30)
    assert repository.claim_daily_summary_fragment(resumed.run_id, 1, attempted_at=retry_attempt_at)
    repository.mark_daily_summary_fragment_sent(
        resumed.run_id,
        1,
        attempted_at=retry_attempt_at,
        message_id="message-2",
        sent_at=datetime(2026, 4, 25, 8, 4, 0),
    )
    repository.complete_daily_summary_run(resumed.run_id, finished_at=datetime(2026, 4, 25, 8, 5, 0))

    fragments = repository.list_daily_summary_fragments(resumed.run_id)
    assert [fragment.status for fragment in fragments] == ["sent", "sent"]
    assert [fragment.message_id for fragment in fragments] == ["message-1", "message-2"]


def test_repository_claims_daily_summary_fragment_once_across_workers(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    run = repository.start_or_resume_daily_summary_run(
        business_date=date(2026, 4, 24),
        channel="telegram",
        summary_signature="signature-a",
        messages=["fragment 1"],
        started_at=datetime(2026, 4, 25, 8, 0, 0),
    )

    def claim() -> bool:
        return repository.claim_daily_summary_fragment(
            run.run_id,
            0,
            attempted_at=datetime(2026, 4, 25, 8, 1, 0),
        )

    with ThreadPoolExecutor(max_workers=2) as executor:
        claims = list(executor.map(lambda _index: claim(), range(2)))

    assert sorted(claims) == [False, True]
    with repository.connect() as connection:
        row = connection.execute(
            "SELECT status, attempted_at FROM daily_summary_delivery_fragments WHERE run_id = ?",
            (run.run_id,),
        ).fetchone()
        run_status = connection.execute(
            "SELECT status FROM daily_summary_delivery_runs WHERE run_id = ?",
            (run.run_id,),
        ).fetchone()["status"]
    assert row["status"] == "sending"
    assert row["attempted_at"] == "2026-04-25T08:01:00"
    assert run_status == "sending"


def test_repository_ignores_late_daily_summary_result_from_recovered_attempt(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    business_date = date(2026, 4, 24)
    messages = ["fragment"]
    signature = "signature-a"
    original_attempt_at = datetime(2026, 4, 24, 8, 0)
    run = repository.start_or_resume_daily_summary_run(
        business_date=business_date,
        channel="telegram",
        summary_signature=signature,
        messages=messages,
        started_at=original_attempt_at,
    )
    assert repository.claim_daily_summary_fragment(
        run.run_id,
        0,
        attempted_at=original_attempt_at,
    )

    retry_started_at = datetime(2026, 4, 24, 8, 2)
    repository.start_or_resume_daily_summary_run(
        business_date=business_date,
        channel="telegram",
        summary_signature=signature,
        messages=messages,
        started_at=retry_started_at,
        stale_before=datetime(2026, 4, 24, 8, 1),
        allow_ambiguous_repeat=True,
    )
    retry_attempt_at = datetime(2026, 4, 24, 8, 2, 1)
    assert repository.claim_daily_summary_fragment(
        run.run_id,
        0,
        attempted_at=retry_attempt_at,
    )

    repository.mark_daily_summary_fragment_sent(
        run.run_id,
        0,
        attempted_at=original_attempt_at,
        message_id="late-original-message",
        sent_at=datetime(2026, 4, 24, 8, 3),
    )

    with repository.connect() as connection:
        fragment = connection.execute(
            "SELECT status, attempted_at, message_id FROM daily_summary_delivery_fragments WHERE run_id = ?",
            (run.run_id,),
        ).fetchone()
    assert fragment["status"] == "sending"
    assert fragment["attempted_at"] == retry_attempt_at.isoformat()
    assert fragment["message_id"] is None


def test_delivery_attempt_cannot_finish_after_recovery_and_retry(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    business_date = date(2026, 4, 24)
    channel = "telegram_market_briefing"
    first_attempt = datetime(2026, 4, 24, 8, 0)
    first_id = repository.claim_delivery(
        business_date,
        channel,
        claimed_at=first_attempt,
        stale_before=first_attempt,
        detail="first attempt",
    )
    assert first_id is not None

    repository.recover_interrupted_market_briefing_deliveries(
        channel_prefix=channel,
        recovered_at=datetime(2026, 4, 24, 8, 1),
    )
    retry_id = repository.claim_delivery(
        business_date,
        channel,
        claimed_at=datetime(2026, 4, 24, 8, 2),
        stale_before=datetime(2026, 4, 24, 8, 1),
        detail="retry attempt",
        allow_ambiguous_repeat=True,
    )
    assert retry_id is not None

    with pytest.raises(RuntimeError, match="no longer sending"):
        repository.update_delivery_attempt(
            first_id,
            status="sent",
            delivered_at=datetime(2026, 4, 24, 8, 3),
            message_id="late-first-message",
            detail="first attempt",
        )

    with repository.connect() as connection:
        attempts = connection.execute(
            "SELECT status, message_id FROM delivery_log WHERE business_date = ? AND channel = ? ORDER BY id",
            (business_date.isoformat(), channel),
        ).fetchall()
    assert [tuple(row) for row in attempts] == [("ambiguous", None), ("sending", None)]


def test_repository_reconciles_late_success_for_the_same_recovered_attempt(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    business_date = date(2026, 4, 24)
    messages = ["fragment"]
    signature = "signature-a"
    attempted_at = datetime(2026, 4, 24, 8, 0)
    run = repository.start_or_resume_daily_summary_run(
        business_date=business_date,
        channel="telegram",
        summary_signature=signature,
        messages=messages,
        started_at=attempted_at,
    )
    assert repository.claim_daily_summary_fragment(run.run_id, 0, attempted_at=attempted_at)

    with pytest.raises(RuntimeError, match="operator review is required"):
        repository.start_or_resume_daily_summary_run(
            business_date=business_date,
            channel="telegram",
            summary_signature=signature,
            messages=messages,
            started_at=datetime(2026, 4, 24, 8, 2),
            stale_before=datetime(2026, 4, 24, 8, 1),
        )

    repository.mark_daily_summary_fragment_sent(
        run.run_id,
        0,
        attempted_at=attempted_at,
        message_id="late-success",
        sent_at=datetime(2026, 4, 24, 8, 3),
    )
    repository.complete_daily_summary_run(run.run_id, finished_at=datetime(2026, 4, 24, 8, 4))

    fragment = repository.list_daily_summary_fragments(run.run_id)[0]
    assert fragment.status == "sent"
    assert fragment.message_id == "late-success"
    with repository.connect() as connection:
        run_status = connection.execute(
            "SELECT status FROM daily_summary_delivery_runs WHERE run_id = ?",
            (run.run_id,),
        ).fetchone()["status"]
    assert run_status == "sent"


def test_schema_initialization_takes_immediate_lock_before_reading_version() -> None:
    connection = sqlite3.connect(":memory:")
    statements: list[str] = []
    connection.set_trace_callback(statements.append)

    schema_module.initialize_schema(connection)

    first_version_read = next(index for index, sql in enumerate(statements) if sql.startswith("PRAGMA user_version"))
    assert "BEGIN IMMEDIATE" in statements[:first_version_read]
    connection.close()


def test_two_processes_initialize_fresh_database_without_losing_migration_history(tmp_path) -> None:
    db_path = tmp_path / "stock_monitor.db"
    gate_path = tmp_path / "start"
    ready_paths = (tmp_path / "ready-1", tmp_path / "ready-2")
    worker = """
import sys
import time
from pathlib import Path
from stock_monitor.db.repository import StockMonitorRepository
database = Path(sys.argv[1])
gate = Path(sys.argv[2])
ready = Path(sys.argv[3])
ready.write_text("ready", encoding="ascii")
while not gate.exists():
    time.sleep(0.005)
StockMonitorRepository(database).initialize()
"""
    environment = os.environ.copy()
    environment["PYTHONPATH"] = os.pathsep.join(
        filter(None, [str(Path(__file__).resolve().parents[1] / "src"), environment.get("PYTHONPATH")])
    )
    processes: list[subprocess.Popen[str]] = []
    try:
        for ready_path in ready_paths:
            processes.append(
                subprocess.Popen(
                    [sys.executable, "-c", worker, str(db_path), str(gate_path), str(ready_path)],
                    cwd=Path(__file__).resolve().parents[1],
                    env=environment,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
            )
        deadline = time.monotonic() + 15
        while not all(ready_path.exists() for ready_path in ready_paths):
            if any(process.poll() is not None for process in processes):
                raise AssertionError("A schema initialization worker exited before reaching the barrier.")
            if time.monotonic() >= deadline:
                raise TimeoutError("Schema initialization workers did not reach the barrier in time.")
            time.sleep(0.01)
        gate_path.write_text("start", encoding="ascii")
        outputs = [process.communicate(timeout=15) for process in processes]

        assert [process.returncode for process in processes] == [0, 0], outputs
        with sqlite3.connect(db_path) as connection:
            assert connection.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION
            assert connection.execute("SELECT version FROM schema_migrations ORDER BY version").fetchall() == [
                (version,) for version in range(1, SCHEMA_VERSION + 1)
            ]
    finally:
        for process in processes:
            if process.poll() is None:
                process.terminate()
        for process in processes:
            try:
                process.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.communicate()


def test_failed_schema_13_migration_rolls_back_and_preserves_version_12_history(tmp_path, monkeypatch) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    with repository.connect() as connection:
        with connection:
            connection.execute("ALTER TABLE daily_summary_delivery_fragments DROP COLUMN attempted_at")
            connection.execute("DELETE FROM schema_migrations WHERE version = 13")
            connection.execute("DROP TABLE report_membership_members")
            connection.execute("DROP TABLE report_membership_days")
            connection.execute("DROP TABLE report_membership_legacy_boundary")
            connection.execute("DELETE FROM schema_migrations WHERE version = 14")
            connection.execute("PRAGMA user_version = 12")

    migration = next(item for item in schema_module.SCHEMA_MIGRATIONS if item.version == 13)
    monkeypatch.setattr(
        schema_module,
        "SCHEMA_MIGRATIONS",
        tuple(
            SchemaMigration(item.version, item.name, (*item.statements, "SELECT * FROM table_that_does_not_exist"))
            if item.version == 13
            else item
            for item in schema_module.SCHEMA_MIGRATIONS
        ),
    )
    connection = sqlite3.connect(repository.db_path)
    try:
        try:
            schema_module.initialize_schema(connection)
        except sqlite3.OperationalError:
            pass
        else:
            raise AssertionError("Expected schema migration failure")

        assert connection.execute("PRAGMA user_version").fetchone()[0] == 12
        assert connection.execute(
            "SELECT version FROM schema_migrations ORDER BY version"
        ).fetchall() == [(version,) for version in range(1, 13)]
        columns = {
            row[1]
            for row in connection.execute("PRAGMA table_info(daily_summary_delivery_fragments)")
        }
        assert "attempted_at" not in columns
    finally:
        connection.close()


def test_repository_supersedes_pending_daily_summary_run_when_signature_changes(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    business_date = date(2026, 4, 24)

    first = repository.start_or_resume_daily_summary_run(
        business_date=business_date,
        channel="telegram",
        summary_signature="signature-a",
        messages=["old"],
        started_at=datetime(2026, 4, 25, 8, 0, 0),
    )
    second = repository.start_or_resume_daily_summary_run(
        business_date=business_date,
        channel="telegram",
        summary_signature="signature-b",
        messages=["new"],
        started_at=datetime(2026, 4, 25, 8, 5, 0),
    )

    with repository.connect() as connection:
        rows = connection.execute(
            """
            SELECT run_id, status
            FROM daily_summary_delivery_runs
            ORDER BY started_at ASC
            """
        ).fetchall()

    assert first.run_id != second.run_id
    assert [(row["run_id"], row["status"]) for row in rows] == [
        (first.run_id, "superseded"),
        (second.run_id, "pending"),
    ]


def test_repository_upserts_stock_metadata_and_builds_sector_rollup(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    updated_at = datetime(2026, 5, 7, 9, 0, 0)

    repository.insert_reports(
        [
            _report(identity_key="identity-a", source_id="91001"),
            _report(
                identity_key="identity-b",
                source_id="91002",
                published_at=datetime(2026, 4, 24, 10, 0, 0),
            ),
        ]
    )
    repository.rebuild_daily_summaries(date(2026, 4, 24))
    repository.upsert_stock_metadata(
        StockMetadata(
            stock_code="005930",
            stock_name="삼성전자",
            sector_code="1010",
            sector_name="반도체",
            updated_at=updated_at,
        )
    )

    metadata = repository.get_stock_metadata("005930")
    rollups = repository.list_sector_rollups_for_business_date(date(2026, 4, 24))

    assert repository.count_stock_metadata() == 1
    assert metadata is not None
    assert metadata.sector_name == "반도체"
    assert len(rollups) == 1
    assert rollups[0].sector_name == "반도체"
    assert rollups[0].stock_count == 1
    assert rollups[0].report_count == 2


def test_repository_sector_rollup_merges_same_sector_name_with_different_codes(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    updated_at = datetime(2026, 5, 7, 9, 0, 0)

    repository.insert_reports(
        [
            _report(identity_key="identity-a", source_id="91001", stock_name="HD현대중공업", stock_code="329180"),
            _report(
                identity_key="identity-b",
                source_id="91002",
                stock_name="한화오션",
                stock_code="042660",
                published_at=datetime(2026, 4, 24, 10, 0, 0),
            ),
        ]
    )
    repository.rebuild_daily_summaries(date(2026, 4, 24))
    repository.upsert_stock_metadata_many(
        [
            StockMetadata(
                stock_code="329180",
                stock_name="HD현대중공업",
                sector_code="21",
                sector_name="조선",
                updated_at=updated_at,
            ),
            StockMetadata(
                stock_code="042660",
                stock_name="한화오션",
                sector_code="27",
                sector_name="조선",
                updated_at=updated_at,
            ),
        ]
    )

    rollups = repository.list_sector_rollups_for_business_date(date(2026, 4, 24))

    assert len(rollups) == 1
    assert rollups[0].sector_name == "조선"
    assert rollups[0].stock_count == 2
    assert rollups[0].report_count == 2


def test_repository_category_catalog_and_snapshot_rollup_uses_latest_snapshot_before_date(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    updated_at = datetime(2026, 5, 7, 9, 0, 0)

    repository.insert_reports(
        [
            _report(identity_key="identity-a", source_id="91001", stock_name="삼성전자", stock_code="005930"),
            _report(identity_key="identity-b", source_id="91002", stock_name="SK하이닉스", stock_code="000660"),
        ]
    )
    repository.rebuild_daily_summaries(date(2026, 4, 24))
    repository.upsert_category_catalog_items(
        [
            CategoryCatalogItem(
                category_type="sector",
                category_key="semi",
                display_name="반도체",
                source="test",
                enabled=True,
                updated_at=updated_at,
            )
        ]
    )
    repository.upsert_category_membership_snapshots(
        [
            CategoryMembershipSnapshot(
                snapshot_date=date(2026, 4, 20),
                category_type="sector",
                category_key="semi",
                display_name="반도체",
                stock_code="005930",
                stock_name="삼성전자",
                fetched_at=updated_at,
                source="test",
            ),
            CategoryMembershipSnapshot(
                snapshot_date=date(2026, 4, 26),
                category_type="sector",
                category_key="future",
                display_name="미래반영금지",
                stock_code="000660",
                stock_name="SK하이닉스",
                fetched_at=updated_at,
                source="test",
            ),
        ]
    )

    catalog = repository.list_category_catalog(category_type="sector", enabled_only=True)
    rollups = repository.list_category_rollups_for_business_date(date(2026, 4, 24), "sector")
    summaries = repository.list_daily_summaries_for_category(date(2026, 4, 24), "sector", "semi")

    assert catalog[0].category_key == "semi"
    assert repository.count_category_membership_snapshots() == 2
    assert [item.category_key for item in rollups] == ["semi"]
    assert rollups[0].snapshot_date == date(2026, 4, 20)
    assert rollups[0].mapping_source == "dated_snapshot"
    assert [summary.stock_code for summary in summaries] == ["005930"]


def test_repository_category_snapshot_uses_latest_snapshot_per_category_key(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    updated_at = datetime(2026, 5, 7, 9, 0, 0)

    repository.insert_reports(
        [
            _report(identity_key="identity-a", source_id="91001", stock_name="삼성전자", stock_code="005930"),
            _report(identity_key="identity-b", source_id="91002", stock_name="한화오션", stock_code="042660"),
        ]
    )
    repository.rebuild_daily_summaries(date(2026, 4, 24))
    repository.upsert_category_catalog_items(
        [
            CategoryCatalogItem("sector", "semi", "반도체", "test", True, updated_at),
            CategoryCatalogItem("sector", "ship", "조선", "test", True, updated_at),
        ]
    )
    repository.upsert_category_membership_snapshots(
        [
            CategoryMembershipSnapshot(date(2026, 4, 20), "sector", "semi", "반도체", "005930", "삼성전자", updated_at, "test"),
            CategoryMembershipSnapshot(date(2026, 4, 21), "sector", "ship", "조선", "042660", "한화오션", updated_at, "test"),
            CategoryMembershipSnapshot(date(2026, 4, 24), "sector", "semi", "반도체", "005930", "삼성전자", updated_at, "test"),
        ]
    )

    rollups = repository.list_category_rollups_for_business_date(date(2026, 4, 24), "sector")

    assert sorted((item.category_key, item.snapshot_date) for item in rollups) == [
        ("semi", date(2026, 4, 24)),
        ("ship", date(2026, 4, 21)),
    ]


def test_repository_web_view_category_display_name_does_not_mix_conflicting_keys(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    updated_at = datetime(2026, 5, 8, 9, 0, 0)

    repository.insert_reports(
        [
            _report(
                identity_key="space-a",
                source_id="93001",
                stock_name="한화에어로스페이스",
                stock_code="012450",
                business_date=date(2026, 5, 8),
                collected_at=updated_at,
                published_at=updated_at,
            ),
            _report(
                identity_key="ship-a",
                source_id="93002",
                stock_name="한화오션",
                stock_code="042660",
                business_date=date(2026, 5, 8),
                collected_at=updated_at,
                published_at=updated_at,
            ),
        ]
    )
    repository.rebuild_daily_summaries(date(2026, 5, 8))
    repository.upsert_category_catalog_items(
        [
            CategoryCatalogItem("sector", "27", "우주항공과국방", "test", True, updated_at),
            CategoryCatalogItem("sector", "24", "조선", "test", True, updated_at),
        ]
    )
    repository.upsert_category_membership_snapshots(
        [
            CategoryMembershipSnapshot(date(2026, 5, 8), "sector", "27", "우주항공과국방", "012450", "한화에어로스페이스", updated_at, "test"),
            CategoryMembershipSnapshot(date(2026, 5, 8), "sector", "27", "조선", "042660", "한화오션", updated_at, "test"),
            CategoryMembershipSnapshot(date(2026, 5, 8), "sector", "24", "우주항공과국방", "012450", "한화에어로스페이스", updated_at, "test"),
        ]
    )

    rollups = repository.list_category_rollups_by_display_name_for_business_date(date(2026, 5, 8), "sector")
    summaries = repository.list_daily_summaries_for_category_display_name(date(2026, 5, 8), "sector", "우주항공과국방")

    assert [item.display_name for item in rollups] == ["우주항공과국방", "조선"]
    assert [summary.stock_code for summary in summaries] == ["012450"]


def test_repository_lists_recent_stock_market_daily_for_single_code(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    fetched_at = datetime(2026, 5, 8, 20, 0, 0)

    repository.upsert_stock_market_daily(
        [
            StockMarketDailySnapshot(date(2026, 5, 6), "005930", "삼성전자", "KOSPI", fetched_at, volume=100),
            StockMarketDailySnapshot(date(2026, 5, 7), "005930", "삼성전자", "KOSPI", fetched_at, volume=200),
            StockMarketDailySnapshot(date(2026, 5, 8), "005930", "삼성전자", "KOSPI", fetched_at, volume=300),
            StockMarketDailySnapshot(date(2026, 5, 8), "000660", "SK하이닉스", "KOSPI", fetched_at, volume=999),
        ]
    )

    rows = repository.list_stock_market_daily_for_code_on_or_before(date(2026, 5, 8), "005930", limit=2)

    assert [(item.business_date, item.volume) for item in rows] == [
        (date(2026, 5, 8), 300),
        (date(2026, 5, 7), 200),
    ]


def test_repository_disabled_category_is_hidden_from_snapshot_and_fallback_reads(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    updated_at = datetime(2026, 5, 7, 9, 0, 0)

    repository.insert_reports([_report(identity_key="identity-a", source_id="91001")])
    repository.rebuild_daily_summaries(date(2026, 4, 24))
    repository.upsert_stock_metadata(
        StockMetadata(
            stock_code="005930",
            stock_name="삼성전자",
            sector_code="semi",
            sector_name="반도체",
            updated_at=updated_at,
        )
    )
    repository.upsert_category_catalog_items(
        [CategoryCatalogItem("sector", "반도체", "반도체", "test", False, updated_at)]
    )

    rollups = repository.list_category_rollups_for_business_date(date(2026, 4, 24), "sector")
    summaries = repository.list_daily_summaries_for_category(date(2026, 4, 24), "sector", "반도체")

    assert rollups == []
    assert summaries == []


def test_repository_category_snapshot_falls_back_to_latest_mapping_when_no_snapshot(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    updated_at = datetime(2026, 5, 7, 9, 0, 0)

    repository.insert_reports([_report(identity_key="identity-a", source_id="91001")])
    repository.rebuild_daily_summaries(date(2026, 4, 24))
    repository.upsert_stock_metadata(
        StockMetadata(
            stock_code="005930",
            stock_name="삼성전자",
            sector_code="1010",
            sector_name="반도체",
            updated_at=updated_at,
        )
    )

    rollups = repository.list_category_rollups_for_business_date(date(2026, 4, 24), "sector")

    assert len(rollups) == 1
    assert rollups[0].category_key == "반도체"
    assert rollups[0].mapping_source == "latest_mapping_fallback"
    assert rollups[0].snapshot_date is None


def test_repository_lists_daily_summaries_for_sector(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    updated_at = datetime(2026, 5, 7, 9, 0, 0)

    repository.insert_reports(
        [
            _report(identity_key="identity-a", source_id="91001", stock_name="HD현대중공업", stock_code="329180"),
            _report(
                identity_key="identity-b",
                source_id="91002",
                stock_name="한화오션",
                stock_code="042660",
                published_at=datetime(2026, 4, 24, 10, 0, 0),
            ),
            _report(identity_key="identity-c", source_id="91003", stock_name="삼성전자", stock_code="005930"),
        ]
    )
    repository.rebuild_daily_summaries(date(2026, 4, 24))
    repository.upsert_stock_metadata_many(
        [
            StockMetadata(
                stock_code="329180",
                stock_name="HD현대중공업",
                sector_code="21",
                sector_name="조선",
                updated_at=updated_at,
            ),
            StockMetadata(
                stock_code="042660",
                stock_name="한화오션",
                sector_code="27",
                sector_name="조선",
                updated_at=updated_at,
            ),
            StockMetadata(
                stock_code="005930",
                stock_name="삼성전자",
                sector_code="1010",
                sector_name="반도체",
                updated_at=updated_at,
            ),
        ]
    )

    summaries = repository.list_daily_summaries_for_sector(date(2026, 4, 24), "조선")

    assert [summary.stock_code for summary in summaries] == ["329180", "042660"]


def test_repository_lists_sector_trend(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    updated_at = datetime(2026, 5, 7, 9, 0, 0)

    repository.insert_reports(
        [
            _report(identity_key="identity-a", source_id="91001", stock_name="HD현대중공업", stock_code="329180"),
            _report(
                identity_key="identity-b",
                source_id="91002",
                stock_name="한화오션",
                stock_code="042660",
                published_at=datetime(2026, 4, 24, 10, 0, 0),
            ),
            _report(
                identity_key="identity-c",
                source_id="91003",
                stock_name="HD현대중공업",
                stock_code="329180",
                business_date=date(2026, 4, 27),
                published_at=datetime(2026, 4, 27, 9, 0, 0),
                collected_at=datetime(2026, 4, 27, 10, 0, 0),
            ),
        ]
    )
    repository.rebuild_daily_summaries(date(2026, 4, 24))
    repository.rebuild_daily_summaries(date(2026, 4, 27))
    repository.upsert_stock_metadata_many(
        [
            StockMetadata(
                stock_code="329180",
                stock_name="HD현대중공업",
                sector_code="21",
                sector_name="조선",
                updated_at=updated_at,
            ),
            StockMetadata(
                stock_code="042660",
                stock_name="한화오션",
                sector_code="27",
                sector_name="조선",
                updated_at=updated_at,
            ),
        ]
    )

    trend = repository.list_sector_trend("조선")

    assert [(item.business_date, item.report_count, item.stock_count) for item in trend] == [
        (date(2026, 4, 27), 1, 1),
        (date(2026, 4, 24), 2, 2),
    ]


def test_repository_upserts_theme_memberships_and_builds_theme_rollup(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    updated_at = datetime(2026, 5, 7, 9, 0, 0)

    repository.insert_reports(
        [
            _report(identity_key="identity-a", source_id="91001"),
            _report(
                identity_key="identity-b",
                source_id="91002",
                published_at=datetime(2026, 4, 24, 10, 0, 0),
            ),
        ]
    )
    repository.rebuild_daily_summaries(date(2026, 4, 24))
    repository.upsert_stock_theme_memberships(
        [
            StockThemeMembership(
                theme_code="505",
                theme_name="로봇",
                stock_code="005930",
                stock_name="삼성전자",
                updated_at=updated_at,
            )
        ]
    )

    rollups = repository.list_theme_rollups_for_business_date(date(2026, 4, 24))

    assert repository.count_stock_theme_memberships() == 1
    assert len(rollups) == 1
    assert rollups[0].theme_code == "505"
    assert rollups[0].theme_name == "로봇"
    assert rollups[0].stock_count == 1
    assert rollups[0].report_count == 2


def test_repository_theme_rollup_merges_same_theme_name_with_different_codes(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    updated_at = datetime(2026, 5, 7, 9, 0, 0)

    repository.insert_reports(
        [
            _report(identity_key="identity-a", source_id="91001", stock_name="로봇A", stock_code="111111"),
            _report(
                identity_key="identity-b",
                source_id="91002",
                stock_name="로봇B",
                stock_code="222222",
                published_at=datetime(2026, 4, 24, 10, 0, 0),
            ),
        ]
    )
    repository.rebuild_daily_summaries(date(2026, 4, 24))
    repository.upsert_stock_theme_memberships(
        [
            StockThemeMembership(
                theme_code="505",
                theme_name="로봇",
                stock_code="111111",
                stock_name="로봇A",
                updated_at=updated_at,
            ),
            StockThemeMembership(
                theme_code="999",
                theme_name="로봇",
                stock_code="222222",
                stock_name="로봇B",
                updated_at=updated_at,
            ),
        ]
    )

    rollups = repository.list_theme_rollups_for_business_date(date(2026, 4, 24))

    assert len(rollups) == 1
    assert rollups[0].theme_name == "로봇"
    assert rollups[0].stock_count == 2
    assert rollups[0].report_count == 2


def test_repository_lists_daily_summaries_for_theme(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    updated_at = datetime(2026, 5, 7, 9, 0, 0)

    repository.insert_reports(
        [
            _report(identity_key="identity-a", source_id="91001", stock_name="로봇A", stock_code="111111"),
            _report(
                identity_key="identity-b",
                source_id="91002",
                stock_name="로봇B",
                stock_code="222222",
                published_at=datetime(2026, 4, 24, 10, 0, 0),
            ),
            _report(identity_key="identity-c", source_id="91003", stock_name="반도체A", stock_code="333333"),
        ]
    )
    repository.rebuild_daily_summaries(date(2026, 4, 24))
    repository.upsert_stock_theme_memberships(
        [
            StockThemeMembership(
                theme_code="505",
                theme_name="로봇",
                stock_code="111111",
                stock_name="로봇A",
                updated_at=updated_at,
            ),
            StockThemeMembership(
                theme_code="999",
                theme_name="로봇",
                stock_code="222222",
                stock_name="로봇B",
                updated_at=updated_at,
            ),
            StockThemeMembership(
                theme_code="777",
                theme_name="반도체",
                stock_code="333333",
                stock_name="반도체A",
                updated_at=updated_at,
            ),
        ]
    )

    summaries = repository.list_daily_summaries_for_theme(date(2026, 4, 24), "로봇")

    assert [summary.stock_code for summary in summaries] == ["111111", "222222"]


def test_repository_lists_theme_trend_deduped_by_visible_name(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    updated_at = datetime(2026, 5, 7, 9, 0, 0)

    repository.insert_reports(
        [
            _report(identity_key="identity-a", source_id="91001", stock_name="로봇A", stock_code="111111"),
            _report(
                identity_key="identity-b",
                source_id="91002",
                stock_name="로봇B",
                stock_code="222222",
                published_at=datetime(2026, 4, 24, 10, 0, 0),
            ),
            _report(
                identity_key="identity-c",
                source_id="91003",
                stock_name="로봇A",
                stock_code="111111",
                business_date=date(2026, 4, 27),
                published_at=datetime(2026, 4, 27, 9, 0, 0),
                collected_at=datetime(2026, 4, 27, 10, 0, 0),
            ),
        ]
    )
    repository.rebuild_daily_summaries(date(2026, 4, 24))
    repository.rebuild_daily_summaries(date(2026, 4, 27))
    repository.upsert_stock_theme_memberships(
        [
            StockThemeMembership(
                theme_code="505",
                theme_name="로봇",
                stock_code="111111",
                stock_name="로봇A",
                updated_at=updated_at,
            ),
            StockThemeMembership(
                theme_code="999",
                theme_name="로봇",
                stock_code="222222",
                stock_name="로봇B",
                updated_at=updated_at,
            ),
        ]
    )

    trend = repository.list_theme_trend("로봇")

    assert [(item.business_date, item.report_count, item.stock_count) for item in trend] == [
        (date(2026, 4, 27), 1, 1),
        (date(2026, 4, 24), 2, 2),
    ]


def test_repository_lists_recent_krx_snapshot_dates_from_all_snapshot_tables(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    fetched_at = datetime(2026, 5, 8, 20, 0, 0)

    repository.upsert_stock_market_daily(
        [
            StockMarketDailySnapshot(
                business_date=date(2026, 5, 8),
                stock_code="005930",
                stock_name="삼성전자",
                market="KOSPI",
                close_price=100_000,
                turnover=500,
                fetched_at=fetched_at,
            ),
            StockMarketDailySnapshot(
                business_date=date(2026, 5, 6),
                stock_code="000660",
                stock_name="SK하이닉스",
                market="KOSPI",
                close_price=200_000,
                turnover=800,
                fetched_at=fetched_at,
            ),
        ]
    )
    repository.upsert_etf_daily_snapshots(
        [
            EtfDailySnapshot(
                business_date=date(2026, 5, 7),
                etf_code="069500",
                etf_name="KODEX 200",
                close_price=40_000,
                turnover=300,
                fetched_at=fetched_at,
            ),
        ]
    )
    repository.upsert_market_index_daily(
        [
            MarketIndexDailySnapshot(
                business_date=date(2026, 5, 5),
                index_series="KOSPI",
                index_class="대표",
                index_name="코스피",
                close_index=3000.1,
                turnover=1000,
                fetched_at=fetched_at,
            )
        ]
    )

    dates = repository.list_recent_krx_snapshot_dates(on_or_before=date(2026, 5, 8), limit=3)

    assert dates == [date(2026, 5, 8), date(2026, 5, 7), date(2026, 5, 6)]


def test_repository_returns_latest_krx_stock_metadata_by_stock_code(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    repository.upsert_krx_stock_metadata(
        [
            KrxStockMetadataSnapshot(
                business_date=date(2026, 5, 7),
                standard_code="OLD",
                stock_code="005930",
                stock_name="삼성전자",
                market="KOSPI",
                fetched_at=datetime(2026, 5, 7, 18, 0, 0),
            ),
            KrxStockMetadataSnapshot(
                business_date=date(2026, 5, 8),
                standard_code="KR7005930003",
                stock_code="005930",
                stock_name="삼성전자",
                market="KOSPI",
                fetched_at=datetime(2026, 5, 8, 18, 0, 0),
            ),
            KrxStockMetadataSnapshot(
                business_date=date(2026, 5, 9),
                standard_code="FUTURE",
                stock_code="005930",
                stock_name="미래 종목명",
                market="KOSPI",
                fetched_at=datetime(2026, 5, 9, 18, 0, 0),
            ),
        ]
    )

    metadata = repository.get_latest_krx_stock_metadata("005930")
    historical_metadata = repository.get_latest_krx_stock_metadata("005930", on_or_before=date(2026, 5, 8))

    assert metadata is not None
    assert metadata.standard_code == "FUTURE"
    assert metadata.stock_code == "005930"
    assert historical_metadata is not None
    assert historical_metadata.standard_code == "KR7005930003"


def _news_intelligence_run(run_id: str = "news-run-1") -> NewsIntelligenceRun:
    return NewsIntelligenceRun(
        run_id=run_id,
        target_date=date(2026, 6, 1),
        stock_name="삼성전자",
        stock_code="005930",
        aliases=("삼전",),
        source_mode="naver_5_lane_preview",
        page_limit=1,
        full_day_complete=False,
        live_fetch=True,
        parsed_count=99,
        deduped_count=64,
        matched_count=15,
        operator_summary_snapshot="삼성전자 운영자 전용 뉴스 판단입니다.",
        warnings=(),
        created_at=datetime(2026, 6, 1, 10, 0, 0),
    )


def _news_evidence(
    *,
    run_id: str = "news-run-1",
    evidence_key: str = "ev-1",
    url: str = "https://n.news.naver.com/article/015/0000001",
    evidence_case: str = "report_direct_positive_news",
) -> ReportLinkedNewsEvidenceRecord:
    return ReportLinkedNewsEvidenceRecord(
        run_id=run_id,
        evidence_key=evidence_key,
        target_date=date(2026, 6, 1),
        stock_code="005930",
        stock_name="삼성전자",
        related_report_count=2,
        related_report_source_ids=("91999", "92000"),
        daily_summary_presence=True,
        candidate_priority_presence=True,
        candidate_observation_priority="우선 확인",
        krx_reference_presence=True,
        krx_reference_date=date(2026, 5, 29),
        krx_turnover=1_200_000_000,
        investor_flow_presence=False,
        source_lane="mainnews",
        title="삼성전자, 대규모 공급 계약 체결",
        summary="AI 반도체 수주 증가와 장기공급계약 확대가 실적 기대를 높였다.",
        source="한국경제",
        published_at=datetime(2026, 6, 1, 9, 30, 0),
        url=url,
        matched_alias="삼성전자",
        match_reason="stock_name",
        match_scope="both",
        relevance="direct",
        relevance_reason="삼성전자가 제목과 요약에 함께 등장합니다.",
        sentiment="Positive",
        sentiment_score=100,
        event_types=("Contract", "Earnings"),
        stock_impact="Strong Positive",
        impact_explanation="리포트 근거와 직접 긍정 뉴스가 겹칩니다.",
        evidence_case=evidence_case,
        operator_recommendation="strengthen_report_candidate",
        recommendation_reason="리포트와 뉴스가 같은 방향이라 우선 확인 근거를 강화합니다.",
        operator_summary_snapshot="삼성전자 운영자 전용 뉴스 판단입니다.",
        created_at=datetime(2026, 6, 1, 10, 0, 0),
    )

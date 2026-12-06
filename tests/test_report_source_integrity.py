from __future__ import annotations

import json
import sqlite3
from dataclasses import asdict, replace
from datetime import date, datetime
from pathlib import Path

import pytest

from stock_monitor.db.repository import StockMonitorRepository
from stock_monitor.models import Report
from stock_monitor.report_source_integrity import (
    CONFIRMED_MARKET_FIXTURE,
    CONFIRMED_REPORT_FIXTURES,
    is_confirmed_fixture_market_snapshot,
    is_confirmed_fixture_report,
)
from stock_monitor.report_source_integrity_audit import run_audit
from stock_monitor.summary import build_daily_summary_groups


def _sqlite_values(model) -> dict:
    return {
        key: value.isoformat() if isinstance(value, date) else value
        for key, value in asdict(model).items()
    }


def _insert(connection: sqlite3.Connection, table: str, model) -> None:
    values = _sqlite_values(model)
    placeholders = ", ".join("?" for _ in values)
    connection.execute(f"INSERT INTO {table} ({', '.join(values)}) VALUES ({placeholders})", tuple(values.values()))


def test_exact_fixture_signatures_include_web_mirror_and_do_not_match_metadata_alone() -> None:
    fixtures = CONFIRMED_REPORT_FIXTURES
    assert len({report.identity_key for report in fixtures}) == 10
    assert sum(report.source_id is None for report in fixtures) == 7
    assert all(report.source_url is None for report in fixtures)
    assert all(is_confirmed_fixture_report(report) for report in fixtures)
    for report in fixtures:
        assert not is_confirmed_fixture_report(replace(report, title=f"{report.title} supplement"))
        assert not is_confirmed_fixture_report(replace(report, source_url="https://example.org/source"))
        assert not is_confirmed_fixture_report(replace(report, collected_at=datetime(2026, 5, 9)))
    assert is_confirmed_fixture_report(replace(fixtures[0], identity_key=None))
    assert is_confirmed_fixture_market_snapshot(CONFIRMED_MARKET_FIXTURE)
    assert not is_confirmed_fixture_market_snapshot(replace(CONFIRMED_MARKET_FIXTURE, source="toss_openapi"))
    assert not is_confirmed_fixture_market_snapshot(replace(CONFIRMED_MARKET_FIXTURE, volume=1_000_001))
    path = Path(__file__).resolve().parents[1] / "web/src/server/confirmed-report-fixtures.json"
    assert json.loads(path.read_text(encoding="utf-8")) == [_sqlite_values(report) for report in fixtures]


def _seed_contaminated_copy(repository: StockMonitorRepository) -> None:
    repository.initialize()
    may_7 = date(2026, 5, 7)
    may_8 = date(2026, 5, 8)
    timestamp = datetime(2026, 5, 8, 9)
    primary = Report(
        stock_name="삼성전자", stock_code="005930", title="Documented Report",
        broker_name="Broker", published_at=datetime.fromisoformat("2026-05-07T00:00:00+09:00"),
        collected_at=datetime.fromisoformat("2026-05-07T09:30:06.919666+09:00"),
        business_date=may_7, source_id="92527", source_url="https://stock.naver.com/research/company/92527",
        target_price_value=97_000,
    ).with_identity()
    unknown_source = replace(
        primary, business_date=may_8, stock_code="123456", stock_name="Other Issuer",
        title="Stored Paper", source_id=None, source_url=None, identity_key=None,
    ).with_identity()
    with repository.connect() as connection, connection:
        for row in (*CONFIRMED_REPORT_FIXTURES, primary, unknown_source):
            _insert(connection, "reports", row)
        for row in (CONFIRMED_MARKET_FIXTURE, replace(CONFIRMED_MARKET_FIXTURE, source="toss_openapi")):
            _insert(connection, "stock_market_daily", row)
        for business_date in (may_7, may_8):
            initial_reports = (
                [primary] if business_date == may_7
                else [unknown_source, *(row for row in CONFIRMED_REPORT_FIXTURES if row.business_date == may_8)]
            )
            groups = build_daily_summary_groups(initial_reports, generated_at=timestamp)
            repository._publish_daily_report_groups(connection, business_date, groups, timestamp)
            connection.execute(
                "DELETE FROM report_membership_days WHERE business_date = ?", (business_date.isoformat(),)
            )
        connection.execute(
            """
            INSERT INTO delivery_log (business_date, channel, status, delivered_at, message_id, detail)
            VALUES ('2026-05-08', 'telegram', 'sent', '2026-05-08T08:20:00', '41', 'Historic')
            """
        )
        connection.execute(
            """
            INSERT INTO daily_summary_delivery_runs (
                run_id, business_date, channel, status, summary_signature, total_fragments, started_at
            ) VALUES ('legacy-run', '2026-05-08', 'telegram', 'sent', 'legacy-signature', 1, '2026-05-08T08:20:00')
            """
        )
        connection.execute(
            """
            INSERT INTO daily_summary_delivery_fragments (
                run_id, fragment_index, status, message_text, message_hash, message_id, sent_at
            ) VALUES ('legacy-run', 0, 'sent', 'Historic report fixture', 'legacy-hash', '41', '2026-05-08T08:20:00')
            """
        )


def test_readonly_audit_and_selective_copy_rehearsal(tmp_path: Path) -> None:
    source, output = tmp_path / "before.sqlite", tmp_path / "rehearsal.sqlite"
    _seed_contaminated_copy(StockMonitorRepository(source))
    original_bytes = source.read_bytes()

    before = run_audit(source)
    assert before["mode"] == "audit_only"
    assert before["raw_report_count"] == 12
    assert before["summary_report_count"] == 10
    assert before["confirmed_report_fixture_count"] == 10
    assert before["confirmed_market_fixture_count"] == 1
    assert all(scope["published_report_count"] is None for scope in before["report_scopes"])

    output_report = run_audit(source, output)
    assert output.exists()
    assert output_report["mode"] == "simulation_copy"
    assert output_report["regenerated_dates"] == ["2026-05-07", "2026-05-08"]
    assert output_report["quarantined_market_rows_in_copy"] == 1
    assert output_report["after"]["raw_report_count"] == 12
    assert output_report["after"]["summary_report_count"] == 2
    assert output_report["after"]["confirmed_report_fixture_count"] == 10
    assert output_report["after"]["confirmed_market_fixture_count"] == 0
    assert all(scope["published_fixture_count"] == 0 for scope in output_report["after"]["report_scopes"])
    assert [scope["published_report_count"] for scope in output_report["after"]["report_scopes"]] == [1, 0, 0, 0]
    assert "daily_summary_delivery_fragments" in output_report["protected_table_contents_unchanged"]
    result = StockMonitorRepository(output)
    with result.connect() as connection:
        genuine = connection.execute(
            "SELECT published_at, collected_at FROM reports WHERE source_id = '92527'"
        ).fetchone()
        assert tuple(genuine) == ("2026-05-07T00:00:00+09:00", "2026-05-07T09:30:06.919666+09:00")
        admitted = connection.execute(
            """
            SELECT r.source_id FROM report_membership_members m
            JOIN reports r ON r.identity_key = m.identity_key
            WHERE m.business_date = '2026-05-07' AND m.stock_code = '005930'
            """
        ).fetchall()
        assert [row["source_id"] for row in admitted] == ["92527"]
        assert connection.execute("SELECT message_text FROM daily_summary_delivery_fragments").fetchone()[0] == (
            "Historic report fixture"
        )
        assert connection.execute("SELECT source FROM stock_market_daily").fetchone()[0] == "toss_openapi"
        assert connection.execute("SELECT source FROM source_integrity_rehearsal_price_quarantine").fetchone()[0] == "krx"
        assert connection.execute("SELECT COUNT(*) FROM daily_stock_summaries WHERE stock_code = '123456'").fetchone()[0] == 1
    assert source.read_bytes() == original_bytes
    assert run_audit(source) == before
    with pytest.raises(FileExistsError):
        run_audit(source, source)
    with pytest.raises(FileExistsError):
        run_audit(source, output)


def test_unconfirmed_signature_and_unrelated_incomplete_history_are_not_remediated(tmp_path: Path) -> None:
    source, output = tmp_path / "before.sqlite", tmp_path / "rehearsal.sqlite"
    repository = StockMonitorRepository(source)
    _seed_contaminated_copy(repository)
    near_miss = CONFIRMED_REPORT_FIXTURES[0]
    with repository.connect() as connection, connection:
        connection.execute("UPDATE reports SET source_url = ? WHERE identity_key = ?", ("https://example.org/record", near_miss.identity_key))
        connection.execute("UPDATE stock_market_daily SET volume = volume + 1 WHERE source = 'krx'")
    before = run_audit(source)
    assert before["confirmed_report_fixture_count"] == 9
    assert before["unconfirmed_report_key_matches"] == [near_miss.identity_key]
    assert before["confirmed_market_fixture_count"] == 0
    assert before["unconfirmed_market_key_match"] is True
    report = run_audit(source, output)
    assert report["quarantined_market_rows_in_copy"] == 0
    assert report["after"]["unconfirmed_report_key_matches"] == [near_miss.identity_key]
    assert report["after"]["unconfirmed_market_key_match"] is True
    with StockMonitorRepository(output).connect() as connection:
        assert connection.execute("SELECT COUNT(*) FROM report_membership_members WHERE identity_key = ?", (near_miss.identity_key,)).fetchone()[0] == 1

    with repository.connect() as connection, connection:
        connection.execute("UPDATE daily_stock_summaries SET mention_count = 2 WHERE stock_code = '123456'")
    refused = tmp_path / "refused.sqlite"
    with pytest.raises(ValueError, match="unrelated summary group"):
        run_audit(source, refused)
    assert not refused.exists()




def test_copy_refuses_same_count_but_new_unrelated_identity_on_published_date(tmp_path: Path) -> None:
    source = tmp_path / "published.sqlite"
    repository = StockMonitorRepository(source)
    _seed_contaminated_copy(repository)
    with repository.connect() as connection, connection:
        connection.execute(
            "INSERT INTO report_membership_days VALUES ('2026-05-08', '2026-05-08T18:00:00')"
        )
        connection.execute(
            """
            INSERT INTO report_membership_members (business_date, identity_key, stock_code, stock_name, match_method)
            SELECT business_date, identity_key, stock_code, stock_name, 'direct_code'
            FROM reports WHERE business_date = '2026-05-08'
            """
        )
    accepted = tmp_path / "rehearsal.sqlite"
    assert run_audit(source, accepted)["after"]["summary_report_count"] == 2

    with repository.connect() as connection, connection:
        connection.execute(
            """
            UPDATE report_membership_members SET identity_key = 'prior-stored-identity'
            WHERE business_date = '2026-05-08' AND stock_code = '123456'
            """
        )
    refused = tmp_path / "refused.sqlite"
    with pytest.raises(ValueError, match="unrelated published report identities"):
        run_audit(source, refused)
    assert not refused.exists()

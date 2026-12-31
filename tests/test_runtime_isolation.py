from __future__ import annotations

import os
import sqlite3
import subprocess
import sys
from contextlib import closing
from dataclasses import asdict, replace
from datetime import date
from pathlib import Path

import pytest

from stock_monitor.cli import _run_dev_fixture_db
from stock_monitor.config import RuntimeConfig
from stock_monitor.db.repository import StockMonitorRepository
from stock_monitor.report_source_integrity import CONFIRMED_MARKET_FIXTURE, CONFIRMED_REPORT_FIXTURES


def test_pytest_entrypoint_keeps_inherited_db_unchanged(tmp_path: Path) -> None:
    project = Path(__file__).resolve().parents[1]
    canary = tmp_path / "simulated-operator.db"
    with closing(sqlite3.connect(canary)) as connection, connection:
        connection.execute("CREATE TABLE sentinel (value TEXT)")
        connection.execute("INSERT INTO sentinel VALUES ('original')")
    original = canary.read_bytes()
    workspace = tmp_path / "nested-pytest"
    env = {
        **os.environ,
        "STOCK_MONITOR_DB_PATH": str(canary),
        "STOCK_MONITOR_TELEGRAM_BOT_TOKEN": "canary-not-a-token",
        "STOCK_MONITOR_TOSS_OPENAPI_LIVE_ENABLED": "1",
    }
    result = subprocess.run(
        [
            sys.executable, "-m", "pytest", "-q", "--basetemp", str(workspace),
            "tests/test_cli_commands.py::test_krx_flow_candidates_preview_uses_filtered_leadership_signals",
        ],
        cwd=project,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert canary.read_bytes() == original
    [test_db] = workspace.glob("test_*/data/stock_monitor.db")
    with closing(sqlite3.connect(test_db)) as connection:
        assert connection.execute("SELECT COUNT(*) FROM reports").fetchone() == (3,)
        assert connection.execute("SELECT COUNT(*) FROM stock_market_daily").fetchone() == (1,)


def test_test_workspace_blocks_dotenv_and_explicit_escape(tmp_path: Path, monkeypatch) -> None:
    workspace = tmp_path / "isolated"
    workspace.mkdir()
    canary = tmp_path / "outside.db"
    with closing(sqlite3.connect(canary)) as connection, connection:
        connection.execute("CREATE TABLE sentinel (value TEXT)")
    original = canary.read_bytes()
    monkeypatch.setenv("STOCK_MONITOR_TEST_WORKSPACE", str(workspace))
    dotenv = workspace / ".env"
    dotenv.write_text(f"STOCK_MONITOR_DB_PATH={canary}\n", encoding="utf8")

    with pytest.raises(RuntimeError, match="outside the isolated test workspace"):
        RuntimeConfig.from_env(root_dir=workspace)
    with pytest.raises(RuntimeError, match="outside the isolated test workspace"):
        RuntimeConfig.from_env(root_dir=workspace, db_path=canary)
    with pytest.raises(RuntimeError, match="outside the isolated test workspace"):
        StockMonitorRepository(canary)
    with pytest.raises(RuntimeError, match="outside the isolated test workspace"):
        _run_dev_fixture_db(scenario="visible-product-flow", output_path=canary, overwrite=True, as_json=True)

    local = workspace / "local.db"
    config = RuntimeConfig.from_env(root_dir=workspace, db_path=local)
    repo = StockMonitorRepository(config.db_path)
    assert repo.migrate_schema(dry_run=True).current_version == 0
    assert not local.exists()
    repo.initialize()
    assert local.exists()
    assert canary.read_bytes() == original


def test_positive_signatures_block_writes_and_preserve_published_generation(tmp_path: Path) -> None:
    repo = StockMonitorRepository(tmp_path / "evidence.db")
    repo.initialize()
    fixture = CONFIRMED_REPORT_FIXTURES[0]
    # An otherwise similar URL-less report is not classified by missing metadata.
    near_report = replace(fixture, title="independent report", identity_key=None)
    repo.insert_reports([near_report])
    published = repo.rebuild_daily_summaries(fixture.business_date)

    # Row-level quarantine preserves the valid lane but forbids partial-source alert batches.
    result = repo.insert_reports([replace(near_report, title="another candidate"), fixture], queue_intraday_alerts=True)
    assert result.attempted == 2 and result.inserted == 1
    assert result.rejected_count == 1
    assert dict(result.rejection_counts) == {"confirmed_test_fixture": 1}
    assert result.intraday_batch_ids == ()
    assert len(repo.list_reports_for_business_date(fixture.business_date)) == 2
    with repo.connect() as db, db:
        assert db.execute("SELECT COUNT(*) FROM intraday_alert_batches").fetchone()[0] == 0
        # Simulate pre-existing contaminated data without weakening the writer.
        row = asdict(fixture)
        db.execute(
            f"INSERT INTO reports ({', '.join(row)}) VALUES ({', '.join('?' for _ in row)})",
            tuple(value.isoformat() if isinstance(value, date) else value for value in row.values()),
        )

    # Existing contaminated rows must still prevent replacing the previously published generation.
    assert repo.rebuild_daily_summaries(fixture.business_date) == published
    assert repo.list_daily_summaries(fixture.business_date) == published
    with repo.connect() as db:
        assert db.execute("SELECT COUNT(*) FROM report_membership_members").fetchone()[0] == 1


def test_exact_krx_fixture_is_blocked_without_changing_near_match(tmp_path: Path) -> None:
    repo = StockMonitorRepository(tmp_path / "market.db")
    repo.initialize()
    fixture = CONFIRMED_MARKET_FIXTURE
    repo.upsert_stock_market_daily([replace(fixture, close_price=80_001)])

    with pytest.raises(RuntimeError, match="Stock market snapshot insert refused"):
        repo.upsert_stock_market_daily([fixture])
    with repo.connect() as db:
        assert db.execute("SELECT close_price FROM stock_market_daily").fetchone()[0] == 80_001

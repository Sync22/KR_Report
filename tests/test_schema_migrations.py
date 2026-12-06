import sqlite3

import pytest

from stock_monitor.db.repository import StockMonitorRepository


def test_schema_migration_dry_run_rejects_a_newer_database(tmp_path) -> None:
    db_path = tmp_path / "future.db"
    connection = sqlite3.connect(db_path)
    connection.execute("PRAGMA user_version = 999")
    connection.close()

    repository = StockMonitorRepository(db_path)
    with pytest.raises(RuntimeError, match="newer than supported version"):
        repository.migrate_schema(dry_run=True)

    with repository.connect() as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 999


def test_schema_14_with_a_different_migration_is_not_accepted(tmp_path) -> None:
    repository = StockMonitorRepository(tmp_path / "other-schema-14.db")
    repository.initialize()
    with repository.connect() as connection, connection:
        connection.execute("UPDATE schema_migrations SET name = 'other_migration' WHERE version = 14")
    with pytest.raises(RuntimeError, match="does not match the report_membership migration"):
        repository.migrate_schema(dry_run=True)
    with pytest.raises(RuntimeError, match="does not match the report_membership migration"):
        repository.migrate_schema()
    with repository.connect() as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 14
        assert connection.execute("SELECT name FROM schema_migrations WHERE version = 14").fetchone()[0] == "other_migration"

"""Read-only exact-fixture audit with an optional disposable SQLite rehearsal copy."""

from __future__ import annotations

import argparse
import hashlib
import json
import sqlite3
import tempfile
from contextlib import closing
from dataclasses import replace
from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from stock_monitor.db.repository import StockMonitorRepository
from stock_monitor.db.schema import apply_schema_migrations
from stock_monitor.models import DailyStockSummary, Report, collapse_whitespace
from stock_monitor.report_source_integrity import (
    CONFIRMED_MARKET_FIXTURE,
    CONFIRMED_REPORT_FIXTURES,
    is_confirmed_fixture_row,
    is_confirmed_market_fixture_row,
)
from stock_monitor.summary import build_daily_summary_groups


_FIXTURE_KEYS = tuple(report.identity_key for report in CONFIRMED_REPORT_FIXTURES)
_SCOPE = sorted({(report.business_date.isoformat(), report.stock_code) for report in CONFIRMED_REPORT_FIXTURES})
_MARKET_KEY = (
    CONFIRMED_MARKET_FIXTURE.business_date.isoformat(),
    CONFIRMED_MARKET_FIXTURE.stock_code,
    CONFIRMED_MARKET_FIXTURE.source,
)
_PROTECTED_TABLES = (
    "reports",
    "delivery_log",
    "daily_summary_delivery_runs",
    "daily_summary_delivery_fragments",
    "intraday_alert_batches",
    "intraday_alert_batch_reports",
    "report_linked_news_evidence",
    "worker_state",
    "operation_events",
)


def _tables(connection: sqlite3.Connection) -> set[str]:
    return {row[0] for row in connection.execute("SELECT name FROM sqlite_schema WHERE type = 'table'")}


def _market_fixture(connection: sqlite3.Connection) -> tuple[bool, bool]:
    row = connection.execute(
        "SELECT * FROM stock_market_daily WHERE business_date = ? AND stock_code = ? AND source = ?",
        _MARKET_KEY,
    ).fetchone()
    return row is not None and is_confirmed_market_fixture_row(dict(row)), row is not None


def _fixture_rows(connection: sqlite3.Connection) -> tuple[list[dict], list[str]]:
    placeholders = ", ".join("?" for _ in _FIXTURE_KEYS)
    matched = []
    near_misses = []
    for row in connection.execute(
        f"SELECT * FROM reports WHERE identity_key IN ({placeholders}) ORDER BY business_date, stock_code, id",
        _FIXTURE_KEYS,
    ):
        if is_confirmed_fixture_row(dict(row)):
            matched.append({
                "business_date": row["business_date"],
                "stock_code": row["stock_code"],
                "identity_key": row["identity_key"],
            })
        else:
            near_misses.append(row["identity_key"])
    return matched, near_misses


def _scope_metrics(connection: sqlite3.Connection, has_membership: bool, fixture_rows: list[dict]) -> list[dict]:
    matches: dict[tuple[str, str], int] = {}
    for row in fixture_rows:
        key = row["business_date"], row["stock_code"]
        matches[key] = matches.get(key, 0) + 1

    metrics = []
    for key in _SCOPE:
        raw = connection.execute(
            "SELECT COUNT(*) FROM reports WHERE business_date = ? AND stock_code = ?", key
        ).fetchone()[0]
        summary = connection.execute(
            """
            SELECT SUM(mention_count) AS reports, MIN(target_price_min) AS min_target, MAX(target_price_max) AS max_target
            FROM daily_stock_summaries WHERE business_date = ? AND stock_code = ?
            """,
            key,
        ).fetchone()
        stored_count = None
        included_fixtures = None
        if has_membership and connection.execute(
            "SELECT 1 FROM report_membership_days WHERE business_date = ?", key[:1]
        ).fetchone():
            identities = {
                row[0]
                for row in connection.execute(
                    "SELECT identity_key FROM report_membership_members WHERE business_date = ? AND stock_code = ?",
                    key,
                )
            }
            stored_count = len(identities)
            included_fixtures = sum(row["identity_key"] in identities for row in fixture_rows)

        metrics.append({
            "business_date": key[0],
            "stock_code": key[1],
            "raw_exact_code_rows": raw,
            "verified_fixture_rows": matches.get(key, 0),
            "summary_report_count": summary["reports"],
            "summary_target_min": summary["min_target"],
            "summary_target_max": summary["max_target"],
            "published_report_count": stored_count,
            "published_fixture_count": included_fixtures,
        })
    return metrics


def _audit(connection: sqlite3.Connection) -> dict:
    fixture_rows, near_misses = _fixture_rows(connection)
    market_fixture, market_key_present = _market_fixture(connection)
    has_membership = {"report_membership_days", "report_membership_members"} <= _tables(connection)
    return {
        "schema_version": connection.execute("PRAGMA user_version").fetchone()[0],
        "raw_report_count": connection.execute("SELECT COUNT(*) FROM reports").fetchone()[0],
        "summary_report_count": connection.execute(
            "SELECT COALESCE(SUM(mention_count), 0) FROM daily_stock_summaries"
        ).fetchone()[0],
        "confirmed_report_fixture_count": len(fixture_rows),
        "confirmed_report_fixtures": fixture_rows,
        "unconfirmed_report_key_matches": near_misses,
        "report_scopes": _scope_metrics(connection, has_membership, fixture_rows),
        "confirmed_market_fixture_count": int(market_fixture),
        "unconfirmed_market_key_match": market_key_present and not market_fixture,
    }


def _table_digest(connection: sqlite3.Connection, table: str, *, include_quarantine: bool = False) -> str:
    digest = hashlib.sha256()
    query = f"SELECT * FROM {table} ORDER BY rowid"
    if include_quarantine:
        query = "SELECT * FROM reports UNION ALL SELECT * FROM source_integrity_report_quarantine ORDER BY id"
    for row in connection.execute(query):
        digest.update(json.dumps(tuple(row), ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
        digest.update(b"\n")
    return digest.hexdigest()


def _summary_groups(summaries: list[DailyStockSummary]) -> dict[tuple[str, str], DailyStockSummary]:
    return {StockMonitorRepository._report_summary_group_key(summary): summary for summary in summaries}


def _check_rehearsal_scope(
    previous: list[DailyStockSummary],
    raw: list[DailyStockSummary],
    next_summaries: list[DailyStockSummary],
    affected_codes: set[str],
    date_key: str,
) -> None:
    before, raw_groups, after = map(_summary_groups, (previous, raw, next_summaries))
    for key in before.keys() | after.keys():
        old, new = before.get(key), after.get(key)
        if key[0] == "code" and key[1] in affected_codes:
            available = raw_groups[key].mention_count if key in raw_groups else 0
            if old is not None and old.mention_count > available:
                raise ValueError(f"Legacy summary exceeds stored raw coverage in {date_key}, {key[1]}.")
        elif old != (replace(new, generated_at=old.generated_at) if old and new else new):
            raise ValueError(f"Rehearsal would change an unrelated summary group in {date_key}.")


def _check_unrelated_membership(
    connection: sqlite3.Connection,
    business_date: str,
    groups: list[tuple[DailyStockSummary, list[Report]]],
    affected_codes: set[str],
) -> None:
    if connection.execute(
        "SELECT 1 FROM report_membership_days WHERE business_date = ?", (business_date,)
    ).fetchone() is None:
        return
    previous = {
        (
            ("code", row["stock_code"]) if row["stock_code"] else ("name", collapse_whitespace(row["stock_name"])),
            row["identity_key"],
        )
        for row in connection.execute(
            "SELECT identity_key, stock_code, stock_name FROM report_membership_members WHERE business_date = ?",
            (business_date,),
        )
        if row["stock_code"] not in affected_codes
    }
    proposed = {
        (StockMonitorRepository._report_summary_group_key(summary), report.identity_key)
        for summary, reports in groups
        if summary.stock_code not in affected_codes
        for report in reports
    }
    if previous != proposed:
        raise ValueError(f"Rehearsal would change unrelated published report identities in {business_date}.")


def _rehearse(
    connection: sqlite3.Connection, repository: StockMonitorRepository, before: dict, *, research: bool = False
) -> dict:
    if before["schema_version"] != 14 or not {
        "report_membership_days", "report_membership_members"
    } <= _tables(connection):
        raise ValueError("Rehearsal requires a schema 14 source copy. Read-only audit is available without it.")

    connection.execute("BEGIN IMMEDIATE")
    excluded = {row["identity_key"] for row in before["confirmed_report_fixtures"]}
    dates = sorted({row["business_date"] for row in before["confirmed_report_fixtures"]})
    protected = {table: _table_digest(connection, table) for table in _PROTECTED_TABLES}
    generated_at = datetime.now(ZoneInfo("Asia/Seoul"))
    for date_key in dates:
        business_date = date.fromisoformat(date_key)
        reports = repository._list_reports_for_business_date(connection, business_date)
        remaining = [report for report in reports if report.identity_key not in excluded]
        groups = build_daily_summary_groups(remaining, generated_at=generated_at)
        affected_codes = {
            row["stock_code"] for row in before["confirmed_report_fixtures"] if row["business_date"] == date_key
        }
        _check_rehearsal_scope(
            repository._list_daily_summaries(connection, business_date),
            [summary for summary, _ in build_daily_summary_groups(reports, generated_at=generated_at)],
            [summary for summary, _ in groups],
            affected_codes,
            date_key,
        )
        _check_unrelated_membership(connection, date_key, groups, affected_codes)
        repository._publish_daily_report_groups(connection, business_date, groups, generated_at)

    if before["confirmed_market_fixture_count"]:
        connection.execute(
            """
            CREATE TABLE source_integrity_rehearsal_price_quarantine AS
            SELECT * FROM stock_market_daily WHERE business_date = ? AND stock_code = ? AND source = ?
            """,
            _MARKET_KEY,
        )
        removal = connection.execute(
            "DELETE FROM stock_market_daily WHERE business_date = ? AND stock_code = ? AND source = ?",
            _MARKET_KEY,
        )
        if removal.rowcount != 1:
            raise RuntimeError("The reviewed market row could not be isolated in the copy.")

    # Historical baseline and candidate queries also read reports without membership joins.
    quarantined = 0
    if research and excluded:
        keys = tuple(sorted(excluded))
        placeholders = ", ".join("?" for _ in keys)
        connection.execute(
            "CREATE TABLE source_integrity_report_quarantine AS "
            f"SELECT * FROM reports WHERE identity_key IN ({placeholders})", keys,
        )
        quarantined = connection.execute(
            f"DELETE FROM reports WHERE identity_key IN ({placeholders})", keys,
        ).rowcount
        original_reports = protected.pop("reports")
        if quarantined != len(keys) or _table_digest(connection, "reports", include_quarantine=True) != original_reports:
            raise RuntimeError("Research quarantine failed exact report reconciliation.")

    for table, digest in protected.items():
        if _table_digest(connection, table) != digest:
            raise RuntimeError(f"The rehearsal changed protected rows in {table}.")
    after = _audit(connection)
    if research and (after["confirmed_report_fixture_count"] or after["confirmed_market_fixture_count"]):
        raise RuntimeError("Confirmed fixtures remain in the research copy.")
    if any(scope["published_fixture_count"] for scope in after["report_scopes"]):
        raise RuntimeError("A confirmed fixture remained in the rehearsal publication.")
    if connection.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
        raise RuntimeError("SQLite integrity check failed on the rehearsal copy.")
    if connection.execute("PRAGMA foreign_key_check").fetchone() is not None:
        raise RuntimeError("SQLite foreign key check failed on the rehearsal copy.")
    connection.commit()
    return {
        "regenerated_dates": dates,
        "quarantined_report_rows_in_copy": quarantined,
        "quarantined_market_rows_in_copy": before["confirmed_market_fixture_count"],
        "protected_table_contents_unchanged": list(protected),
        "after": after,
    }


def _simulate(source: sqlite3.Connection, output: Path) -> dict:
    if not output.is_absolute():
        raise ValueError("--simulation-copy requires an absolute path.")
    output = output.resolve()
    # Exclusive creation prevents copying over an existing preview or source.
    with output.open("xb"):
        pass
    try:
        with closing(sqlite3.connect(output)) as connection, connection:
            connection.row_factory = sqlite3.Row
            connection.execute("PRAGMA foreign_keys = ON")
            source.backup(connection)
            before = _audit(connection)
            result = _rehearse(connection, StockMonitorRepository(output), before)
        return {"simulation_copy": str(output), "before": before, **result}
    except BaseException:
        output.unlink()
        raise


def _research_copy(source: sqlite3.Connection, output: Path) -> dict:
    if not output.is_absolute():
        raise ValueError("--research-copy requires an absolute path.")
    if output.exists():
        raise FileExistsError(output)
    # Publish only the closed, verified database. Never replace an existing output.
    with tempfile.TemporaryDirectory(dir=output.parent) as staging:
        path = Path(staging) / "research.sqlite"
        with closing(sqlite3.connect(path)) as connection, connection:
            source.backup(connection)
            connection.row_factory = sqlite3.Row
            connection.execute("PRAGMA foreign_keys = ON")
            connection.execute("PRAGMA journal_mode = DELETE")
            before = _audit(connection)
            inputs = before
            if before["schema_version"] == 13:
                apply_schema_migrations(connection)
                connection.commit()
                inputs = _audit(connection)
            result = _rehearse(connection, StockMonitorRepository(path), inputs, research=True)
        for suffix in ("-wal", "-shm", "-journal"):
            sidecar = output.with_name(output.name + suffix)
            if sidecar.exists() or sidecar.is_symlink():
                raise FileExistsError(sidecar)
        output.hardlink_to(path)
    return {"mode": "research_copy", "research_copy": str(output), "before": before, **result}


def run_audit(source: Path, simulation_copy: Path | None = None, *, research_copy: Path | None = None) -> dict:
    if simulation_copy is not None and research_copy is not None:
        raise ValueError("Choose only one copy mode.")
    if not source.is_absolute():
        raise ValueError("--db requires an absolute path.")
    source = source.resolve(strict=True)
    with closing(sqlite3.connect(f"{source.as_uri()}?mode=ro", uri=True, timeout=5)) as connection, connection:
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA query_only = ON")
        if research_copy is not None:
            return _research_copy(connection, research_copy)
        if simulation_copy is not None:
            return {"mode": "simulation_copy", **_simulate(connection, simulation_copy)}
        connection.execute("BEGIN")
        return {"mode": "audit_only", **_audit(connection)}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, required=True, help="Absolute SQLite input path, opened read-only.")
    copies = parser.add_mutually_exclusive_group()
    copies.add_argument("--simulation-copy", type=Path, help="New absolute file path for the disposable copy.")
    copies.add_argument("--research-copy", type=Path, help="New absolute path for isolated, fixture-free research inputs.")
    args = parser.parse_args()
    try:
        result = run_audit(args.db, args.simulation_copy, research_copy=args.research_copy)
        print(json.dumps(result, ensure_ascii=True, indent=2))
    except (OSError, sqlite3.Error, ValueError, RuntimeError) as error:
        parser.exit(2, f"{error}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

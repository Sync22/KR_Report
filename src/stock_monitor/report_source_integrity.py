from __future__ import annotations

import re
from dataclasses import asdict, dataclass
from datetime import date, datetime
from typing import Mapping
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

from stock_monitor.business_day import derive_business_date
from stock_monitor.models import Report, StockMarketDailySnapshot


_FIXTURE_DAYS = {date(2026, 5, 7), date(2026, 5, 8)}
_MAY_7, _MAY_8 = sorted(_FIXTURE_DAYS)


@dataclass(frozen=True)
class ReportSourceValidation:
    accepted: bool
    reasons: tuple[str, ...] = ()
    warnings: tuple[str, ...] = ()


def validate_report_source(
    report: Report,
    *,
    timezone: str = "Asia/Seoul",
    holiday_overrides: set[date] | frozenset[date] | None = None,
) -> ReportSourceValidation:
    reasons: list[str] = []
    warnings: list[str] = []
    if not report.stock_name.strip() or not report.title.strip() or not report.broker_name.strip():
        reasons.append("missing_required_field")
    if report.stock_code is not None and re.fullmatch(r"[0-9A-Z]{6}", report.stock_code.strip().upper()) is None:
        reasons.append("invalid_stock_code")
    if report.business_date != derive_business_date(report.published_at, holiday_overrides):
        reasons.append("business_date_mismatch")
    source_zone = ZoneInfo(timezone)
    published_at = report.published_at.replace(tzinfo=source_zone) if report.published_at.tzinfo is None else report.published_at.astimezone(source_zone)
    collected_at = report.collected_at.replace(tzinfo=source_zone) if report.collected_at.tzinfo is None else report.collected_at.astimezone(source_zone)
    if published_at > collected_at:
        reasons.append("published_after_collection")
    if report.source_url:
        try:
            parsed_url = urlsplit(report.source_url)
            if parsed_url.scheme != "https" or parsed_url.hostname not in {"stock.naver.com", "m.stock.naver.com"} or parsed_url.username or parsed_url.password:
                reasons.append("unapproved_source_url")
        except ValueError:
            reasons.append("unapproved_source_url")
    elif not report.source_id:
        warnings.append("source_identity_missing")
    return ReportSourceValidation(accepted=not reasons, reasons=tuple(reasons), warnings=tuple(warnings))


def _fixture_report(
    stock_code: str,
    stock_name: str,
    title: str,
    broker_name: str,
    *,
    business_date: date = _MAY_8,
    hour: int = 9,
    collected_hour: int = 9,
    target: int | None = None,
    source_id: str | None = None,
) -> Report:
    return Report(
        stock_name=stock_name,
        stock_code=stock_code,
        title=title,
        broker_name=broker_name,
        published_at=datetime(2026, 5, business_date.day, hour),
        collected_at=datetime(2026, 5, 8, collected_hour),
        business_date=business_date,
        target_price_raw=f"{target:,}" if target is not None else None,
        target_price_value=target,
        opinion_raw="매수" if target is not None else None,
        opinion_normalized="buy" if target is not None else "N/A",
        source_id=source_id,
        identity_key=source_id,
    ).with_identity()


# The source of each row is an explicit fixture in tests/test_cli_commands.py.
# Repeated fixture definitions are listed once by canonical stored identity.
CONFIRMED_REPORT_FIXTURES = (
    # test_krx_flow_candidates_preview_uses_filtered_leadership_signals
    # / test_krx_flow_sample_scaffold_can_use_local_candidates
    _fixture_report("005930", "삼성전자", "반도체 회복", "A증권", collected_hour=18, target=100_000),
    _fixture_report("005930", "삼성전자", "메모리 가격", "B증권", hour=10, collected_hour=18, target=110_000),
    _fixture_report("000001", "한건종목", "단건", "C증권", hour=11, collected_hour=18, target=10_000),
    # test_krx_flow_backfill_can_select_report_mention_threshold
    _fixture_report("005930", "삼성전자", "첫 리포트", "A증권", source_id="threshold-1"),
    _fixture_report("005930", "삼성전자", "두 번째 리포트", "B증권", source_id="threshold-2"),
    _fixture_report("000660", "한건종목", "한 건 리포트", "C증권", source_id="threshold-3"),
    # test_category_snapshot_status_reports_dated_snapshot_and_fallback
    _fixture_report("005930", "삼성전자", "반도체", "A증권", target=100_000),
    _fixture_report("005930", "삼성전자", "반도체 이전", "A증권", business_date=_MAY_7, target=100_000),
    # test_category_snapshot_status_can_filter_fallback_dates
    # / test_category_snapshot_plan_lists_fallback_dates_without_writing
    _fixture_report("005930", "삼성전자", "반도체 2026-05-08", "A증권", target=100_000),
    _fixture_report("005930", "삼성전자", "반도체 2026-05-07", "A증권", business_date=_MAY_7, target=100_000),
)
_FIXTURES_BY_IDENTITY = {report.identity_key: report for report in CONFIRMED_REPORT_FIXTURES}

# The same test creates a Toss row as well. The recorded production match
# covers this exact KRX row only.
CONFIRMED_MARKET_FIXTURE = StockMarketDailySnapshot(
    business_date=_MAY_8,
    stock_code="005930",
    stock_name="삼성전자",
    market="KOSPI",
    close_price=80_000,
    change_percent=3.5,
    volume=1_000_000,
    turnover=900_000_000_000,
    fetched_at=datetime(2026, 5, 8, 18),
    source="krx",
)


def is_confirmed_fixture_report(report: Report) -> bool:
    """Recognize only full, known test records, never source metadata alone."""
    if report.business_date not in _FIXTURE_DAYS or report.source_url is not None:
        return False
    candidate = report.with_identity()
    return _FIXTURES_BY_IDENTITY.get(candidate.identity_key) == candidate


def is_confirmed_fixture_market_snapshot(snapshot: StockMarketDailySnapshot) -> bool:
    return snapshot == CONFIRMED_MARKET_FIXTURE


def _stored_values(record: Report | StockMarketDailySnapshot) -> dict[str, object]:
    return {
        field: value.isoformat() if isinstance(value, date) else value
        for field, value in asdict(record).items()
    }


def is_confirmed_fixture_row(row: Mapping[str, object]) -> bool:
    """Match exact SQLite values, including the original timestamp strings."""
    expected = _FIXTURES_BY_IDENTITY.get(row.get("identity_key"))
    if expected is None:
        return False
    return all(field in row and row[field] == value for field, value in _stored_values(expected).items())


def is_confirmed_market_fixture_row(row: Mapping[str, object]) -> bool:
    return all(
        field in row and row[field] == value
        for field, value in _stored_values(CONFIRMED_MARKET_FIXTURE).items()
    )

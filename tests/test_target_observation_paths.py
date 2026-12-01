from __future__ import annotations

from datetime import date, datetime, timedelta

from stock_monitor.analysis.backtest_observation import (
    _build_backtest_target_outcomes,
    build_backtest_observation_rows,
)
from stock_monitor.analysis.target_observation import target_window_end
from stock_monitor.business_day import is_business_day
from stock_monitor import cli
from stock_monitor.cli import _build_web_view_target_journey
from stock_monitor.config import DEFAULT_MARKET_HOLIDAYS
from stock_monitor.db.repository import StockMonitorRepository
from stock_monitor.models import DailyStockSummary, Opinion, Report, StockMarketDailySnapshot


def _report(source_id: str, broker: str, published_at: datetime, target: int) -> Report:
    business_date = published_at.date()
    return Report(
        stock_name="삼성전자",
        stock_code="005930",
        title=f"삼성전자 관찰 {source_id}",
        broker_name=broker,
        published_at=published_at,
        collected_at=published_at + timedelta(minutes=15),
        business_date=business_date,
        target_price_raw=str(target),
        target_price_value=target,
        opinion_raw="Buy",
        opinion_normalized=Opinion.BUY.value,
        source_url=f"https://stock.naver.com/research/{source_id}",
        source_id=source_id,
    )


def _price(
    day: date,
    *,
    fetched_at: datetime,
    high: int,
    close: int,
    source: str = "krx",
) -> StockMarketDailySnapshot:
    return StockMarketDailySnapshot(
        business_date=day,
        stock_code="005930",
        stock_name="삼성전자",
        market="KOSPI",
        fetched_at=fetched_at,
        source=source,
        high_price=high,
        close_price=close,
    )


def _repository(tmp_path) -> StockMonitorRepository:
    repository = StockMonitorRepository(tmp_path / "stock_monitor.db")
    repository.initialize()
    return repository


def test_fallback_target_journey_is_capped_at_selected_date_and_keeps_uncertainty(tmp_path) -> None:
    repository = _repository(tmp_path)
    report_day = date(2026, 8, 10)
    selected_day = date(2026, 8, 12)
    reports = [
        _report("one", "NH투자증권", datetime(2026, 8, 10, 13, 0), 110),
        _report("two", "KB증권", datetime(2026, 8, 10, 13, 0), 110),
    ]
    repository.insert_reports(reports)
    repository.rebuild_daily_summaries(report_day)
    repository.upsert_stock_market_daily(
        [
            _price(report_day, fetched_at=datetime(2026, 8, 10, 18), high=116, close=100),
            # 2026-08-11 is missing.
            _price(selected_day, fetched_at=datetime(2026, 8, 12, 18), high=100, close=100),
            _price(date(2026, 8, 13), fetched_at=datetime(2026, 8, 13, 18), high=150, close=150),
        ]
    )

    journey = _build_web_view_target_journey(repository, selected_day, "005930")
    item = journey["items"][0]
    observation = item["observation"]

    assert observation["mode"] == "RETROSPECTIVE_OUTCOME"
    assert observation["report_business_date"] == "2026-08-10"
    assert observation["report_published_at"] == "2026-08-10T13:00:00"
    assert observation["report_collected_at"] == "2026-08-10T13:15:00"
    assert observation["outcome_observed_until"] == "2026-08-12"
    assert observation["observed_through"] == "2026-08-12"
    assert observation["status"] == "INSUFFICIENT_DATA"
    assert "2026-08-11" in observation["missing_sessions"]
    assert observation["observed_crossing_date"] is None
    assert item["status"] != "hit"
    assert item["hit_date"] is None
    assert item["hit_trading_days"] is None


def test_backtest_does_not_use_a_row_index_as_a_verified_trading_day(tmp_path) -> None:
    repository = _repository(tmp_path)
    report_day = date(2026, 8, 10)
    reports = [
        _report("one", "NH투자증권", datetime(2026, 8, 10, 8, 30), 110),
        _report("two", "KB증권", datetime(2026, 8, 10, 8, 30), 110),
    ]
    repository.insert_reports(reports)
    repository.rebuild_daily_summaries(report_day)
    repository.upsert_stock_market_daily(
        [
            _price(report_day, fetched_at=datetime(2026, 8, 10, 18), high=100, close=95),
            _price(date(2026, 8, 12), fetched_at=datetime(2026, 8, 12, 18), high=116, close=95),
        ]
    )

    row = build_backtest_observation_rows(repository, business_date=report_day)[0]
    target = row.target_observation

    assert target.target_outcomes["minimum"]["observed_crossing_trading_days"] == 2
    assert target.hit_min_horizon_days is None


def test_backtest_normalizes_a_single_target_bound_for_both_outcome_edges() -> None:
    day = date(2026, 8, 10)
    summary = DailyStockSummary(
        business_date=day,
        stock_name="삼성전자",
        stock_code="005930",
        mention_count=1,
        broker_display="NH투자증권(1)",
        target_price_min=110,
        target_price_max=None,
        dominant_opinion="buy",
        generated_at=datetime(2026, 8, 10, 18),
    )

    outcomes = _build_backtest_target_outcomes(summary, [], day, horizon_days=0)

    assert outcomes["minimum"]["target_price"] == 110
    assert outcomes["maximum"]["target_price"] == 110


def test_stock_detail_toss_progress_does_not_validate_against_krx_history(tmp_path) -> None:
    repository = _repository(tmp_path)
    business_date = date(2026, 8, 10)
    repository.insert_reports(
        [
            _report("one", "NH투자증권", datetime(2026, 8, 10, 8, 30), 110),
            _report("two", "KB증권", datetime(2026, 8, 10, 8, 30), 120),
        ]
    )
    repository.rebuild_daily_summaries(business_date)
    repository.upsert_stock_market_daily(
        [
            _price(business_date, fetched_at=datetime(2026, 8, 10, 18), high=100, close=100, source="toss_openapi"),
            _price(business_date, fetched_at=datetime(2026, 8, 10, 18), high=100, close=100),
            _price(date(2026, 8, 11), fetched_at=datetime(2026, 8, 11, 18), high=130, close=125),
        ]
    )
    summary = repository.list_daily_summaries(business_date)[0]
    toss_reference = repository.list_stock_market_daily_for_codes(
        business_date,
        ["005930"],
        source="toss_openapi",
    )[0]

    progress = cli._web_view_target_price_progress(repository, summary, toss_reference)

    assert progress["gap_available"] is True
    assert progress["progress_available"] is True
    assert progress["progress_to_min_percent"] == 0.0
    assert progress["validation_available"] is False
    assert progress["validation_window_days"] is None
    assert progress["hit_min_horizon_days"] is None
    assert progress["hit_max_horizon_days"] is None
    assert progress["validation_notice"] == "mixed_price_basis_unverified"

    candidate_progress = cli._web_view_target_price_progress_from_rows(
        summary,
        toss_reference,
        baseline_date=date(2026, 8, 7),
        baseline_market=_price(
            date(2026, 8, 7),
            fetched_at=datetime(2026, 8, 7, 18),
            high=95,
            close=90,
        ),
    )
    assert candidate_progress["gap_available"] is True
    assert candidate_progress["baseline_date"] == "2026-08-07"
    assert candidate_progress["baseline_price"] == 90
    assert candidate_progress["progress_available"] is False
    assert candidate_progress["progress_to_min_percent"] is None
    assert candidate_progress["validation_available"] is False
    assert candidate_progress["validation_notice"] == "mixed_price_basis_unverified"


def test_python_fallback_labels_selected_date_scope_and_canonical_status() -> None:
    html = cli._render_web_view_html()

    assert "사후 가격 관측" in html
    assert "선택일 ${esc(targetJourney.business_date || data.business_date)}까지 저장 KRX" in html
    assert 'observation?.schema_version === 1' in html
    assert "최초 도달일 미확정" in html
    assert "저장 가격 교차" in html
    assert "observed_crossing_trading_days" in html


def test_backtest_target_outcomes_stop_at_calendar_d20_and_keep_price_evidence_separate(tmp_path) -> None:
    repository = _repository(tmp_path)
    report_day = date(2026, 8, 10)
    expected_end = date.fromisoformat(target_window_end(report_day.isoformat(), 20))
    reports = [
        _report("low", "NH투자증권", datetime(2026, 8, 10, 8, 30), 110),
        _report("high", "KB증권", datetime(2026, 8, 10, 8, 30), 120),
    ]
    repository.insert_reports(reports)
    repository.rebuild_daily_summaries(report_day)

    session_dates = []
    probe = report_day
    while len(session_dates) < 22:
        if is_business_day(probe, DEFAULT_MARKET_HOLIDAYS):
            session_dates.append(probe)
        probe += timedelta(days=1)
    repository.upsert_stock_market_daily(
        [
            _price(day, fetched_at=datetime.combine(day, datetime.min.time()) + timedelta(hours=18), high=100, close=99)
            if day <= expected_end
            else _price(day, fetched_at=datetime.combine(day, datetime.min.time()) + timedelta(hours=18), high=130, close=125)
            for day in session_dates
        ]
    )

    rows = build_backtest_observation_rows(repository, business_date=report_day, mention_threshold=2)
    target = rows[0].target_observation

    assert target.target_outcomes["minimum"]["expected_end"] == expected_end.isoformat()
    assert target.target_outcomes["maximum"]["expected_end"] == expected_end.isoformat()
    assert target.target_outcomes["minimum"]["observed_through"] == expected_end.isoformat()
    assert target.target_outcomes["maximum"]["observed_through"] == expected_end.isoformat()
    assert target.target_outcomes["minimum"]["status"] == "INSUFFICIENT_DATA"
    assert target.target_outcomes["maximum"]["status"] == "INSUFFICIENT_DATA"
    assert target.target_outcomes["minimum"]["evidence_level"] == "PROVISIONAL"
    assert "D0_TIMING_UNKNOWN" in target.target_outcomes["minimum"]["reasons"]
    assert target.hit_min_horizon_days is None
    assert target.hit_max_horizon_days is None

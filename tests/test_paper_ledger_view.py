from __future__ import annotations

import hashlib
import json
import threading
from datetime import date
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

import pytest

from stock_monitor.paper_ledger import load_paper_ledger_view
from stock_monitor.paper_ledger_html import render_paper_ledger_html
from stock_monitor.paper_ledger_server import create_paper_ledger_server


def _session(day: str, *, first: bool) -> dict[str, object]:
    return {
        "date": day,
        "first_session_of_week": first,
        "open_at": f"{day}T09:00:00+09:00",
        "close_at": f"{day}T15:30:00+09:00",
        "calendar_ref": f"KRX calendar {day}",
    }


def _trade(
    *,
    identifier: str,
    side: str = "ENTRY",
    status: str = "FILLED",
    observed_price: int | None = 10_000,
    fill_price: int | None = 10_000,
    fill_quantity: int | None = 10,
    cost: int | None = 100,
    realized: int | None = None,
    business_date: str = "2026-12-14",
    intended_quantity: int = 10,
) -> dict[str, object]:
    filled = status in {"FILLED", "PARTIAL"}
    return {
        "id": identifier,
        "stock_code": "005930",
        "stock_name": "삼성전자",
        "side": side,
        "signal_at": f"{business_date}T08:55:00+09:00",
        "reason": "동결된 장전 검토",
        "intended_quantity": intended_quantity,
        "intended_amount_krw": intended_quantity * 10_000,
        "observed_price_krw": observed_price,
        "observed_at": f"{business_date}T09:00:00+09:00",
        "observed_source_ref": "KRX open receipt 001",
        "fill_price_krw": fill_price if filled else None,
        "fill_quantity": fill_quantity if filled else None,
        "status": status,
        "cost_krw": cost if filled else None,
        "slippage_krw": 0 if filled else None,
        "realized_pnl_krw": realized if side == "EXIT" and filled else None,
    }


def _day(
    strategy: str,
    *,
    trade: dict[str, object] | None = None,
    status: str = "RECONCILED",
) -> dict[str, object]:
    return _recorded_day(
        strategy, "2026-12-14", "2026-12-11", first_session=True,
        cash=899_900 if strategy == "A" else 1_000_000,
        positions=[_position(10, 100_100, 11_000, "2026-12-14")] if strategy == "A" else [],
        trades=[trade] if trade else [], reconciliation_status=status,
    )


def _ledger(*, mode: str = "FORWARD_PAPER") -> dict[str, object]:
    return {
        "schema_version": 1,
        "mode": mode,
        "capital_model": "independent",
        "accounts": {
            "A": {"id": "quality20-account", "initial_cash_krw": 1_000_000},
            "B": {"id": "weekly-reversal-account", "initial_cash_krw": 1_000_000},
        },
        "calendar_through": "2026-12-15",
        "sessions": [
            _session("2026-12-14", first=True),
            _session("2026-12-15", first=False),
        ],
        "days": [
            _day("A", trade=_trade(identifier="A-ENTRY")),
            _day("B")
            | {
                "trades": [
                    _trade(
                        identifier="B-SIGNAL",
                        status="SIGNAL_ONLY",
                        observed_price=None,
                        fill_price=None,
                        fill_quantity=None,
                        cost=None,
                    )
                    | {"observed_at": None, "observed_source_ref": None},
                    _trade(
                        identifier="B-CANCELED",
                        status="CANCELED",
                        observed_price=10_200,
                        fill_price=None,
                        fill_quantity=None,
                        cost=None,
                    ),
                ]
            },
        ],
    }


def _write_ledger(path: Path, ledger: dict[str, object]) -> None:
    path.write_text(json.dumps(ledger, ensure_ascii=False), encoding="utf-8")


def _recorded_day(
    strategy: str,
    business_date: str,
    basis_date: str,
    *,
    first_session: bool,
    cash: int,
    positions: list[dict[str, object]],
    trades: list[dict[str, object]] | None = None,
    entry_review: str | None = None,
    holdings_review: str = "REVIEWED",
    reconciliation_status: str = "RECONCILED",
) -> dict[str, object]:
    review = entry_review or (
        "REVIEWED" if strategy == "A" or first_session else "NOT_SCHEDULED"
    )
    missing = "INPUT_MISSING" in (review, holdings_review)
    basis = None if missing else {
        "date": basis_date,
        "source": "KRX",
        "refs": [f"KRX official close {basis_date}"],
        "bar_count": 21,
    }
    reconciled = reconciliation_status == "RECONCILED"
    return {
        "date": business_date,
        "strategy": strategy,
        "id": f"{strategy}-{business_date}",
        "version": "quality20-v1" if strategy == "A" else "weekly-rev5-v1",
        "entry_review": review,
        "entry_reason": "장전 입력 자료 누락" if missing else "장전 검토 기록",
        "holdings_review": holdings_review,
        "holdings_reason": "보유 검토 기록" if holdings_review == "REVIEWED" else "보유 판단 자료 누락",
        "frozen_at": None if missing else f"{business_date}T08:55:00+09:00",
        "basis": basis,
        "reconciliation": {
            "status": reconciliation_status,
            "at": f"{business_date}T16:05:00+09:00" if reconciled else None,
            "source_refs": [f"KRX official close {business_date}"] if reconciled else [],
            "reason": "대사 완료" if reconciled else "KRX 원천 자료 누락",
        },
        "balance": {"cash_krw": cash, "positions": positions} if reconciled else None,
        "trades": trades or [],
    }


def _position(quantity: int, cost_basis: int, close_price: int, day: str) -> dict[str, object]:
    return {
        "stock_code": "005930",
        "stock_name": "삼성전자",
        "quantity": quantity,
        "cost_basis_krw": cost_basis,
        "close_price_krw": close_price,
        "close_observed_at": f"{day}T15:30:00+09:00",
        "close_source_ref": f"KRX official close {day}",
    }


def test_projection_reconciles_saved_cash_positions_and_keeps_strategy_accounts_independent(tmp_path):
    ledger_path = tmp_path / "forward.json"
    _write_ledger(ledger_path, _ledger())

    view = load_paper_ledger_view(ledger_path, date(2026, 12, 14), today=date(2026, 12, 14))

    assert view["state"] == "ready"
    assert view["capital_model"] == "independent"
    assert view["strategies"]["A"]["total_equity_krw"] == 1_009_900
    assert view["strategies"]["A"]["cash_krw"] == 899_900
    assert view["strategies"]["A"]["holdings_value_krw"] == 110_000
    assert view["strategies"]["A"]["unrealized_pnl_krw"] == 9_900
    assert view["strategies"]["A"]["return_pct"] == pytest.approx(0.99)
    assert view["strategies"]["A"]["entry_count"] == 1
    assert view["strategies"]["B"]["entry_count"] == 0
    assert view["strategies"]["B"]["total_equity_krw"] == 1_000_000
    assert view["strategies"]["A"]["day"]["basis"]["date"] == "2026-12-11"
    assert view["strategies"]["A"]["day"]["basis"]["bar_count"] == 21
    trades_by_id = {trade["id"]: trade for trade in view["trades"]}
    assert trades_by_id["A-ENTRY"]["status"] == "FILLED"
    assert trades_by_id["B-SIGNAL"]["status"] == "SIGNAL_ONLY"
    assert trades_by_id["B-SIGNAL"]["fill_quantity"] is None
    assert trades_by_id["B-CANCELED"]["status"] == "CANCELED"
    assert trades_by_id["B-CANCELED"]["fill_price_krw"] is None


def test_multiple_sessions_recalculate_partial_exit_and_drawdown_from_saved_balances(tmp_path):
    ledger = _ledger()
    dates = ["2026-12-14", "2026-12-15", "2026-12-16"]
    ledger["calendar_through"] = dates[-1]
    ledger["sessions"] = [
        _session(day, first=index == 0)
        for index, day in enumerate(dates)
    ]

    a_entry = _trade(identifier="A-ENTRY", business_date=dates[0])
    a_partial_exit = _trade(
        identifier="A-PARTIAL-EXIT",
        side="EXIT",
        status="PARTIAL",
        observed_price=11_000,
        fill_price=11_000,
        fill_quantity=5,
        cost=207,
        realized=4_743,
        business_date=dates[1],
    )
    a_partial_exit["intended_quantity"] = 10
    a_partial_exit["slippage_krw"] = 250  # Evidence only, already reflected in model execution price if applicable.
    a_final_exit = _trade(
        identifier="A-FINAL-EXIT",
        side="EXIT",
        observed_price=8_000,
        fill_price=8_000,
        fill_quantity=5,
        cost=150,
        realized=-10_200,
        business_date=dates[2],
        intended_quantity=5,
    )
    b_entry = _trade(
        identifier="B-ENTRY",
        fill_price=10_000,
        fill_quantity=5,
        cost=50,
        business_date=dates[0],
        intended_quantity=5,
    )
    ledger["days"] = [
        _recorded_day(
            "A", dates[0], "2026-12-11", first_session=True, cash=899_900,
            positions=[_position(10, 100_100, 12_000, dates[0])], trades=[a_entry],
        ),
        _recorded_day(
            "A", dates[1], dates[0], first_session=False, cash=954_693,
            positions=[_position(5, 50_050, 9_000, dates[1])], trades=[a_partial_exit],
        ),
        _recorded_day(
            "A", dates[2], dates[1], first_session=False, cash=994_543,
            positions=[], trades=[a_final_exit],
        ),
        _recorded_day(
            "B", dates[0], "2026-12-11", first_session=True, cash=949_950,
            positions=[_position(5, 50_050, 12_000, dates[0])], trades=[b_entry],
        ),
        _recorded_day(
            "B", dates[1], dates[0], first_session=False, cash=949_950,
            positions=[_position(5, 50_050, 9_000, dates[1])],
        ),
        _recorded_day(
            "B", dates[2], dates[1], first_session=False, cash=949_950,
            positions=[_position(5, 50_050, 11_000, dates[2])],
        ),
    ]
    ledger_path = tmp_path / "multi-day.json"
    _write_ledger(ledger_path, ledger)

    view = load_paper_ledger_view(ledger_path, date.fromisoformat(dates[2]), today=date.fromisoformat(dates[2]))

    a = view["strategies"]["A"]
    b = view["strategies"]["B"]
    # A starts at 1,000,000. Entry costs 100, then sells 5 for 55,000 minus 207,
    # and 5 for 40,000 minus 150. Remaining cash is 994,543.
    assert a["cash_krw"] == 994_543
    assert a["holdings_value_krw"] == 0
    assert a["total_equity_krw"] == 994_543
    assert a["realized_pnl_krw"] == 4_743 - 10_200
    assert a["entry_count"] == 1
    assert a["exit_count"] == 2
    assert a["return_pct"] == pytest.approx(-0.5457)
    a_equity = [1_019_900, 999_693, 994_543]
    expected_a_mdd = (min(a_equity) - max(1_000_000, *a_equity)) / max(1_000_000, *a_equity) * 100
    assert a["mdd_pct"] == pytest.approx(expected_a_mdd)

    # B's separate 1,000,000 account buys five shares and keeps its own cash.
    assert b["cash_krw"] == 949_950
    assert b["holdings_value_krw"] == 55_000
    assert b["total_equity_krw"] == 1_004_950
    assert b["entry_count"] == 1
    assert b["exit_count"] == 0
    assert [point["A"] for point in view["chart"]] == a_equity
    assert [point["B"] for point in view["chart"]] == [1_009_950, 994_950, 1_004_950]
    assert [trade["id"] for trade in view["month_trades"]] == ["A-ENTRY", "B-ENTRY", "A-PARTIAL-EXIT", "A-FINAL-EXIT"]
    assert [trade["id"] for trade in view["trades"]] == ["A-FINAL-EXIT"]
    assert view["day_audits"]["A"]["basis_date"] == dates[1]
    assert view["day_audits"]["A"]["state"] == "matched"
    month = view["month_audits"]["A"]
    assert month["state"] == "matched"
    assert month["month_ended"] is False
    assert month["cost_krw"] == 457
    assert month["realized_pnl_krw"] == -5_457
    assert month["cash"] == {"calculated": 994_543, "recorded": 994_543, "delta": 0}
    assert month["equity"] == month["cash"]
    partial = load_paper_ledger_view(ledger_path, date.fromisoformat(dates[1]), today=date.fromisoformat(dates[2]))
    day_audit = partial["day_audits"]["A"]
    assert day_audit["state"] == "matched"
    assert day_audit["trade_cash_delta_krw"] == 54_793
    assert day_audit["positions"][0]["quantity"] == {"calculated": 5, "recorded": 5, "delta": 0}
    assert day_audit["positions"][0]["released_basis_krw"] == 50_050
    assert day_audit["positions"][0]["basis_pnl"] == {"calculated": 4_743, "recorded": 4_743, "delta": 0}
    assert day_audit["equity"]["recorded"] == 999_693
    assert partial["month_audits"] == view["month_audits"]  # Date selection does not narrow the month totals.


def test_krx_source_gap_on_monday_does_not_create_a_weekly_entry_on_tuesday(tmp_path):
    ledger = _ledger()
    dates = ["2026-12-14", "2026-12-15", "2026-12-16"]
    ledger["calendar_through"] = dates[-1]
    ledger["sessions"] = [
        _session(day, first=index == 0)
        for index, day in enumerate(dates)
    ]
    ledger["days"] = [
        _recorded_day(
            strategy, dates[0], "2026-12-11", first_session=True, cash=1_000_000,
            positions=[], entry_review="INPUT_MISSING", holdings_review="INPUT_MISSING",
            reconciliation_status="SOURCE_MISSING",
        )
        for strategy in ("A", "B")
    ] + [
        _recorded_day(
            "A", dates[1], dates[0], first_session=False, cash=1_000_000, positions=[],
            entry_review="INPUT_MISSING", holdings_review="INPUT_MISSING",
            reconciliation_status="SOURCE_MISSING",
        ),
        _recorded_day(
            "B", dates[1], dates[0], first_session=False, cash=1_000_000, positions=[],
            entry_review="NOT_SCHEDULED", holdings_review="INPUT_MISSING",
            reconciliation_status="SOURCE_MISSING",
        ),
    ]
    ledger_path = tmp_path / "monday-gap.json"
    _write_ledger(ledger_path, ledger)

    view = load_paper_ledger_view(ledger_path, date.fromisoformat(dates[1]), today=date.fromisoformat(dates[1]))

    assert view["state"] == "ready"
    assert view["strategies"]["B"]["day"]["entry_review"] == "NOT_SCHEDULED"
    assert view["strategies"]["B"]["day_status"] == "source_missing"
    assert not any(trade["strategy"] == "B" and trade["side"] == "ENTRY" for trade in view["trades"])
    assert view["chart"][0]["A"] is None
    assert view["chart"][0]["B"] is None
    assert view["day_audits"]["A"]["reason"] == "SOURCE_MISSING"
    assert view["month_audits"]["B"]["basis_date"] == dates[0]


def test_unfilled_order_requires_completed_reconciliation(tmp_path):
    pending = _ledger()
    pending_trade = _trade(
        identifier="A-UNFILLED",
        status="UNFILLED",
        observed_price=10_500,
        fill_price=None,
        fill_quantity=None,
        cost=None,
    )
    pending["days"][0] = _day("A", status="PENDING", trade=pending_trade)
    pending_path = tmp_path / "unfilled-pending.json"
    _write_ledger(pending_path, pending)

    pending_view = load_paper_ledger_view(pending_path, date(2026, 12, 14), today=date(2026, 12, 14))
    assert pending_view["state"] == "invalid"

    reconciled = pending["days"][0]
    reconciled["reconciliation"] = {
        "status": "RECONCILED",
        "at": "2026-12-14T16:05:00+09:00",
        "source_refs": ["KRX official close 2026-12-14"],
        "reason": "미체결 주문 마감 대사 완료",
    }
    reconciled["balance"] = {"cash_krw": 1_000_000, "positions": []}
    reconciled_path = tmp_path / "unfilled-reconciled.json"
    _write_ledger(reconciled_path, pending)

    view = load_paper_ledger_view(reconciled_path, date(2026, 12, 14), today=date(2026, 12, 14))
    assert view["state"] == "ready"
    assert view["trades"][0]["status"] == "UNFILLED"
    assert view["strategies"]["A"]["entry_count"] == 0
    assert view["strategies"]["A"]["cash_krw"] == 1_000_000
    assert view["day_audits"]["A"]["state"] == "matched"
    assert view["day_audits"]["A"]["fill_count"] == 0


def test_unavailable_close_price_stays_a_graph_gap_and_blocks_coverage(tmp_path):
    ledger = _ledger()
    day = ledger["days"][0]
    day["balance"]["positions"][0]["close_price_krw"] = None
    day["balance"]["positions"][0]["close_observed_at"] = None
    day["balance"]["positions"][0]["close_source_ref"] = None
    ledger_path = tmp_path / "valuation-gap.json"
    _write_ledger(ledger_path, ledger)

    view = load_paper_ledger_view(ledger_path, date(2026, 12, 14), today=date(2026, 12, 14))

    assert view["strategies"]["A"]["day_status"] == "valuation_missing"
    assert view["strategies"]["A"]["total_equity_krw"] is None
    assert view["strategies"]["A"]["coverage_complete"] is False
    assert view["strategies"]["A"]["mdd_pct"] is None
    assert view["chart"][0]["A"] is None
    audit = view["day_audits"]["A"]
    assert audit["state"] == "partial"
    assert audit["missing_marks"] == ["005930"]
    assert audit["cash"]["delta"] == 0
    assert audit["positions"][0]["basis_pnl"]["delta"] == 0
    assert audit["equity"] is None
    assert view["month_audits"]["A"]["state"] == "partial"
    assert view["month_audits"]["A"]["equity"] is None


def test_month_end_market_closure_displays_last_scheduled_reconciled_balance(tmp_path):
    ledger = _ledger()
    dates = []
    current = date(2026, 12, 14)
    while current <= date(2026, 12, 30):
        if current.weekday() < 5 and current != date(2026, 12, 25):
            dates.append(current.isoformat())
        current = current.fromordinal(current.toordinal() + 1)

    ledger["calendar_through"] = "2026-12-31"
    ledger["sessions"] = []
    ledger["days"] = []
    previous_week = None
    for index, business_date in enumerate(dates):
        current_date = date.fromisoformat(business_date)
        week = current_date.isocalendar()[:2]
        first_session = week != previous_week
        previous_week = week
        basis_date = "2026-12-11" if index == 0 else dates[index - 1]
        ledger["sessions"].append(_session(business_date, first=first_session))
        for strategy in ("A", "B"):
            is_first_a_day = strategy == "A" and index == 0
            ledger["days"].append(
                _recorded_day(
                    strategy,
                    business_date,
                    basis_date,
                    first_session=first_session,
                    cash=899_900 if strategy == "A" else 1_000_000,
                    positions=[_position(10, 100_100, 11_000, business_date)] if strategy == "A" else [],
                    trades=[_trade(identifier="A-ENTRY", business_date=business_date)] if is_first_a_day else [],
                )
            )
    ledger_path = tmp_path / "month-end.json"
    _write_ledger(ledger_path, ledger)

    view = load_paper_ledger_view(ledger_path, date(2026, 12, 31), today=date(2026, 12, 31))

    assert view["strategies"]["A"]["day_status"] == "market_closed"
    assert view["strategies"]["A"]["day"] is None
    assert view["strategies"]["A"]["balance_date"] == "2026-12-30"
    assert view["strategies"]["A"]["total_equity_krw"] == 1_009_900
    assert view["strategies"]["A"]["coverage_complete"] is True
    assert view["day_audits"]["A"]["reason"] == "market_closed"
    assert view["month_coverage"][-1]["A"]["status"] == "market_closed"
    month = view["month_audits"]["A"]
    assert month["state"] == "matched"
    assert month["month_ended"] is True
    assert month["balance_date"] == "2026-12-30"
    assert month["session_count"] == len(dates)
    assert month["equity"]["calculated"] == 1_009_900
    assert view["month_audits"]["B"]["fill_count"] == 0

    future = load_paper_ledger_view(ledger_path, date(2026, 12, 31), today=date(2026, 12, 30))
    assert future["strategies"]["A"]["coverage_complete"] is False
    assert future["strategies"]["A"]["mdd_pct"] is None


@pytest.mark.parametrize("mode", ["BACKTEST", "AFTERNOON_TRIAL"])
def test_projection_excludes_non_forward_modes(tmp_path, mode):
    ledger_path = tmp_path / "forward.json"
    _write_ledger(ledger_path, _ledger(mode=mode))

    view = load_paper_ledger_view(ledger_path, date(2026, 12, 14), today=date(2026, 12, 14))

    assert view["state"] == "excluded"
    assert view["trades"] == []
    assert view["chart"] == []
    assert view["month_trades"] == []
    assert view["month_audits"]["A"]["reason"] == "ledger_unavailable"


def test_pending_reconciliation_keeps_balance_and_equity_unknown(tmp_path):
    ledger = _ledger()
    pending_trade = _trade(
        identifier="A-PENDING",
        status="PENDING",
        observed_price=None,
        fill_price=None,
        fill_quantity=None,
        cost=None,
    )
    pending_trade["observed_at"] = None
    pending_trade["observed_source_ref"] = None
    ledger["days"][0] = _day("A", status="PENDING", trade=pending_trade)
    ledger_path = tmp_path / "forward.json"
    _write_ledger(ledger_path, ledger)

    view = load_paper_ledger_view(ledger_path, date(2026, 12, 14), today=date(2026, 12, 14))

    assert view["strategies"]["A"]["total_equity_krw"] is None
    assert view["strategies"]["A"]["day_status"] == "awaiting"
    assert view["chart"][0]["A"] is None
    assert view["trades"][0]["status"] == "PENDING"
    assert view["trades"][0]["fill_quantity"] is None
    assert view["day_audits"]["A"]["reason"] == "PENDING"
    assert view["month_audits"]["A"]["reason"] == "PENDING"


def test_loader_rejects_a_decision_frozen_after_the_session_open(tmp_path):
    ledger = _ledger()
    ledger["days"][0]["frozen_at"] = "2026-12-14T09:00:01+09:00"
    ledger_path = tmp_path / "late-freeze.json"
    _write_ledger(ledger_path, ledger)

    view = load_paper_ledger_view(ledger_path, date(2026, 12, 14), today=date(2026, 12, 14))

    assert view["state"] == "invalid"
    assert view["strategies"]["A"]["total_equity_krw"] is None
    assert view["chart"] == []


def test_unconfigured_and_missing_ledgers_remain_distinct(tmp_path):
    assert load_paper_ledger_view(None, today=date(2026, 12, 14))["state"] == "unconfigured"
    assert load_paper_ledger_view(tmp_path / "not-created.json", today=date(2026, 12, 14))["state"] == "missing"


@pytest.mark.parametrize(("state", "label"), [
    ("unconfigured", "원장 경로 미설정"),
    ("missing", "원장 파일을 찾지 못함"),
    ("excluded", "DESK 범위 밖"),
    ("invalid", "원장 형식 확인 필요"),
])
def test_unavailable_export_does_not_show_zero_trade_counts(tmp_path, state, label):
    ledger_path = None if state == "unconfigured" else tmp_path / "forward.json"
    if state == "excluded":
        _write_ledger(ledger_path, _ledger(mode="BACKTEST"))
    elif state == "invalid":
        ledger_path.write_text("{", encoding="utf-8")
    view = load_paper_ledger_view(ledger_path, today=date(2026, 12, 14))
    assert view["state"] == state

    for scope, scope_label in (("day", "2026-12-14"), ("month", "12월 전체")):
        html = render_paper_ledger_html(view, scope=scope)
        assert f'<p>{scope_label} · {label}</p>' in html
        assert "읽을 수 있는 전향 원장이 없어 거래 건수를 확인할 수 없습니다." in html
        assert "검산 근거 부족" in html
        assert "표시 0건 / 저장 0건" not in html


def test_verified_session_with_no_decision_keeps_counts_and_equity_unknown(tmp_path):
    ledger_path = tmp_path / "empty.json"
    _write_ledger(ledger_path, _ledger() | {"days": []})
    view = load_paper_ledger_view(ledger_path, today=date(2026, 12, 14))

    assert view["state"] == "ready"
    assert view["strategies"]["A"]["day_status"] == "decision_missing"
    assert view["strategies"]["A"]["entry_count"] is None
    assert view["chart"][0]["A"] is None
    assert view["trades"] == []
    assert view["month_coverage"][0]["A"] == {"status": "decision_missing", "record_count": None}
    assert view["month_audits"]["A"]["reason"] == "day_missing"


def test_duplicate_trade_id_is_rejected(tmp_path):
    ledger = _ledger()
    trades = ledger["days"][0]["trades"]
    trades.append(trades[0].copy())
    path = tmp_path / "duplicate.json"
    _write_ledger(path, ledger)

    view = load_paper_ledger_view(path, today=date(2026, 12, 14))
    assert view["state"] == "invalid"
    assert view["trades"] == []


def test_internal_difference_keeps_producer_reconciliation_and_month_endpoint_separate(tmp_path):
    ledger = _ledger()
    first = ledger["days"][0]
    first["balance"] = {
        "cash_krw": 899_902, "positions": [_position(9, 100_101, 11_000, "2026-12-14")],
    }
    second = _recorded_day(
        "A", "2026-12-15", "2026-12-14", first_session=False, cash=899_900,
        positions=[_position(10, 100_100, 11_000, "2026-12-15")],
    )
    ledger["days"].append(second)
    ledger_path = tmp_path / "balance-difference.json"
    _write_ledger(ledger_path, ledger)

    view = load_paper_ledger_view(ledger_path, date(2026, 12, 14), today=date(2026, 12, 15))

    assert view["state"] == "ready"
    assert view["strategies"]["A"]["day"]["reconciliation"]["status"] == "RECONCILED"
    audit = view["day_audits"]["A"]
    assert audit["state"] == "difference"
    assert audit["cash"]["delta"] == 2
    assert audit["positions"][0]["quantity"]["delta"] == -1
    assert audit["positions"][0]["basis_pnl"]["delta"] == 1
    assert audit["equity"]["delta"] == 3
    assert view["month_audits"]["A"]["cash"]["delta"] == 0
    assert view["month_audits"]["A"]["state"] == "difference"
    assert view["month_audits"]["A"]["difference_dates"] == ["2026-12-14", "2026-12-15"]


def test_missing_prior_balance_blocks_step_without_turning_missing_days_into_zero(tmp_path):
    ledger = _ledger()
    ledger["days"] = [
        _day("B"),
        _recorded_day(
            "A", "2026-12-15", "2026-12-14", first_session=False, cash=899_900,
            positions=[_position(10, 100_100, 11_000, "2026-12-15")],
        ),
        _recorded_day(
            "B", "2026-12-15", "2026-12-14", first_session=False, cash=1_000_000, positions=[],
        ),
    ]
    ledger_path = tmp_path / "missing-opening.json"
    _write_ledger(ledger_path, ledger)

    view = load_paper_ledger_view(ledger_path, today=date(2026, 12, 15))

    assert view["day_audits"]["A"] == {
        "state": "unavailable", "reason": "opening_balance_missing", "basis_date": "2026-12-14",
    }
    assert view["month_audits"]["A"]["reason"] == "day_missing"
    assert "cash" not in view["month_audits"]["A"]
    assert view["month_coverage"][0]["A"] == {"status": "decision_missing", "record_count": None}
    assert view["month_coverage"][0]["B"] == {"status": "no_trades", "record_count": 0}
    assert view["day_audits"]["B"]["state"] == "matched"
    assert view["month_audits"]["B"]["fill_count"] == 0
    assert "표시 0건 / 저장 0건" in render_paper_ledger_html(view)

    earlier = load_paper_ledger_view(ledger_path, date(2026, 12, 15), today=date(2026, 12, 14))
    assert earlier["day_audits"]["A"]["reason"] == "future"
    assert earlier["month_coverage"][1]["B"] == {"status": "future", "record_count": None}


def test_month_equity_needs_endpoint_marks_and_calendar_through_cutoff(tmp_path):
    ledger = _ledger()
    first = ledger["days"][0]
    first["balance"]["positions"][0].update(
        close_price_krw=None, close_observed_at=None, close_source_ref=None,
    )
    ledger["days"].append(_recorded_day(
        "A", "2026-12-15", "2026-12-14", first_session=False, cash=899_900,
        positions=[_position(10, 100_100, 11_000, "2026-12-15")],
    ))
    ledger_path = tmp_path / "calendar-gap.json"
    _write_ledger(ledger_path, ledger)

    through_last_session = load_paper_ledger_view(ledger_path, today=date(2026, 12, 15))
    assert through_last_session["month_audits"]["A"]["state"] == "matched"
    assert through_last_session["month_audits"]["A"]["equity"]["recorded"] == 1_009_900
    assert through_last_session["strategies"]["A"]["mdd_pct"] is None

    calendar_gap = load_paper_ledger_view(ledger_path, today=date(2026, 12, 16))
    month = calendar_gap["month_audits"]["A"]
    assert calendar_gap["day_audits"]["A"]["state"] == "matched"
    assert month["state"] == "unavailable"
    assert month["reason"] == "calendar_missing"
    assert month["basis_date"] == "2026-12-15"
    assert "equity" not in month


def test_get_page_is_read_only_and_loopback_only(tmp_path):
    ledger_path = tmp_path / "forward.json"
    ledger = _ledger()
    ledger["calendar_through"] = "2026-12-16"
    ledger["sessions"].append(_session("2026-12-16", first=False))
    partial_exit = _trade(
        identifier="A-PARTIAL-EXIT", side="EXIT", status="PARTIAL", observed_price=11_000,
        fill_price=11_000, fill_quantity=5, cost=207, realized=4_743, business_date="2026-12-15",
    )
    unfilled = _trade(identifier="A-UNFILLED", status="UNFILLED", business_date="2026-12-15")
    pending = _trade(identifier="A-PENDING", status="PENDING", business_date="2026-12-16")
    ledger["days"].extend((
        _recorded_day(
            "A", "2026-12-15", "2026-12-14", first_session=False, cash=954_693,
            positions=[_position(5, 50_050, 9_000, "2026-12-15")], trades=[partial_exit, unfilled],
        ),
        _recorded_day(
            "B", "2026-12-15", "2026-12-14", first_session=False, cash=1_000_000, positions=[],
        ),
        _recorded_day(
            "A", "2026-12-16", "2026-12-15", first_session=False, cash=954_693, positions=[],
            trades=[pending], reconciliation_status="PENDING",
        ),
    ))
    _write_ledger(ledger_path, ledger)
    before = hashlib.sha256(ledger_path.read_bytes()).digest()
    modified_before = ledger_path.stat().st_mtime_ns
    server = create_paper_ledger_server(ledger_path, port=0, today=date(2026, 12, 16))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        host, port = server.server_address
        assert host == "127.0.0.1"
        base_url = f"http://{host}:{port}"

        def request_status(request: str | Request, expected: int) -> bytes:
            try:
                with urlopen(request) as response:
                    assert response.status == expected
                    return response.read()
            except HTTPError as exc:
                assert exc.code == expected
                return exc.read()

        try:
            first = request_status(f"{base_url}/paper?date=2026-12-14", 200)
            second = request_status(f"{base_url}/paper?date=2026-12-14", 200)
        except URLError as exc:
            if isinstance(exc.reason, PermissionError):
                pytest.skip("sandbox blocks loopback client sockets")
            raise
        assert "quality20-v1" in first.decode("utf-8")
        assert second == first
        assert "A-PARTIAL-EXIT" not in first.decode("utf-8")
        month_url = f"{base_url}/paper?date=2026-12-14&scope=month"
        month_html = request_status(month_url, 200).decode("utf-8")
        assert "12월 전체 · 표시 6건 / 저장 6건" in month_html
        for value in ("A-ENTRY", "A-PARTIAL-EXIT", "A-UNFILLED", "A-PENDING", "B-CANCELED", "B-SIGNAL"):
            assert value in month_html
        assert "장후 대사 완료 · 무거래" in month_html
        assert "장전 결정 기록 확인 필요" in month_html
        assert 'date=2026-12-15&amp;scope=month&amp;strategy=all&amp;status=all#day-A' in month_html

        filtered = request_status(f"{month_url}&strategy=A&status=PARTIAL", 200).decode("utf-8")
        assert "표시 1건 / 저장 6건" in filtered
        assert "A-PARTIAL-EXIT" in filtered
        assert '<option value="PARTIAL" selected>' in filtered
        for other_id in ("A-ENTRY", "A-PENDING", "A-UNFILLED", "B-CANCELED", "B-SIGNAL"):
            assert other_id not in filtered
        assert "필터에 맞는 저장 거래 행이 없습니다." in request_status(
            f"{month_url}&strategy=B&status=PENDING", 200,
        ).decode("utf-8")
        evidence = request_status(f"{base_url}/paper?date=2026-12-15", 200).decode("utf-8")
        for value in ("quality20-account", "A-2026-12-15", "KRX open receipt 001", "KRX calendar 2026-12-15",
                      "2026-12-15T08:55:00+09:00", "2026-12-15T16:05:00+09:00", "KRX official close 2026-12-14"):
            assert value in evidence
        assert "작성자가 기록한 장후 대사" in evidence
        assert "저장 원장 검산" in evidence
        post = Request(f"{base_url}/paper", data=b"", method="POST")
        request_status(post, 405)
        request_status(f"{base_url}/operator-review", 404)
        for query in ("date=2026-12-13", "scope=week", "strategy=C", "status=BAD",
                      "scope=month&scope=day", "strategy=", "unknown=a"):
            request_status(f"{base_url}/paper?{query}", 400)
        wrong_host = Request(f"{base_url}/paper", headers={"Host": "example.com"})
        request_status(wrong_host, 403)
        assert hashlib.sha256(ledger_path.read_bytes()).digest() == before
        assert ledger_path.stat().st_mtime_ns == modified_before
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)

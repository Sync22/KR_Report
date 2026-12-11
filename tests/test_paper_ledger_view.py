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


def test_verified_session_with_no_decision_keeps_counts_and_equity_unknown(tmp_path):
    ledger_path = tmp_path / "empty.json"
    _write_ledger(ledger_path, _ledger() | {"days": []})
    view = load_paper_ledger_view(ledger_path, today=date(2026, 12, 14))

    assert view["state"] == "ready"
    assert view["strategies"]["A"]["day_status"] == "decision_missing"
    assert view["strategies"]["A"]["entry_count"] is None
    assert view["chart"][0]["A"] is None
    assert view["trades"] == []


def test_duplicate_trade_id_is_rejected(tmp_path):
    ledger = _ledger()
    trades = ledger["days"][0]["trades"]
    trades.append(trades[0].copy())
    path = tmp_path / "duplicate.json"
    _write_ledger(path, ledger)

    view = load_paper_ledger_view(path, today=date(2026, 12, 14))
    assert view["state"] == "invalid"
    assert view["trades"] == []


def test_get_page_is_read_only_and_loopback_only(tmp_path):
    ledger_path = tmp_path / "forward.json"
    _write_ledger(ledger_path, _ledger())
    before = hashlib.sha256(ledger_path.read_bytes()).digest()
    modified_before = ledger_path.stat().st_mtime_ns
    server = create_paper_ledger_server(ledger_path, port=0, today=date(2026, 12, 14))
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
        post = Request(f"{base_url}/paper", data=b"", method="POST")
        request_status(post, 405)
        request_status(f"{base_url}/operator-review", 404)
        request_status(f"{base_url}/paper?date=2026-12-13", 400)
        wrong_host = Request(f"{base_url}/paper", headers={"Host": "example.com"})
        request_status(wrong_host, 403)
        assert hashlib.sha256(ledger_path.read_bytes()).digest() == before
        assert ledger_path.stat().st_mtime_ns == modified_before
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)

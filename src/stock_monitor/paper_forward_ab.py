"""Local freeze and settlement steps for the specified A/B forward-paper policies."""

from __future__ import annotations

from contextlib import nullcontext
from copy import deepcopy
from datetime import date, datetime
import hashlib
import json
import os
from pathlib import Path
import tempfile
from typing import Callable

from stock_monitor.file_lock import exclusive_file_lock
from stock_monitor.paper_forward_rules import (
    STRATEGY_HOLD_SESSIONS,
    STRATEGY_SLOTS,
    fee_krw,
    rank_entries,
    reserve_entries,
)
from stock_monitor.paper_forward_source import MARKETS, load_forward_input
from stock_monitor.paper_ledger import (
    FILL_STATUSES,
    FIRST_BASIS_DATE,
    KST,
    PAPER_END,
    PAPER_START,
    STRATEGIES,
    _date,
    _integer,
    _timestamp,
    audit_saved_balances,
    load_paper_ledger_view,
)


ROOT_SCHEMA_VERSION = 1
PRODUCER_NAME = "quality20-v1-weekly-rev5-v1"
INITIAL_CASH_KRW = 10_000_000
_ENTRY_STATUSES = {"REVIEWED", "INPUT_MISSING", "NOT_SCHEDULED"}
_METADATA_KEY = "_paper_forward_ab"
_TRADE_RESULT_FIELDS = {
    "observed_price_krw", "observed_at", "observed_source_ref", "fill_price_krw",
    "fill_quantity", "status", "cost_krw", "slippage_krw", "realized_pnl_krw",
}


class _ForwardLedgerIntegrityError(ValueError):
    pass


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def _unique_pairs(pairs: list[tuple[str, object]]) -> dict:
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON key: {key}")
        result[key] = value
    return result


def _read_json(path: Path) -> dict:
    value = json.loads(path.read_text(encoding="utf-8-sig"), object_pairs_hook=_unique_pairs)
    if not isinstance(value, dict):
        raise ValueError(f"expected a JSON object in {path.name}")
    return value


def _timestamp_now(clock: Callable[[], datetime]) -> datetime:
    current = clock()
    if not isinstance(current, datetime) or current.utcoffset() is None:
        raise ValueError("the local execution clock must return an offset-aware timestamp")
    return current.astimezone(KST)


def _strategy_day(book: dict, strategy: str, business_date: str) -> dict | None:
    return next(
        (
            day for day in book["days"]
            if day["strategy"] == strategy and day["date"] == business_date
        ),
        None,
    )


def _validate_frozen_orders(day: dict) -> None:
    frozen_orders, trades = day.get("frozen_orders"), day.get("trades")
    if not isinstance(frozen_orders, list) or not isinstance(trades, list) or len(frozen_orders) != len(trades):
        raise _ForwardLedgerIntegrityError(
            f"{day.get('strategy')} trades do not match its frozen order count"
        )
    by_id = {}
    for order in frozen_orders:
        order_id = order.get("id") if isinstance(order, dict) else None
        if not isinstance(order_id, str) or order_id in by_id:
            raise _ForwardLedgerIntegrityError(f"{day.get('strategy')} has an invalid frozen order identity")
        by_id[order_id] = order
    seen = set()
    for trade in trades:
        trade_id = trade.get("id") if isinstance(trade, dict) else None
        order = by_id.get(trade_id)
        if order is None or trade_id in seen:
            raise _ForwardLedgerIntegrityError(f"{day.get('strategy')} trade differs from its frozen order")
        order_fields = set(order) - _TRADE_RESULT_FIELDS
        trade_fields = set(trade) - _TRADE_RESULT_FIELDS
        if trade_fields != order_fields or any(trade[field] != order[field] for field in order_fields):
            raise _ForwardLedgerIntegrityError(f"{day.get('strategy')} trade differs from its frozen order")
        seen.add(trade_id)
    if seen != set(by_id):
        raise _ForwardLedgerIntegrityError(f"{day.get('strategy')} trades do not match its frozen orders")


def _opening_state(balance: dict) -> tuple[int, dict]:
    if not isinstance(balance, dict) or type(balance.get("cash_krw")) is not int:
        raise _ForwardLedgerIntegrityError("opening balance has invalid cash")
    positions = balance.get("positions")
    if not isinstance(positions, list):
        raise _ForwardLedgerIntegrityError("opening balance has invalid positions")
    state = {}
    for position in positions:
        code = position.get("stock_code") if isinstance(position, dict) else None
        if not isinstance(code, str) or code in state:
            raise _ForwardLedgerIntegrityError("opening balance has an invalid position identity")
        required = {"quantity", "cost_basis_krw", "entry_date"}
        if not required.issubset(position):
            raise _ForwardLedgerIntegrityError("opening balance has incomplete position continuity fields")
        state[code] = {field: position[field] for field in ("quantity", "cost_basis_krw", "entry_date")}
    return balance["cash_krw"], state


def _validate_strategy_day(day: dict, previous: dict | None) -> None:
    strategy = day["strategy"]
    _validate_frozen_orders(day)
    actual = _opening_state(day.get("opening_balance"))
    if previous is None:
        expected = INITIAL_CASH_KRW, {}
    else:
        if previous["reconciliation"]["status"] != "RECONCILED" or previous["balance"] is None:
            raise _ForwardLedgerIntegrityError(
                f"{strategy} opening balance follows an unconfirmed prior balance on {previous['date']}"
            )
        expected = _opening_state(previous["balance"])
    if actual != expected:
        basis = "initial capital" if previous is None else f"confirmed balance on {previous['date']}"
        raise _ForwardLedgerIntegrityError(
            f"{strategy} opening balance on {day['date']} differs from {basis}"
        )


def _validate_strategy_history(book: dict, strategy: str) -> None:
    days = sorted(
        (day for day in book["days"] if day["strategy"] == strategy),
        key=lambda day: day["date"],
    )
    previous = None
    for day in days:
        _validate_strategy_day(day, previous)
        previous = day


def _input_missing_strategies(book: dict, business_date: str) -> list[str]:
    missing = []
    for strategy in STRATEGIES:
        day = _strategy_day(book, strategy, business_date)
        if day is not None and "INPUT_MISSING" in (day["entry_review"], day["holdings_review"]):
            missing.append(strategy)
    return missing


def _account_id(strategy: str, environment: str) -> str:
    owner = "unconfigured_operator" if environment == "MING_LOCAL_FORWARD" else "unconfigured_development"
    return f"quality20-{owner}" if strategy == "A" else f"weekly-rev5-{owner}"


def _empty_book(source: dict, *, test: bool, environment: str) -> dict:
    business_date = _date(source["date"])
    _ensure_first_session(source, business_date)
    sessions = _viewer_sessions(source)
    _require(any(session["date"] == business_date.isoformat() for session in sessions), "verified start session is missing")
    return {
        "schema_version": 1,
        "mode": "FORWARD_PAPER",
        "capital_model": "independent",
        "accounts": {
            strategy: {"id": _account_id(strategy, environment), "initial_cash_krw": INITIAL_CASH_KRW}
            for strategy in STRATEGIES
        },
        "calendar_through": _viewer_calendar_through(source),
        "sessions": sessions,
        "days": [],
        _METADATA_KEY: {
            "producer": PRODUCER_NAME,
            "schema_version": ROOT_SCHEMA_VERSION,
            "environment": "TEST_FIXTURE" if test else environment,
        },
    }


def _viewer_calendar_through(source: dict) -> str | None:
    return min(_date(source["calendar_through"]), PAPER_END).isoformat()


def _viewer_sessions(source: dict) -> list[dict]:
    return [
        session for session in source["sessions"]
        if PAPER_START <= _date(session["date"]) <= PAPER_END
    ]


def _load_book(path: Path, *, test: bool, environment: str) -> dict:
    if not path.is_file():
        raise FileNotFoundError("forward ledger has not been initialized")
    book = _read_json(path)
    metadata = book.get(_METADATA_KEY)
    expected_environment = "TEST_FIXTURE" if test else environment
    if (
        not isinstance(metadata, dict)
        or metadata.get("producer") != PRODUCER_NAME
        or metadata.get("schema_version") != ROOT_SCHEMA_VERSION
        or metadata.get("environment") != expected_environment
    ):
        raise ValueError("ledger is not owned by this A/B forward writer or is from another environment")
    view = load_paper_ledger_view(path, allow_test=test)
    if view["state"] != "ready":
        raise ValueError(f"existing forward ledger is not valid V1 JSON: {view['state']}")
    for strategy in STRATEGIES:
        if book["accounts"][strategy]["id"] != _account_id(strategy, environment):
            raise _ForwardLedgerIntegrityError(f"{strategy} account belongs to another environment")
        if book["accounts"][strategy]["initial_cash_krw"] != INITIAL_CASH_KRW:
            raise _ForwardLedgerIntegrityError(f"{strategy} initial cash differs from the frozen paper contract")
        _validate_strategy_history(book, strategy)
    return book


def _validate_source(source: dict, *, allow_test: bool, environment: str) -> bool:
    test = source["test"] is True
    if test and not allow_test:
        raise ValueError("TEST_FIXTURE inputs are accepted only by isolated Python tests")
    if not test and allow_test:
        raise ValueError("allow_test=True requires an explicitly marked TEST_FIXTURE manifest")
    if not source["available_markets"]:
        raise ValueError("no verified KRX daily archive is available for this phase")
    if not test and environment == "MING_LOCAL_FORWARD" and source.get("environment") != environment:
        raise ValueError("MING evidence environment is missing or mismatched")
    return test


def _extend_calendar(book: dict, source: dict) -> None:
    existing = {item["date"]: item for item in book["sessions"]}
    for incoming in _viewer_sessions(source):
        previous = existing.get(incoming["date"])
        if previous is not None and previous != incoming:
            raise ValueError(f"verified calendar differs from the existing ledger on {incoming['date']}")
        existing[incoming["date"]] = incoming
    book["sessions"] = [existing[key] for key in sorted(existing)]
    previous_through = _date(book["calendar_through"]) if book["calendar_through"] is not None else None
    incoming_through = _date(_viewer_calendar_through(source))
    if previous_through is not None and incoming_through < previous_through:
        raise ValueError("verified calendar coverage cannot move backwards")
    book["calendar_through"] = incoming_through.isoformat()


def _viewer_session(book: dict, business_date: str) -> dict:
    for session in book["sessions"]:
        if session["date"] == business_date:
            return session
    raise ValueError(f"the verified December calendar does not include {business_date}")


def _open_balance(book: dict, strategy: str, source: dict) -> tuple[dict | None, str | None]:
    business_date = _date(source["date"])
    session_dates = [_date(row["date"]) for row in source["sessions"]]
    previous_sessions = [session for session in session_dates if session < business_date]
    if not previous_sessions or _date(source["previous_date"]) != previous_sessions[-1]:
        return None, "the current session's immediately preceding official KRX close is missing"

    actual_days = [
        day for day in book["days"]
        if day["strategy"] == strategy and _date(day["date"]) < business_date
    ]
    if not actual_days:
        return {"cash_krw": INITIAL_CASH_KRW, "positions": []}, None

    previous = max(actual_days, key=lambda day: _date(day["date"]))
    previous_date = previous["date"]
    if previous["reconciliation"]["status"] != "RECONCILED" or previous["balance"] is None:
        return None, f"last actual decision {previous_date} has no confirmed closing balance"

    opening = deepcopy(previous["balance"])
    for position in opening["positions"]:
        mark = source.get("prior_marks", {}).get(position["stock_code"])
        if mark is None:
            position["close_price_krw"] = None
            position["close_observed_at"] = None
            position["close_source_ref"] = None
        else:
            position["close_price_krw"] = mark["price_krw"]
            position["close_observed_at"] = mark["observed_at"]
            position["close_source_ref"] = mark["source_ref"]
            position["market"] = mark["market"]
    return opening, previous_date


def _required_markets(strategy: str) -> set[str]:
    return set(MARKETS) if strategy == "A" else {"KOSPI"}


def _source_refs(source: dict, markets: set[str]) -> list[str]:
    return sorted({
        reference
        for market in markets
        for reference in source["market_refs"].get(market, [])
    })


def _basis(strategy: str, entry_review: str, source: dict, opening_day: dict | None) -> dict | None:
    if entry_review == "REVIEWED":
        refs = _source_refs(source, _required_markets(strategy))
        if not refs:
            return None
        return {"date": source["previous_date"], "source": "KRX", "refs": refs, "bar_count": 21}
    refs = _source_refs(source, _required_markets(strategy) & source["available_markets"])
    if not refs:
        return None
    return {"date": source["previous_date"], "source": "KRX", "refs": refs, "bar_count": 0}


def _entry_candidates(strategy: str, source: dict) -> list[dict]:
    markets = _required_markets(strategy)
    available = source["available_markets"]
    entry_ready = source["entry_ready_markets"]
    if not markets <= available or not markets <= entry_ready:
        raise ValueError("verified market and 21-session history are required for this entry review")
    return rank_entries(strategy, source["market_rows"], source["histories"], source["eligible_codes"])


def _entry_review(strategy: str, session: dict, source: dict, opening: dict) -> tuple[str, str, list[dict]]:
    if strategy == "B" and not session["first_session_of_week"]:
        return "NOT_SCHEDULED", "ISO 주 첫 실제 거래일이 아니어서 신규 진입을 검토하지 않습니다.", []
    required = _required_markets(strategy)
    for market in sorted(required):
        if market not in source["available_markets"]:
            reason = source["market_errors"].get(market, "검증된 당일 전일 KRX 자료가 없습니다.")
            return "INPUT_MISSING", f"{market} 입력을 확인할 수 없습니다: {reason}", []
        if market not in source["entry_ready_markets"]:
            reason = source["market_errors"].get(market, "연속 21봉 입력을 확인할 수 없습니다.")
            return "INPUT_MISSING", f"{market}의 연속 21봉을 확인할 수 없습니다: {reason}", []
    entry_checks = source.get("entry_checks")
    if not isinstance(entry_checks, dict) or strategy not in entry_checks:
        return "INPUT_MISSING", "전략 입력 완전성 검사 결과가 없습니다.", []
    reason = entry_checks[strategy]
    if reason:
        return "INPUT_MISSING", str(reason), []
    if any(position["close_price_krw"] is None for position in opening["positions"]):
        return "INPUT_MISSING", "직전 장후 포지션 평가가 불가해 신규 예약 수량을 정할 수 없습니다.", []
    try:
        ranked = _entry_candidates(strategy, source)
    except (KeyError, TypeError, ValueError) as exc:
        return "INPUT_MISSING", f"후보·예약 검증 실패: {exc}", []
    return "REVIEWED", "동결 규칙과 저장된 직전 KRX 자료로 검토했습니다.", ranked


def _exit_orders(strategy: str, opening: dict, source: dict) -> tuple[list[dict], str | None]:
    dates = [_date(row["date"]) for row in source["sessions"]]
    index_by_date = {value.isoformat(): index for index, value in enumerate(dates)}
    today_index = index_by_date[source["date"]]
    orders = []
    for position in opening["positions"]:
        entry_date = position.get("entry_date")
        if entry_date not in index_by_date:
            return [], f"{position['stock_code']} has no saved entry-session date"
        held_sessions = today_index - index_by_date[entry_date]
        if held_sessions < STRATEGY_HOLD_SESSIONS[strategy]:
            continue
        quantity = position["quantity"]
        mark = position["close_price_krw"]
        orders.append({
            "id": f"{strategy}:{source['date']}:EXIT:{position['stock_code']}",
            "stock_code": position["stock_code"],
            "stock_name": position["stock_name"],
            "side": "EXIT",
            "signal_at": None,
            "reason": f"{STRATEGY_HOLD_SESSIONS[strategy]}개 경과 거래일의 동결 청산 검토",
            "intended_quantity": quantity,
            "intended_amount_krw": quantity * mark if mark is not None else None,
            "observed_price_krw": None,
            "observed_at": None,
            "observed_source_ref": None,
            "fill_price_krw": None,
            "fill_quantity": None,
            "status": "PENDING",
            "cost_krw": None,
            "slippage_krw": None,
            "realized_pnl_krw": None,
            "market": position.get("market"),
        })
    return orders, None


def _order_from_reservation(strategy: str, business_date: str, frozen_at: str, row: dict) -> dict:
    return {
        "id": f"{strategy}:{business_date}:ENTRY:{row['stock_code']}",
        "stock_code": row["stock_code"],
        "stock_name": row["stock_name"],
        "side": "ENTRY",
        "signal_at": frozen_at,
        "reason": row["reason"],
        "intended_quantity": row["quantity"],
        "intended_amount_krw": row["intended_amount_krw"],
        "observed_price_krw": None,
        "observed_at": None,
        "observed_source_ref": None,
        "fill_price_krw": None,
        "fill_quantity": None,
        "status": "PENDING",
        "cost_krw": None,
        "slippage_krw": None,
        "realized_pnl_krw": None,
        "limit_price_krw": row["limit_price_krw"],
        "reserved_amount_krw": row["reserved_amount_krw"],
        "market": row["market"],
    }


def _due_exit_orders(strategy: str, opening: dict, source: dict, frozen_at: str) -> tuple[list[dict], str | None]:
    orders, error = _exit_orders(strategy, opening, source)
    for row in orders:
        row["signal_at"] = frozen_at
    return orders, error


def _ensure_first_session(source: dict, business_date: date) -> None:
    preceding = [
        _date(session["date"]) for session in source["sessions"]
        if _date(session["date"]) < business_date
    ]
    if not preceding or _date(source["previous_date"]) != preceding[-1]:
        raise ValueError("the first A/B decision must use the immediately preceding official session")
    if business_date == PAPER_START and preceding[-1] != FIRST_BASIS_DATE:
        raise ValueError("the December 14 observation requires the December 11 KRX baseline")


def _make_day(strategy: str, source: dict, session: dict, opening: dict,
              previous_day: dict | None, now: datetime) -> dict:
    entry_review, entry_reason, candidates = _entry_review(strategy, session, source, opening)
    exit_orders, exit_reason = _due_exit_orders(strategy, opening, source, now.isoformat())
    if exit_reason is not None:
        raise ValueError(f"{strategy} holding review cannot be frozen: {exit_reason}")
    holdings_review = "REVIEWED" if exit_reason is None else "INPUT_MISSING"
    holdings_reason = exit_reason or (
        f"보유 상태를 확인했고 {len(exit_orders)}건의 보유기간 청산 검토를 동결했습니다."
    )
    strategy_orders: list[dict] = []
    if entry_review == "REVIEWED":
        try:
            reservations = reserve_entries(
                strategy, opening["cash_krw"], opening["positions"], candidates,
            )
        except (KeyError, TypeError, ValueError) as exc:
            entry_review = "INPUT_MISSING"
            entry_reason = f"개장 전 예약 검증 실패: {exc}"
            candidates = []
        else:
            strategy_orders.extend(
                _order_from_reservation(strategy, source["date"], now.isoformat(), row)
                for row in reservations
            )
            entry_reason = f"동결 규칙으로 후보 {len(candidates)}개를 정렬했고 진입 예약 {len(reservations)}건을 확정했습니다."
    strategy_orders.extend(exit_orders)

    basis = _basis(strategy, entry_review, source, previous_day)
    if (entry_review == "REVIEWED" or holdings_review == "REVIEWED") and basis is None:
        raise ValueError(f"{strategy} review lacks an attributable KRX input basis")
    frozen_at = now.isoformat() if basis is not None else None
    for trade in strategy_orders:
        trade["signal_at"] = frozen_at

    return {
        "date": source["date"],
        "strategy": strategy,
        "id": f"{strategy}:{source['date']}",
        "version": STRATEGIES[strategy][0],
        "entry_review": entry_review,
        "entry_reason": entry_reason,
        "holdings_review": holdings_review,
        "holdings_reason": holdings_reason,
        "frozen_at": frozen_at,
        "basis": basis,
        "reconciliation": {
            "status": "PENDING",
            "at": None,
            "source_refs": [],
            "reason": "장후 KRX 개장 관측과 잔고 대사를 기다립니다.",
        },
        "balance": None,
        "trades": strategy_orders,
        "opening_balance": deepcopy(opening),
        "frozen_orders": deepcopy(strategy_orders),
        "candidate_evidence": [
            {
                "stock_code": row["stock_code"],
                "stock_name": row["stock_name"],
                "market": row["market"],
                "rank": row["rank"],
                "turnover_krw": row["turnover_krw"],
                "reason": row["reason"],
            }
            for row in candidates
        ],
        "paper_forward_opening_day": previous_day["date"] if previous_day is not None else None,
    }


def _freeze(book: dict, source: dict, now: datetime) -> dict:
    business_date = _date(source["date"])
    if not PAPER_START <= business_date <= PAPER_END:
        raise ValueError("forward A/B observation date must be in December 2026")
    if now.date() != business_date:
        raise ValueError("the decision must be frozen on its actual trading date")
    session = _viewer_session(book, business_date.isoformat())
    opening_time = _timestamp(session["open_at"])
    if now >= opening_time:
        raise ValueError("pre-open decision freeze has closed; this date cannot be backfilled")
    if business_date == PAPER_START:
        _ensure_first_session(source, business_date)
    if not source["available_markets"]:
        raise ValueError("no verified KRX input is available; no forward book or empty decision was created")

    appended, blocked = [], {}
    for strategy in STRATEGIES:
        if _strategy_day(book, strategy, business_date.isoformat()) is not None:
            continue
        opening, predecessor = _open_balance(book, strategy, source)
        if opening is None:
            blocked[strategy] = predecessor
            continue
        prior_day = _strategy_day(book, strategy, predecessor) if predecessor is not None else None
        try:
            appended.append(_make_day(strategy, source, session, opening, prior_day, now))
        except (KeyError, TypeError, ValueError) as exc:
            blocked[strategy] = str(exc)

    if not appended:
        existing_count = sum(_strategy_day(book, strategy, business_date.isoformat()) is not None for strategy in STRATEGIES)
        input_missing = _input_missing_strategies(book, business_date.isoformat())
        if existing_count == len(STRATEGIES):
            status = (
                "INPUT_MISSING" if len(input_missing) == len(STRATEGIES)
                else "FROZEN_PARTIAL" if input_missing else "ALREADY_FROZEN"
            )
            return {
                "status": status, "date": business_date.isoformat(), "new_decisions": 0,
                "input_missing": input_missing,
            }
        if existing_count == 0:
            raise ValueError(f"neither account can be frozen: {blocked}")
        return {
            "status": "FROZEN_PARTIAL",
            "date": business_date.isoformat(),
            "new_decisions": 0,
            "blocked_strategies": blocked,
            "input_missing": input_missing,
        }
    book["days"].extend(appended)
    book["days"].sort(key=lambda day: (day["date"], day["strategy"]))
    input_missing = _input_missing_strategies(book, business_date.isoformat())
    existing_count = sum(_strategy_day(book, strategy, business_date.isoformat()) is not None for strategy in STRATEGIES)
    status = (
        "INPUT_MISSING" if existing_count == len(STRATEGIES) and len(input_missing) == len(STRATEGIES)
        else "FROZEN_PARTIAL" if blocked or input_missing or existing_count < len(STRATEGIES)
        else "FROZEN"
    )
    return {
        "status": status,
        "date": business_date.isoformat(),
        "new_decisions": len(appended),
        "orders": sum(len(day["trades"]) for day in appended),
        "blocked_strategies": blocked,
        "input_missing": input_missing,
    }


def _observed_trade(template: dict, observation: dict) -> dict:
    return {
        **template,
        "observed_price_krw": observation["open_price_krw"],
        "observed_at": observation["observed_at"],
        "observed_source_ref": observation["observed_source_ref"],
        "fill_price_krw": None,
        "fill_quantity": None,
        "status": "PENDING",
        "cost_krw": None,
        "slippage_krw": None,
        "realized_pnl_krw": None,
    }


def _pending_trades(day: dict, observations: dict) -> list[dict]:
    rows = []
    for template in day["frozen_orders"]:
        observation = observations.get(template["stock_code"])
        rows.append(_observed_trade(template, observation) if observation is not None else deepcopy(template))
    return rows


def _finish_trades(strategy: str, day: dict, observations: dict) -> list[dict]:
    opening_positions = {position["stock_code"]: position for position in day["opening_balance"]["positions"]}
    trades = []
    for template in day["frozen_orders"]:
        code = template["stock_code"]
        observation = observations[code]
        price = observation["open_price_krw"]
        is_halted = observation["status"] == "HALTED"
        trade = _observed_trade(template, observation)
        if is_halted:
            trade["status"] = "UNFILLED"
            trades.append(trade)
            continue
        if price is None or not _integer(price, 1):
            raise ValueError(f"official opening observation for {code} has no usable price")
        if template["side"] == "ENTRY":
            limit_price = template["limit_price_krw"]
            if price >= limit_price:
                trade["status"] = "UNFILLED"
            else:
                quantity = template["intended_quantity"]
                gross = price * quantity
                trade.update({
                    "status": "FILLED",
                    "fill_price_krw": price,
                    "fill_quantity": quantity,
                    "cost_krw": fee_krw(gross),
                    "slippage_krw": 0,
                })
            trades.append(trade)
            continue

        position = opening_positions.get(code)
        if position is None or position["quantity"] != template["intended_quantity"]:
            raise ValueError(f"the frozen full-position exit for {code} differs from its opening balance")
        quantity = position["quantity"]
        gross = price * quantity
        costs = fee_krw(gross)
        trade.update({
            "status": "FILLED",
            "fill_price_krw": price,
            "fill_quantity": quantity,
            "cost_krw": costs,
            "slippage_krw": 0,
            "realized_pnl_krw": gross - costs - position["cost_basis_krw"],
        })
        trades.append(trade)
    return trades


def _end_balance(strategy: str, day: dict, trades: list[dict], observations: dict) -> dict:
    opening = day["opening_balance"]
    cash = opening["cash_krw"]
    positions = {row["stock_code"]: deepcopy(row) for row in opening["positions"]}
    for trade in trades:
        if trade["status"] not in FILL_STATUSES:
            continue
        code = trade["stock_code"]
        quantity = trade["fill_quantity"]
        gross = trade["fill_price_krw"] * quantity
        if trade["side"] == "ENTRY":
            cash -= gross + trade["cost_krw"]
            observation = observations[code]
            positions[code] = {
                "stock_code": code,
                "stock_name": trade["stock_name"],
                "market": observation["market"],
                "entry_date": day["date"],
                "quantity": quantity,
                "cost_basis_krw": gross + trade["cost_krw"],
                "close_price_krw": observation["close_price_krw"],
                "close_observed_at": observation["observed_at"] if observation["close_price_krw"] is not None else None,
                "close_source_ref": observation["observed_source_ref"] if observation["close_price_krw"] is not None else None,
            }
        else:
            position = positions.get(code)
            if position is None or position["quantity"] != quantity:
                raise ValueError(f"exit fill for {code} does not match the recorded opening holding")
            cash += gross - trade["cost_krw"]
            del positions[code]

    for code, position in positions.items():
        observation = observations.get(code)
        close_price = observation["close_price_krw"] if observation is not None else None
        position["close_price_krw"] = close_price
        position["close_observed_at"] = observation["observed_at"] if observation and close_price is not None else None
        position["close_source_ref"] = observation["observed_source_ref"] if observation and close_price is not None else None

    if cash < 0:
        raise ValueError("settled trade cash would be negative")
    if len(positions) > STRATEGY_SLOTS[strategy]:
        raise ValueError("settled positions exceed the strategy slot contract")
    return {"cash_krw": cash, "positions": list(positions.values())}


def _settle_strategy(book: dict, strategy: str, day: dict, source: dict, now: datetime) -> dict:
    previous = max(
        (
            row for row in book["days"]
            if row["strategy"] == strategy and row["date"] < day["date"]
        ),
        key=lambda row: row["date"],
        default=None,
    )
    _validate_strategy_day(day, previous)
    if day["reconciliation"]["status"] == "RECONCILED":
        return {"status": "ALREADY_SETTLED", "date": day["date"], "strategy": strategy}
    session = _viewer_session(book, day["date"])
    closes_at = _timestamp(session["close_at"])
    if now < closes_at:
        raise ValueError(f"{strategy} settlement must wait until the official session close")

    opening = day["opening_balance"]
    relevant_markets = {position.get("market") for position in opening["positions"]}
    relevant_markets.update(order.get("market") for order in day["frozen_orders"] if order["side"] == "ENTRY")
    relevant_markets.discard(None)
    relevant_markets.intersection_update(MARKETS)
    if not relevant_markets:
        relevant_markets = _required_markets(strategy)
    refs = _source_refs(source, relevant_markets)
    observations = source["observations"]
    orders = day["frozen_orders"]
    missing_orders = sorted({order["stock_code"] for order in orders if order["stock_code"] not in observations})
    missing_markets = relevant_markets - source["available_markets"]
    if missing_orders or missing_markets or not refs:
        reasons = []
        if missing_markets:
            reasons.append(f"공식 {', '.join(sorted(missing_markets))} 종가 파일 누락")
        if missing_orders:
            reasons.append(f"공식 개장 관측이 없는 주문 {', '.join(missing_orders)}")
        if not refs:
            reasons.append("장후 원천 영수증 없음")
        candidate = deepcopy(day)
        candidate["trades"] = _pending_trades(day, observations)
        candidate["reconciliation"] = {
            "status": "SOURCE_MISSING",
            "at": None,
            "source_refs": refs,
            "reason": "; ".join(reasons),
        }
        if candidate == day:
            return {"status": "SOURCE_MISSING", "date": day["date"], "strategy": strategy,
                    "missing_orders": missing_orders, "updated": False}
        return {
            "status": "SOURCE_MISSING", "date": day["date"], "strategy": strategy,
            "missing_orders": missing_orders, "updated": True, "day": candidate,
        }

    trades = _finish_trades(strategy, day, observations)
    balance = _end_balance(strategy, day, trades, observations)
    audit = audit_saved_balances(opening, balance, [row for row in trades if row["status"] in FILL_STATUSES])
    if audit["state"] not in {"matched", "partial"}:
        candidate = deepcopy(day)
        candidate["trades"] = _pending_trades(day, observations)
        candidate["balance"] = None
        candidate["reconciliation"] = {
            "status": "PENDING",
            "at": None,
            "source_refs": refs,
            "reason": f"독립 저장 잔고 검산 불일치; 확정 잔고를 게시하지 않았습니다: {audit}",
        }
        return {
            "status": "RECONCILIATION_PENDING", "date": day["date"], "strategy": strategy,
            "audit": audit["state"], "updated": candidate != day, "day": candidate,
        }
    candidate = deepcopy(day)
    candidate["trades"] = trades
    candidate["balance"] = balance
    candidate["reconciliation"] = {
        "status": "RECONCILED",
        "at": now.isoformat(),
        "source_refs": refs,
        "reason": "공식 개장 관측, 가상 체결과 저장 잔고 대사가 일치합니다.",
    }
    return {"status": "RECONCILED", "date": day["date"], "strategy": strategy,
            "audit": audit["state"], "updated": candidate != day, "day": candidate}


def _persist(
    book: dict,
    path: Path,
    validation_day: date,
    *,
    test: bool,
    environment: str,
    before_replace: Callable[[], None] | None = None,
) -> None:
    metadata = book.get(_METADATA_KEY)
    expected_environment = "TEST_FIXTURE" if test else environment
    if not isinstance(metadata, dict) or metadata.get("environment") != expected_environment:
        raise ValueError("ledger environment changed before persistence")
    payload = json.dumps(book, ensure_ascii=False, sort_keys=True, indent=2, allow_nan=False) + "\n"
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary_path = None
    try:
        fd, name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
        temporary_path = Path(name)
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        validation = load_paper_ledger_view(
            temporary_path, validation_day, today=validation_day, allow_test=test,
        )
        if validation["state"] != "ready":
            raise ValueError(f"forward ledger failed V1 read-back validation: {validation['state']}")
        if validation["capital_model"] != "independent":
            raise ValueError("saved forward ledger no longer reports independent accounts")
        if before_replace is not None:
            before_replace()
        os.replace(temporary_path, path)
        temporary_path = None
    finally:
        if temporary_path is not None:
            try:
                temporary_path.unlink()
            except FileNotFoundError:
                pass


def run_forward(
    *,
    phase: str,
    input_path: Path,
    archive_dir: Path,
    ledger_path: Path,
    clock: Callable[[], datetime] = lambda: datetime.now(KST),
    allow_test: bool = False,
    environment: str = "DESK_LOCAL_FORWARD",
) -> dict:
    """The former KRX book is read-only. Only isolated TEST_FIXTURE replay may write."""
    if phase not in {"freeze", "settle"}:
        raise ValueError("phase must be freeze or settle")
    if environment not in {"DESK_LOCAL_FORWARD", "MING_LOCAL_FORWARD"}:
        raise ValueError("unsupported forward-paper environment")
    validation_only = environment == "DESK_LOCAL_FORWARD" and not allow_test
    if environment == "MING_LOCAL_FORWARD":
        raise ValueError("KRX_LEGACY_READ_ONLY")
    input_path = Path(input_path).expanduser().absolute()
    archive_dir = Path(archive_dir).expanduser().absolute()
    ledger_path = Path(ledger_path).expanduser().absolute()
    if input_path == ledger_path:
        raise ValueError("evidence manifest and forward ledger must be separate files")

    lock_path = ledger_path.with_name(f"{ledger_path.name}.lock")
    with nullcontext() if validation_only else exclusive_file_lock(lock_path):
        source_check_time = _timestamp_now(clock)
        source = load_forward_input(
            input_path, archive_dir, phase=phase, now=source_check_time, allow_test=allow_test,
            environment=environment,
        )
        test = _validate_source(source, allow_test=allow_test, environment=environment)
        if validation_only:
            raise ValueError("DESK_LOCAL_FORWARD is validation-only; KRX_LEGACY_READ_ONLY")
        now = _timestamp_now(clock)
        business_date = _date(source["date"])

        if ledger_path.exists():
            book = _load_book(ledger_path, test=test, environment=environment)
        else:
            if phase != "freeze":
                raise ValueError("settlement has no frozen A/B pre-open record and cannot be backfilled")
            book = _empty_book(source, test=test, environment=environment)

        if phase == "freeze":
            frozen = _freeze(book, source, now)
            if frozen["new_decisions"] == 0:
                return frozen
            open_at = _timestamp(_viewer_session(book, business_date.isoformat())["open_at"])

            def check_freeze_cutoff() -> None:
                if _timestamp_now(clock) >= open_at:
                    raise ValueError("the opening cutoff passed before the frozen decision could be saved")

            _persist(book, ledger_path, business_date, test=test, environment=environment,
                     before_replace=check_freeze_cutoff)
            return frozen

        if not ledger_path.is_file():
            raise ValueError("settlement requires an existing pre-open A/B ledger")
        days = {strategy: _strategy_day(book, strategy, business_date.isoformat()) for strategy in STRATEGIES}
        if not any(day is not None for day in days.values()):
            raise ValueError("settlement cannot create a missing or late pre-open A/B decision")
        results, modified = [], False
        for strategy in STRATEGIES:
            day = days[strategy]
            if day is None:
                results.append({"status": "NOT_FROZEN", "date": business_date.isoformat(), "strategy": strategy})
                continue
            try:
                result = _settle_strategy(book, strategy, day, source, now)
            except _ForwardLedgerIntegrityError:
                raise
            except (KeyError, TypeError, ValueError) as exc:
                markets = _required_markets(strategy)
                refs = _source_refs(source, markets & source["available_markets"])
                blocked_day = deepcopy(day)
                blocked_day["trades"] = _pending_trades(day, source["observations"])
                blocked_day["balance"] = None
                blocked_day["reconciliation"] = {
                    "status": "PENDING",
                    "at": None,
                    "source_refs": refs,
                    "reason": f"장후 잔고 검산을 완료하지 못했습니다: {exc}",
                }
                result = {
                    "status": "RECONCILIATION_PENDING", "date": day["date"],
                    "strategy": strategy, "updated": blocked_day != day, "day": blocked_day,
                }
            results.append({key: value for key, value in result.items() if key != "day"})
            if result.get("updated") and result.get("day") is not None:
                index = book["days"].index(day)
                book["days"][index] = result["day"]
                modified = True
        if modified:
            _persist(book, ledger_path, business_date, test=test, environment=environment)
        if not modified and all(
            day is not None and day["reconciliation"]["status"] == "RECONCILED"
            for day in days.values()
        ):
            return {"status": "ALREADY_SETTLED", "date": business_date.isoformat(), "strategies": len(STRATEGIES)}
        states = {result["status"] for result in results}
        if states <= {"RECONCILED", "ALREADY_SETTLED"}:
            status = "SETTLED"
        elif states & {"RECONCILED", "ALREADY_SETTLED"}:
            status = "SETTLED_PARTIAL"
        elif "SOURCE_MISSING" in states:
            status = "SOURCE_MISSING"
        else:
            status = "RECONCILIATION_PENDING"
        return {"status": status, "date": business_date.isoformat(), "strategies": results}

"""Read and project the separate December 2026 A/B forward-paper export."""

from __future__ import annotations

import json
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from stock_monitor.paper_ledger_audit import audit_saved_balances


PAPER_START = date(2026, 12, 14)
PAPER_END = date(2026, 12, 31)
FIRST_BASIS_DATE = date(2026, 12, 11)
STRATEGIES = {"A": ("quality20-v1", 2), "B": ("weekly-rev5-v1", 4)}
KST = timezone(timedelta(hours=9))
FILL_STATUSES = {"FILLED", "PARTIAL"}
TRADE_STATUSES = FILL_STATUSES | {"UNFILLED", "CANCELED", "PENDING", "SIGNAL_ONLY"}


def _date(value: str) -> date:
    result = date.fromisoformat(value)
    if result.isoformat() != value:
        raise ValueError("expected ISO date")
    return result


def _timestamp(value: str) -> datetime:
    result = datetime.fromisoformat(value[:-1] + "+00:00" if value.endswith("Z") else value)
    if result.utcoffset() is None:
        raise ValueError("expected timestamp with offset")
    return result.astimezone(KST)


def _integer(value: object, minimum: int | None = None) -> bool:
    return type(value) is int and (minimum is None or value >= minimum)


def _text(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _refs(values: object) -> bool:
    return isinstance(values, list) and bool(values) and all(map(_text, values))


def _unique_id(value: object, seen: set[str]) -> None:
    if not _text(value) or value in seen:
        raise ValueError("invalid or repeated ledger identifier")
    seen.add(value)


def _validated_sessions(raw: dict) -> tuple[date | None, dict[date, dict]]:
    through = _date(raw["calendar_through"]) if raw["calendar_through"] is not None else None
    if not isinstance(raw["sessions"], list) or (through is not None and not PAPER_START <= through <= PAPER_END):
        raise ValueError("invalid calendar coverage")

    sessions = {}
    for session in raw["sessions"]:
        session_date = _date(session["date"])
        opened, closed = _timestamp(session["open_at"]), _timestamp(session["close_at"])
        if (
            through is None or not PAPER_START <= session_date <= through or session_date in sessions
            or not opened.date() == closed.date() == session_date or opened >= closed
            or not _text(session["calendar_ref"])
            or type(session["first_session_of_week"]) is not bool
        ):
            raise ValueError("invalid calendar session")
        sessions[session_date] = session

    sessions = dict(sorted(sessions.items()))
    previous_week = None
    for session_date, session in sessions.items():
        week = session_date.isocalendar()[:2]
        if session["first_session_of_week"] != (week != previous_week):
            raise ValueError("invalid weekly first-session flag")
        previous_week = week
    return through, sessions


def _validate_position(position: dict, closed: datetime, reconciled: datetime) -> None:
    if not _integer(position["quantity"], 1) or not _integer(position["cost_basis_krw"], 0):
        raise ValueError("invalid position quantity or basis")
    price = position["close_price_krw"]
    if price is None:
        if position.get("close_observed_at") is not None or position.get("close_source_ref") is not None:
            raise ValueError("unavailable close has observation data")
    elif (
        not _integer(price, 1) or not _text(position["close_source_ref"])
        or not closed <= _timestamp(position["close_observed_at"]) <= reconciled
    ):
        raise ValueError("position close lacks reconciliation evidence")


def _validate_reconciliation(day: dict, closed: datetime, max_slots: int) -> datetime | None:
    reconciliation = day["reconciliation"]
    balance = day["balance"]
    if reconciliation["status"] in ("PENDING", "SOURCE_MISSING"):
        if balance is not None:
            raise ValueError("balance published before reconciliation")
        return None
    if reconciliation["status"] != "RECONCILED" or not _refs(reconciliation["source_refs"]):
        raise ValueError("invalid reconciliation state or evidence")
    reconciled = _timestamp(reconciliation["at"])
    if reconciled < closed or not _integer(balance["cash_krw"], 0):
        raise ValueError("invalid post-close reconciliation")
    positions = balance["positions"]
    if not isinstance(positions, list) or len(positions) > max_slots:
        raise ValueError("invalid positions")
    seen = set()
    for position in positions:
        _unique_id(position["stock_code"], seen)
        _validate_position(position, closed, reconciled)
    return reconciled


def _validate_trade(
    trade: dict, day: dict, opened: datetime, frozen: datetime | None, reconciled: datetime | None,
) -> None:
    status, side = trade["status"], trade["side"]
    if status not in TRADE_STATUSES or side not in ("ENTRY", "EXIT") or not _text(trade["stock_code"]):
        raise ValueError("invalid order identity or status")
    review = day["entry_review"] if side == "ENTRY" else day["holdings_review"]
    if frozen is None or review != "REVIEWED" or _timestamp(trade["signal_at"]) > frozen:
        raise ValueError("missing timely decision for trade")

    observed_price = trade.get("observed_price_krw")
    observed_at = trade.get("observed_at")
    if observed_price is not None and not _integer(observed_price, 1):
        raise ValueError("invalid observed price")
    if observed_at is not None:
        observed = _timestamp(observed_at)
        if observed < opened or (reconciled is not None and observed > reconciled):
            raise ValueError("observation outside the recorded window")
    if status == "UNFILLED" or status in FILL_STATUSES or observed_price is not None:
        if not observed_at or not _text(trade.get("observed_source_ref")):
            raise ValueError("official opening evidence required")

    intended_quantity = trade.get("intended_quantity")
    intended_amount = trade.get("intended_amount_krw")
    if intended_amount is not None and not _integer(intended_amount, 0):
        raise ValueError("invalid order amount")
    if (status != "SIGNAL_ONLY" or intended_quantity is not None) and not _integer(intended_quantity, 1):
        raise ValueError("invalid order quantity")
    if status == "PENDING" and reconciled is not None:
        raise ValueError("reconciled day still has a pending order")
    if status == "UNFILLED" and reconciled is None:
        raise ValueError("unfilled order requires official reconciliation")

    fill_fields = ("fill_price_krw", "fill_quantity", "cost_krw", "slippage_krw", "realized_pnl_krw")
    if status not in FILL_STATUSES:
        if any(trade.get(field) is not None for field in fill_fields):
            raise ValueError("unexpected fill data")
        return

    fill_price, quantity, cost, slippage, realized = (trade.get(field) for field in fill_fields)
    if (
        observed_price is None or not _integer(fill_price, 1) or not _integer(quantity, 1)
        or quantity > intended_quantity or (quantity == intended_quantity) != (status == "FILLED")
        or not _integer(cost, 0) or (slippage is not None and not _integer(slippage))
        or (side == "EXIT" and not _integer(realized)) or (side == "ENTRY" and realized is not None)
    ):
        raise ValueError("invalid fill data")


def _validate_day(day: dict, session: dict, prior_date: date, seen_trades: set[str]) -> None:
    strategy = day["strategy"]
    version, max_slots = STRATEGIES[strategy]
    entry, holdings = day["entry_review"], day["holdings_review"]
    if (
        day["version"] != version or entry not in {"REVIEWED", "INPUT_MISSING", "NOT_SCHEDULED"}
        or holdings not in {"REVIEWED", "INPUT_MISSING"}
        or (entry == "NOT_SCHEDULED") != (strategy == "B" and not session["first_session_of_week"])
    ):
        raise ValueError("review does not match the stored session and strategy version")

    opened, closed = _timestamp(session["open_at"]), _timestamp(session["close_at"])
    frozen = _timestamp(day["frozen_at"]) if day["frozen_at"] is not None else None
    basis = day["basis"]
    if frozen is not None and (frozen.date() != opened.date() or frozen >= opened):
        raise ValueError("late or wrong-date decision freeze")
    if "REVIEWED" in (entry, holdings) and (frozen is None or basis is None):
        raise ValueError("review lacks a pre-open freeze or price basis")
    if basis is not None:
        basis_date = _date(basis["date"])
        if (
            basis_date >= opened.date() or basis["source"] != "KRX" or not _refs(basis["refs"])
            or not _integer(basis["bar_count"], 21 if entry == "REVIEWED" else 0)
            or (entry == "REVIEWED" and basis_date != prior_date)
        ):
            raise ValueError("invalid KRX basis")

    reconciled = _validate_reconciliation(day, closed, max_slots)
    if not isinstance(day["trades"], list):
        raise ValueError("invalid trade list")
    for trade in day["trades"]:
        _unique_id(trade["id"], seen_trades)
        _validate_trade(trade, day, opened, frozen, reconciled)


def _validated_days(raw: dict, sessions: dict[date, dict]) -> dict[tuple[date, str], dict]:
    if not isinstance(raw["days"], list):
        raise ValueError("invalid day list")
    days, seen_days, seen_trades = {}, set(), set()
    prior_dates = dict(zip(sessions, (FIRST_BASIS_DATE, *sessions)))
    for day in raw["days"]:
        _unique_id(day["id"], seen_days)
        day_date = _date(day["date"])
        key = day_date, day["strategy"]
        if key in days:
            raise ValueError("repeated strategy day")
        _validate_day(day, sessions[day_date], prior_dates[day_date], seen_trades)
        days[key] = day
    return days


def _balances(day: dict | None) -> tuple[int | None, int | None, int | None, int | None, int | None]:
    if day is None or day["balance"] is None:
        return None, None, None, None, None
    balance = day["balance"]
    cash, positions = balance["cash_krw"], balance["positions"]
    if any(position["close_price_krw"] is None for position in positions):
        return cash, None, None, None, len(positions)
    value = sum(position["quantity"] * position["close_price_krw"] for position in positions)
    basis = sum(position["cost_basis_krw"] for position in positions)
    return cash, value, cash + value, value - basis, len(positions)


def _day_status(day: dict | None, *, has_session: bool, covered: bool, future: bool, equity: int | None) -> str:
    if not has_session:
        return "market_closed" if covered else "future" if future else "no_calendar"
    if future:
        return "future"
    if day is None:
        return "decision_missing"
    status = day["reconciliation"]["status"]
    if status != "RECONCILED":
        return "awaiting" if status == "PENDING" else "source_missing"
    if equity is None:
        return "valuation_missing"
    if "INPUT_MISSING" in (day["entry_review"], day["holdings_review"]):
        return "decision_missing"
    return "reconciled" if day["trades"] else "no_trades"


def _strategy_summary(
    account: dict | None, strategy: str, selected: date, today: date, through: date | None,
    sessions: dict[date, dict], days: dict[tuple[date, str], dict], chart: list[dict],
) -> dict:
    version, max_slots = STRATEGIES[strategy]
    initial_cash = account["initial_cash_krw"] if account else None
    day = days.get((selected, strategy)) if selected <= today else None
    status = _day_status(
        day, has_session=selected in sessions, covered=through is not None and selected <= through,
        future=selected > today, equity=_balances(day)[2],
    )
    elapsed = [session for session in sessions if session <= min(selected, today)]
    balance_day = days.get((elapsed[-1], strategy)) if status == "market_closed" and elapsed and selected <= today else day
    cash, holdings, equity, unrealized, used_slots = _balances(balance_day)
    history = [days[session, strategy] for session in elapsed if (session, strategy) in days]
    fills = [trade for item in history for trade in item["trades"] if trade["status"] in FILL_STATUSES]
    has_counts = bool(fills) or any(item["reconciliation"]["status"] == "RECONCILED" for item in history)
    entries = sum(trade["side"] == "ENTRY" for trade in fills) if has_counts else None
    exits = sum(trade["side"] == "EXIT" for trade in fills) if has_counts else None
    realized = sum(trade["realized_pnl_krw"] for trade in fills if trade["side"] == "EXIT") if has_counts else None
    series = [point[strategy] for point in chart if point["date"] <= selected.isoformat()]
    coverage = bool(series) and through is not None and selected <= min(through, today) and None not in series
    mdd = None
    if coverage and initial_cash is not None:
        peak, mdd = initial_cash, 0.0
        for value in series:
            peak = max(peak, value)
            mdd = min(mdd, (value - peak) / peak * 100)

    return {
        "version": version, "max_slots": max_slots,
        "account_id": account["id"] if account else None, "initial_cash_krw": initial_cash,
        "cash_krw": cash, "holdings_value_krw": holdings, "total_equity_krw": equity,
        "unrealized_pnl_krw": unrealized, "realized_pnl_krw": realized,
        "return_pct": (equity - initial_cash) / initial_cash * 100 if equity is not None else None,
        "mdd_pct": mdd, "entry_count": entries, "exit_count": exits, "used_slots": used_slots,
        "balance_date": balance_day["date"] if cash is not None else None,
        "recent_date": history[-1]["date"] if history else None, "coverage_complete": coverage,
        "day_status": status, "day": day,
    }


def _saved_trades(days: dict[tuple[date, str], dict], through: date) -> list[dict]:
    trades = [
        {**trade, "date": business_date.isoformat(), "strategy": strategy, "day_id": day["id"]}
        for (business_date, strategy), day in days.items() if business_date <= through
        for trade in day["trades"]
    ]
    return sorted(trades, key=lambda trade: (trade["date"], _timestamp(trade["signal_at"]),
                                             trade["strategy"], trade["id"]))


def _audit_skip(reason: str, basis_date: date | None = None) -> dict:
    return {"state": "unavailable", "reason": reason, "basis_date": basis_date.isoformat() if basis_date else None}


def _session_audit(day: dict | None, opening: dict | None, basis_date: date | None) -> dict:
    if day is None:
        return _audit_skip("day_missing")
    status = day["reconciliation"]["status"]
    if status != "RECONCILED":
        return _audit_skip(status)
    if "INPUT_MISSING" in (day["entry_review"], day["holdings_review"]):
        return _audit_skip("review_missing")
    if opening is None:
        return _audit_skip("opening_balance_missing", basis_date)
    fills = [trade for trade in day["trades"] if trade["status"] in FILL_STATUSES]
    return audit_saved_balances(opening, day["balance"], fills) | {
        "balance_date": day["date"], "basis_date": basis_date.isoformat() if basis_date else None,
    }


def _ledger_audits(
    strategy: str, account: dict | None, selected: date, today: date, through: date | None,
    sessions: dict[date, dict], days: dict[tuple[date, str], dict], month_trades: list[dict],
) -> tuple[dict, dict]:
    cutoff = min(today, PAPER_END)
    month = {"as_of": cutoff.isoformat(), "month_ended": today >= PAPER_END}
    if account is None:
        unavailable = _audit_skip("ledger_unavailable")
        return unavailable, month | unavailable

    initial = {"cash_krw": account["initial_cash_krw"], "positions": []}
    opening, basis_date = initial, None
    audits = {}
    for session_date in sessions:
        if session_date > cutoff:
            break
        day = days.get((session_date, strategy))
        audits[session_date] = _session_audit(day, opening, basis_date)
        opening = day["balance"] if day else None
        basis_date = session_date

    if selected in audits:
        day_audit = audits[selected]
    elif selected > today:
        day_audit = _audit_skip("future")
    elif through is None or selected > through:
        day_audit = _audit_skip("calendar_missing")
    else:
        day_audit = _audit_skip("market_closed")

    if cutoff < PAPER_START:
        return day_audit, month | _audit_skip("future")
    if through is None or through < cutoff:
        return day_audit, month | _audit_skip("calendar_missing", through)
    if not audits:
        return day_audit, month | _audit_skip("no_sessions")
    for session_date, audit in audits.items():
        if audit["state"] == "unavailable":
            return day_audit, month | _audit_skip(audit["reason"], session_date)

    last_date = next(reversed(audits))
    fills = [trade for trade in month_trades if trade["strategy"] == strategy and trade["status"] in FILL_STATUSES]
    month |= audit_saved_balances(initial, days[last_date, strategy]["balance"], fills)
    difference_dates = [session.isoformat() for session, audit in audits.items() if audit["state"] == "difference"]
    if difference_dates:
        month["state"] = "difference"
    return day_audit, month | {
        "balance_date": last_date.isoformat(),
        "session_count": len(audits),
        "difference_dates": difference_dates,
    }


def _month_coverage(
    today: date, through: date | None, sessions: dict[date, dict], days: dict[tuple[date, str], dict],
) -> list[dict]:
    coverage = []
    for offset in range((PAPER_END - PAPER_START).days + 1):
        business_date = PAPER_START + timedelta(days=offset)
        row = {"date": business_date.isoformat()}
        for strategy in STRATEGIES:
            day = days.get((business_date, strategy)) if business_date <= today else None
            row[strategy] = {
                "status": _day_status(
                    day, has_session=business_date in sessions, covered=through is not None and business_date <= through,
                    future=business_date > today, equity=_balances(day)[2],
                ),
                "record_count": len(day["trades"]) if day is not None else None,
            }
        coverage.append(row)
    return coverage


def load_paper_ledger_view(
    ledger_path: Path | None, selected_date: date | None = None, *,
    today: date | None = None, allow_test: bool = False,
) -> dict:
    """Open one export once; no bootstrap, engine imports, storage writes or fallback prices."""
    today = today or datetime.now(KST).date()
    accounts, sessions, days = {}, {}, {}
    state, excluded_mode, through = "unconfigured", None, None
    if ledger_path is not None:
        try:
            with ledger_path.open(encoding="utf-8-sig") as stream:
                raw = json.load(stream)
            mode = raw["mode"]
            producer = raw.get("_paper_forward_ab")
            is_fixture = isinstance(producer, dict) and producer.get("environment") == "TEST_FIXTURE"
            if is_fixture and not allow_test:
                state, excluded_mode = "excluded", "TEST_FIXTURE"
            elif mode in ("BACKTEST", "AFTERNOON_TRIAL"):
                state, excluded_mode = "excluded", mode
            else:
                if mode != "FORWARD_PAPER" or type(raw["schema_version"]) is not int or raw["schema_version"] != 1:
                    raise ValueError("unsupported paper ledger schema or mode")
                if raw["capital_model"] != "independent" or raw["accounts"].keys() != STRATEGIES.keys():
                    raise ValueError("expected two separate accounts")
                seen_accounts = set()
                for account in raw["accounts"].values():
                    _unique_id(account["id"], seen_accounts)
                    if not _integer(account["initial_cash_krw"], 1):
                        raise ValueError("invalid starting cash")
                through, sessions = _validated_sessions(raw)
                days = _validated_days(raw, sessions)
                accounts, state = raw["accounts"], "ready"
        except FileNotFoundError:
            state = "missing"
        except (AttributeError, KeyError, OSError, OverflowError, TypeError, ValueError):
            state, through, sessions = "invalid", None, {}

    chart = []
    for session in sessions:
        if session > today:
            break
        point = {"date": session.isoformat()}
        for key in STRATEGIES:
            day = days.get((session, key))
            equity = _balances(day)[2]
            status = _day_status(day, has_session=True, covered=True, future=False, equity=equity)
            point[key] = equity if status in ("reconciled", "no_trades") else None
            point[f"{key}_status"] = status
        chart.append(point)
    selected = selected_date or (_date(chart[-1]["date"]) if chart else PAPER_START)
    strategies = {
        key: _strategy_summary(accounts.get(key), key, selected, today, through, sessions, days, chart)
        for key in STRATEGIES
    }
    month_trades = _saved_trades(days, today)
    trades = [trade for trade in month_trades if trade["date"] == selected.isoformat()]
    day_audits, month_audits = {}, {}
    for strategy in STRATEGIES:
        day_audits[strategy], month_audits[strategy] = _ledger_audits(
            strategy, accounts.get(strategy), selected, today, through, sessions, days, month_trades,
        )
    return {
        "state": state, "excluded_mode": excluded_mode, "selected_date": selected.isoformat(),
        "capital_model": "independent" if accounts else None,
        "calendar_through": through.isoformat() if through is not None else None,
        "selected_session": sessions.get(selected), "sessions": list(sessions.values()),
        "chart": chart, "strategies": strategies, "trades": trades,
        "month_trades": month_trades, "month_coverage": _month_coverage(today, through, sessions, days),
        "day_audits": day_audits, "month_audits": month_audits,
    }

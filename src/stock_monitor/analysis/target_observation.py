from __future__ import annotations

from datetime import date, datetime, timedelta
import math
import re
from typing import Any
from zoneinfo import ZoneInfo

from stock_monitor.business_day import is_business_day
from stock_monitor.config import DEFAULT_MARKET_HOLIDAYS, DEFAULT_MARKET_HOLIDAY_COVERAGE_YEARS


KST = ZoneInfo("Asia/Seoul")
_OFFSET_TIMESTAMP = re.compile(
    r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})"
)


def target_window_end(report_business_date: str, horizon_days: int) -> str | None:
    start = _parse_date(report_business_date)
    if (
        start is None
        or isinstance(horizon_days, bool)
        or not isinstance(horizon_days, int)
        or horizon_days < 0
        or start.year not in DEFAULT_MARKET_HOLIDAY_COVERAGE_YEARS
        or not _is_market_session(start)
    ):
        return None

    current = start
    elapsed = 0
    while elapsed < horizon_days:
        current += timedelta(days=1)
        if current.year not in DEFAULT_MARKET_HOLIDAY_COVERAGE_YEARS:
            return None
        if _is_market_session(current):
            elapsed += 1
    return current.isoformat()


def evaluate_target_observation(input_value: dict[str, Any]) -> dict[str, Any]:
    mode = input_value.get("mode")
    report_date = input_value.get("report_business_date")
    horizon_days = input_value.get("horizon_days")
    outcome_until = input_value.get("outcome_observed_until")
    decision_as_of = _parse_timestamp(input_value.get("decision_as_of"))
    report_published_at = _parse_timestamp(input_value.get("report_published_at"))
    report_collected_at = _parse_timestamp(input_value.get("report_collected_at"))
    expected_end = (
        target_window_end(report_date, horizon_days)
        if isinstance(report_date, str) and isinstance(horizon_days, int) and not isinstance(horizon_days, bool)
        else None
    )
    result = {
        "schema_version": 1,
        "mode": mode,
        "report_business_date": report_date,
        "report_published_at": input_value.get("report_published_at"),
        "report_collected_at": input_value.get("report_collected_at"),
        "decision_as_of": input_value.get("decision_as_of"),
        "outcome_observed_until": outcome_until,
        "target_price": input_value.get("target_price"),
        "status": "INSUFFICIENT_DATA",
        "evidence_level": "UNKNOWN",
        "expected_end": expected_end,
        "observed_through": None,
        "observed_crossing_date": None,
        "observed_crossing_trading_days": None,
        "first_hit_date": None,
        "hit_trading_days": None,
        "missing_sessions": [],
        "suspended_sessions": [],
        "reasons": [],
    }

    reasons: list[str] = []
    report_day = _parse_date(report_date)
    target = input_value.get("target_price")
    if mode not in {"AS_OF_DECISION", "RETROSPECTIVE_OUTCOME"}:
        return _finish(result, reasons, "INVALID_MODE")
    if report_day is None or report_day.year not in DEFAULT_MARKET_HOLIDAY_COVERAGE_YEARS:
        return _finish(result, reasons, "UNSUPPORTED_CALENDAR")
    if not _is_market_session(report_day):
        return _finish(result, reasons, "INVALID_REPORT_BUSINESS_DATE")
    if (
        isinstance(target, bool)
        or not isinstance(target, (int, float))
        or (isinstance(target, float) and not math.isfinite(target))
        or target <= 0
    ):
        return _finish(result, reasons, "INVALID_TARGET_PRICE")
    if horizon_days is not None and (
        isinstance(horizon_days, bool) or not isinstance(horizon_days, int) or horizon_days < 0
    ):
        return _finish(result, reasons, "INVALID_HORIZON")
    if horizon_days is not None and expected_end is None:
        return _finish(result, reasons, "UNSUPPORTED_CALENDAR")

    if mode == "AS_OF_DECISION":
        if decision_as_of is None:
            return _finish(result, reasons, "MISSING_DECISION_AS_OF")
        if report_collected_at is None or report_collected_at > decision_as_of:
            return _finish(result, reasons, "REPORT_NOT_AVAILABLE_AS_OF")
        if report_published_at is not None and report_published_at > decision_as_of:
            return _finish(result, reasons, "REPORT_NOT_AVAILABLE_AS_OF")
        cutoff_day = decision_as_of.astimezone(KST).date()
        if cutoff_day < report_day:
            return _finish(result, reasons, "REPORT_NOT_AVAILABLE_AS_OF")
    else:
        cutoff_day = _parse_date(outcome_until)
        if cutoff_day is None:
            return _finish(result, reasons, "MISSING_OUTCOME_CUTOFF")
        if cutoff_day < report_day:
            return _finish(result, reasons, "INVALID_OUTCOME_CUTOFF")

    if cutoff_day.year not in DEFAULT_MARKET_HOLIDAY_COVERAGE_YEARS and expected_end is None:
        return _finish(result, reasons, "UNSUPPORTED_CALENDAR")
    if expected_end is not None:
        cutoff_day = min(cutoff_day, date.fromisoformat(expected_end))
    sessions = _market_sessions(report_day, cutoff_day)
    if sessions is None:
        return _finish(result, reasons, "UNSUPPORTED_CALENDAR")

    available_prices = _available_prices(input_value.get("prices"), mode, decision_as_of, cutoff_day)
    price_by_date = {bar["date"]: bar for bar in available_prices}
    if available_prices:
        result["observed_through"] = max(bar["date"] for bar in available_prices).isoformat()
    else:
        reasons.append("NO_PRICE_DATA")

    publication_verified = input_value.get("publication_time_verified") is True
    day_zero_is_post_publication = False
    day_zero_intraday_publication = False
    day_zero_ignored = False
    day_zero_unresolved = False
    if report_day in price_by_date:
        day_zero = price_by_date[report_day]
        published = report_published_at
        session_open = _parse_timestamp(day_zero["raw"].get("session_open_at"))
        session_close = _parse_timestamp(day_zero["raw"].get("session_close_at"))
        if (
            publication_verified
            and published is not None
            and published.astimezone(KST).date() == report_day
            and session_open is not None
            and session_close is not None
            and session_open.astimezone(KST).date() == report_day
            and session_close.astimezone(KST).date() == report_day
            and session_open < session_close
        ):
            if published <= session_open:
                day_zero_is_post_publication = True
            elif published >= session_close:
                day_zero_ignored = True
            else:
                day_zero_intraday_publication = True
        else:
            day_zero["intraday_publication"] = True
            reasons.append("D0_TIMING_UNKNOWN")
    elif cutoff_day >= report_day and mode == "RETROSPECTIVE_OUTCOME":
        reasons.append("MISSING_SESSIONS")

    crossing: dict[str, Any] | None = None
    provisional_crossing: dict[str, Any] | None = None
    unresolved_before_crossing = False
    considered_bars: list[dict[str, Any]] = []
    for trading_days, session in enumerate(sessions):
        session_text = session.isoformat()
        bar = price_by_date.get(session)
        if crossing is not None:
            if bar is None:
                result["missing_sessions"].append(session_text)
            elif bar["raw"].get("trading_status") == "SUSPENDED" and bar["provenance_verified"]:
                result["suspended_sessions"].append(session_text)
            continue
        if session == report_day and day_zero_ignored:
            continue
        if bar is None:
            result["missing_sessions"].append(session_text)
            if not (session == report_day and day_zero_ignored):
                unresolved_before_crossing = True
            continue
        considered_bars.append(bar)
        if bar["raw"].get("trading_status") == "SUSPENDED":
            if bar["provenance_verified"]:
                result["suspended_sessions"].append(session_text)
            else:
                result["missing_sessions"].append(session_text)
                unresolved_before_crossing = True
            continue

        high = _positive_price(bar["raw"].get("high_price"))
        close = _positive_price(bar["raw"].get("close_price"))
        if high is not None and close is not None and high < close:
            reasons.append("INVALID_HIGH_LOW_RELATIONSHIP")
            result["missing_sessions"].append(session_text)
            unresolved_before_crossing = True
            continue

        timing_unknown = session == report_day and not day_zero_is_post_publication
        if timing_unknown:
            if day_zero_intraday_publication and close is not None and close >= target:
                candidate = {
                    "date": session_text,
                    "trading_days": trading_days,
                    "provenance_verified": bar["provenance_verified"],
                }
                if candidate["provenance_verified"]:
                    crossing = candidate
                    continue
                provisional_crossing = provisional_crossing or candidate
                unresolved_before_crossing = True
                continue
            if high is not None and high < target and bar["provenance_verified"]:
                continue
            if high is not None and high >= target or close is not None and close >= target:
                day_zero_unresolved = True
                result["missing_sessions"].append(session_text)
                unresolved_before_crossing = True
            else:
                result["missing_sessions"].append(session_text)
                unresolved_before_crossing = True
            continue

        observed_value = high if high is not None else close
        if observed_value is None:
            result["missing_sessions"].append(session_text)
            unresolved_before_crossing = True
            continue
        if observed_value < target:
            if high is None:
                result["missing_sessions"].append(session_text)
                unresolved_before_crossing = True
            elif not bar["provenance_verified"]:
                unresolved_before_crossing = True
            continue

        candidate = {
            "date": session_text,
            "trading_days": trading_days,
            "provenance_verified": bar["provenance_verified"],
        }
        if candidate["provenance_verified"]:
            crossing = candidate
            continue
        provisional_crossing = provisional_crossing or candidate
        unresolved_before_crossing = True

    if day_zero_unresolved:
        reasons.append("D0_TIMING_UNKNOWN")

    if crossing is not None:
        result["evidence_level"] = "VERIFIED"
    elif considered_bars:
        result["evidence_level"] = (
            "VERIFIED" if all(bar["provenance_verified"] for bar in considered_bars) else "PROVISIONAL"
        )

    if crossing is not None:
        result["observed_crossing_date"] = crossing["date"]
        result["observed_crossing_trading_days"] = crossing["trading_days"]
        if crossing["provenance_verified"]:
            result["status"] = "HIT"
            if unresolved_before_crossing:
                reasons.append("FIRST_HIT_UNCERTAIN")
            else:
                result["first_hit_date"] = crossing["date"]
                result["hit_trading_days"] = crossing["trading_days"]
        else:
            result["evidence_level"] = "PROVISIONAL"
            reasons.append("PRICE_PROVENANCE_UNVERIFIED")
    elif provisional_crossing is not None:
        result["observed_crossing_date"] = provisional_crossing["date"]
        result["observed_crossing_trading_days"] = provisional_crossing["trading_days"]
        result["evidence_level"] = "PROVISIONAL"
        reasons.append("PRICE_PROVENANCE_UNVERIFIED")
    elif result["missing_sessions"] or day_zero_unresolved:
        reasons.append("MISSING_SESSIONS")
    elif expected_end is not None and cutoff_day >= date.fromisoformat(expected_end):
        result["status"] = "ENDED_WITHOUT_HIT"
    else:
        result["status"] = "OBSERVING"

    if result["evidence_level"] == "UNKNOWN" and result["status"] != "INSUFFICIENT_DATA":
        result["status"] = "INSUFFICIENT_DATA"
        reasons.append("PRICE_PROVENANCE_UNVERIFIED")
    if result["evidence_level"] == "PROVISIONAL" and result["status"] in {"OBSERVING", "ENDED_WITHOUT_HIT"}:
        result["status"] = "INSUFFICIENT_DATA"
        reasons.append("PRICE_PROVENANCE_UNVERIFIED")

    result["missing_sessions"] = sorted(set(result["missing_sessions"]))
    result["suspended_sessions"] = sorted(set(result["suspended_sessions"]))
    result["reasons"] = sorted(set(reasons))
    return result


def _available_prices(
    prices: Any,
    mode: str,
    decision_as_of: datetime | None,
    cutoff_day: date,
) -> list[dict[str, Any]]:
    if not isinstance(prices, list):
        return []
    result = []
    for raw in prices:
        if not isinstance(raw, dict):
            continue
        price_day = _parse_date(raw.get("price_business_date"))
        fetched_at = _parse_timestamp(raw.get("price_fetched_at"))
        if (
            price_day is None
            or price_day > cutoff_day
            or price_day.year not in DEFAULT_MARKET_HOLIDAY_COVERAGE_YEARS
            or not _is_market_session(price_day)
        ):
            continue
        if mode == "AS_OF_DECISION":
            if decision_as_of is None or fetched_at is None or fetched_at > decision_as_of:
                continue
            session_close = _parse_timestamp(raw.get("session_close_at"))
            if raw.get("finality") == "FINAL" and session_close is not None and session_close > decision_as_of:
                continue
        provenance_verified = (
            fetched_at is not None
            and raw.get("price_session") == "REGULAR"
            and raw.get("adjustment_basis") == "COMPARABLE"
            and raw.get("finality") == "FINAL"
            and _valid_session_times(raw)
        )
        result.append({
            "date": price_day,
            "raw": raw,
            "provenance_verified": provenance_verified,
        })
    result.sort(key=lambda bar: (bar["date"], _parse_timestamp(bar["raw"].get("price_fetched_at")) or datetime.min.replace(tzinfo=KST)))
    return result


def _valid_session_times(bar: dict[str, Any]) -> bool:
    session_open = _parse_timestamp(bar.get("session_open_at"))
    session_close = _parse_timestamp(bar.get("session_close_at"))
    fetched_at = _parse_timestamp(bar.get("price_fetched_at"))
    price_day = _parse_date(bar.get("price_business_date"))
    return (
        session_open is not None
        and session_close is not None
        and fetched_at is not None
        and price_day is not None
        and session_open.astimezone(KST).date() == price_day
        and session_close.astimezone(KST).date() == price_day
        and fetched_at >= session_close
        and session_open < session_close
    )


def _market_sessions(start: date, end: date) -> list[date] | None:
    if end < start:
        return None
    sessions = []
    current = start
    while current <= end:
        if current.year not in DEFAULT_MARKET_HOLIDAY_COVERAGE_YEARS:
            return None
        if _is_market_session(current):
            sessions.append(current)
        current += timedelta(days=1)
    return sessions


def _is_market_session(value: date) -> bool:
    return value.year in DEFAULT_MARKET_HOLIDAY_COVERAGE_YEARS and is_business_day(value, DEFAULT_MARKET_HOLIDAYS)


def _parse_date(value: Any) -> date | None:
    if not isinstance(value, str):
        return None
    try:
        parsed = date.fromisoformat(value)
    except ValueError:
        return None
    return parsed if parsed.isoformat() == value else None


def _parse_timestamp(value: Any) -> datetime | None:
    if not isinstance(value, str) or _OFFSET_TIMESTAMP.fullmatch(value) is None:
        return None
    if value.endswith("Z"):
        value = value[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        return None
    return parsed


def _positive_price(value: Any) -> int | float | None:
    if (
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or (isinstance(value, float) and not math.isfinite(value))
        or value <= 0
    ):
        return None
    return value


def _finish(result: dict[str, Any], reasons: list[str], reason: str) -> dict[str, Any]:
    reasons.append(reason)
    result["reasons"] = sorted(set(reasons))
    return result

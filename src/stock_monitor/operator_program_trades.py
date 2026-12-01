from __future__ import annotations

from collections.abc import Callable, Sequence
from datetime import date, datetime
from http import HTTPStatus
from zoneinfo import ZoneInfo

from stock_monitor.fetch.toss_openapi import TossProgramTradeRecord, TossProgramTradeVolume
from stock_monitor.operator_investor_rankings import InvestorRankingsUnavailable


_ERROR_STATES = {
    "toss_authentication_failed": "AUTH_ERROR",
    "toss_permission_denied": "PERMISSION_DENIED",
    "toss_rate_limited": "RATE_LIMITED",
    "toss_lookup_busy": "LOOKUP_BUSY",
    "toss_invalid_response": "INVALID_RESPONSE",
}
_SEOUL = ZoneInfo("Asia/Seoul")


def program_trade_state(
    data_state: str,
    *,
    business_date: date | None = None,
    symbol: str | None = None,
    stock_name: str | None = None,
) -> dict[str, object]:
    return {
        "source": "toss_openapi",
        "provider_operation": "getStockProgramTrades",
        "symbol": symbol,
        "stock_name": stock_name,
        "report_business_date": business_date.isoformat() if business_date else None,
        "fetched_at_kst": None,
        "market_scope": "KRX_ONLY",
        "unit": "shares",
        "provider_finality": "unknown",
        "data_state": data_state,
        "records": [],
        "aggregates": None,
        "report_day_record_state": "UNKNOWN",
    }


def lookup_program_trade_timeline(
    business_date: date,
    symbol: str,
    candidates: Sequence[dict[str, object]],
    lookup: Callable[[str, date], tuple[TossProgramTradeRecord, ...]],
) -> tuple[HTTPStatus, dict[str, object]]:
    if not candidates:
        return HTTPStatus.OK, program_trade_state("NO_CANDIDATES", business_date=business_date, symbol=symbol)
    candidate = next((item for item in candidates if item["stock_code"] == symbol), None)
    if candidate is None:
        return HTTPStatus.FORBIDDEN, program_trade_state("NOT_CANDIDATE", business_date=business_date, symbol=symbol)

    payload = program_trade_state(
        "NO_DATA", business_date=business_date, symbol=symbol, stock_name=str(candidate["stock_name"]),
    )
    try:
        records = lookup(symbol, business_date)
    except InvestorRankingsUnavailable as exc:
        payload["data_state"] = _ERROR_STATES.get(str(exc), "PROVIDER_ERROR")
        if exc.retry_after is not None:
            payload["retry_after_seconds"] = exc.retry_after
        return exc.status, payload

    payload["fetched_at_kst"] = datetime.now(_SEOUL).isoformat(timespec="seconds")
    payload["report_day_record_state"] = "MISSING"
    if not records:
        return HTTPStatus.OK, payload

    newest = records[0]
    report_day_present = newest.date == business_date
    arbitrage = sum(row.arbitrage.net_buy_volume for row in records)
    non_arbitrage = sum(row.non_arbitrage.net_buy_volume for row in records)
    payload.update(
        data_state="SUCCESS" if report_day_present else "REPORT_DAY_MISSING",
        report_day_record_state="PRESENT" if report_day_present else "MISSING",
        records=[
            {
                "date": row.date.isoformat(),
                "arbitrage": _volume_projection(row.arbitrage),
                "non_arbitrage": _volume_projection(row.non_arbitrage),
                "total_net_buy_volume": str(row.arbitrage.net_buy_volume + row.non_arbitrage.net_buy_volume),
            }
            for row in records
        ],
        aggregates={
            "record_count": len(records),
            "first_date": records[-1].date.isoformat(),
            "last_date": newest.date.isoformat(),
            "arbitrage_net_buy_volume": str(arbitrage),
            "non_arbitrage_net_buy_volume": str(non_arbitrage),
            "total_net_buy_volume": str(arbitrage + non_arbitrage),
            "report_day_net_buy_volume": (
                str(newest.arbitrage.net_buy_volume + newest.non_arbitrage.net_buy_volume)
                if report_day_present else None
            ),
        },
    )
    return HTTPStatus.OK, payload


def _volume_projection(value: TossProgramTradeVolume) -> dict[str, str]:
    return {
        "buy_volume": str(value.buy_volume),
        "sell_volume": str(value.sell_volume),
        "net_buy_volume": str(value.net_buy_volume),
    }

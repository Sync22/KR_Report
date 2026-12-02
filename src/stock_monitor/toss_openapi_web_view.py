from __future__ import annotations

import math
import threading
import time
from collections.abc import Callable
from datetime import date, datetime

from stock_monitor.fetch.toss_openapi import (
    TossAccessToken,
    TossOpenApiHttpError,
    TossOpenApiLabConfig,
    TossOpenApiNetworkError,
    TossOpenApiParseError,
    TossOpenApiSafetyError,
    TossOpenApiValidationError,
    TossReadonlyEndpoint,
    TossReadonlyResponse,
    TOSS_PRIORITY_DAILY_CANDLE_COUNTS,
    TOSS_PRIORITY_DAILY_HISTORY_PAGE_SIZE,
    fetch_toss_readonly_endpoint,
    issue_toss_access_token,
    resolve_toss_market_context_endpoint,
    resolve_toss_priority_daily_candles_endpoint,
    resolve_toss_readonly_endpoint,
    resolve_toss_priority_daily_history_endpoint,
    resolve_toss_stock_universe_endpoint,
    TOSS_KR_STOCK_UNIVERSE_MARKETS,
)

_STOCK_ALL_MIN_INTERVAL_SECONDS = 1.1
_STOCK_ALL_MARGIN_SECONDS = 0.1


def _nonnegative_rate_value(value: str | None) -> float:
    try:
        seconds = float(value) if value is not None else 0.0
    except ValueError:
        return 0.0
    return seconds if math.isfinite(seconds) and seconds >= 0 else 0.0


def _stock_all_cooldown(rate_limit: dict[str, str], *, exhausted: bool = False) -> float:
    cooldown = _STOCK_ALL_MIN_INTERVAL_SECONDS
    limit = _nonnegative_rate_value(rate_limit.get("limit"))
    if limit > 0:
        cooldown = max(cooldown, 1 / limit + _STOCK_ALL_MARGIN_SECONDS)
    if exhausted or rate_limit.get("remaining", "").strip() == "0":
        refill = _nonnegative_rate_value(rate_limit.get("reset"))
        cooldown = max(cooldown, refill + _STOCK_ALL_MARGIN_SECONDS)
    return cooldown


def _stock_universe_failure_status(error: Exception) -> str:
    if isinstance(error, TossOpenApiHttpError):
        if type(error.status_code) is int and error.status_code in {401, 403}:
            status = "AUTH_ERROR"
        elif type(error.status_code) is int and error.status_code == 429:
            status = "RATE_LIMITED"
        else:
            status = "HTTP_ERROR"
    elif isinstance(error, TossOpenApiNetworkError):
        status = "NETWORK_ERROR"
    elif isinstance(error, TossOpenApiValidationError):
        status = "VALIDATION_ERROR"
    elif isinstance(error, TossOpenApiParseError):
        status = "PARSE_ERROR"
    else:
        status = "UNKNOWN_ERROR"
    return status


def _capture_receipt_payload(payload: dict[str, object], include_receipts: bool) -> dict[str, object]:
    if include_receipts:
        return payload
    return {key: value for key, value in payload.items() if key != "_capture_receipts"}


def _project_market_investor_flow_record(record: object) -> dict[str, object] | None:
    if not isinstance(record, dict):
        return None
    projected: dict[str, object] = {
        key: record[key]
        for key in ("date", "updatedAt")
        if key in record
    }
    for investor in ("individual", "foreigner", "institution", "otherCorporation"):
        amount = record.get(investor)
        if isinstance(amount, dict):
            projected[investor] = {
                key: amount[key]
                for key in ("buyAmount", "sellAmount")
                if key in amount
            }
    return projected


def _project_market_price_changes(
    *,
    market_prices: object,
    candle_results: dict[str, object],
    reference_date: date,
) -> dict[str, dict[str, object]]:
    prices = {
        str(item.get("symbol") or "").strip(): item.get("lastPrice")
        for item in market_prices
        if isinstance(item, dict) and str(item.get("symbol") or "").strip()
    } if isinstance(market_prices, list) else {}
    changes: dict[str, dict[str, object]] = {}
    for symbol, result in candle_results.items():
        page = result if isinstance(result, dict) else {}
        candles = page.get("candles") if isinstance(page.get("candles"), list) else []
        prior = max(
            (
                item
                for item in candles
                if isinstance(item, dict)
                and isinstance(item.get("timestamp"), str)
                and item["timestamp"][:10] < reference_date.isoformat()
            ),
            key=lambda item: str(item["timestamp"]),
            default=None,
        )
        if prior is None:
            continue
        try:
            base_close = float(str(prior.get("closePrice")))
            current_price = float(str(prices.get(symbol)))
        except (TypeError, ValueError):
            continue
        if base_close <= 0:
            continue
        changes[symbol] = {
            "base_date": str(prior["timestamp"])[:10],
            "base_close": str(prior.get("closePrice")),
            "change_rate": (current_price - base_close) / base_close,
        }
    return changes


class TossPriorityQuoteProvider:
    """Read-only Toss quote cache for web-view priority candidates."""

    def __init__(
        self,
        *,
        config: TossOpenApiLabConfig,
        endpoint: TossReadonlyEndpoint | None = None,
        issue_token: Callable[..., TossAccessToken] = issue_toss_access_token,
        fetch_quotes: Callable[..., TossReadonlyResponse] = fetch_toss_readonly_endpoint,
        cache_ttl_seconds: float = 30.0,
        stale_ttl_seconds: float = 300.0,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self._config = config
        self._endpoint = endpoint or resolve_toss_readonly_endpoint("prices")
        self._issue_token = issue_token
        self._fetch_quotes = fetch_quotes
        self._cache_ttl_seconds = cache_ttl_seconds
        self._stale_ttl_seconds = stale_ttl_seconds
        self._clock = clock
        self._sleep = sleep
        self._stock_all_lock = threading.Lock()
        self._stock_all_ready_at = -math.inf
        self._token: TossAccessToken | None = None
        self._automatic_reissue_used = False
        self._token_lock = threading.Lock()
        self._cache: dict[tuple[str, tuple[str, ...], bool], tuple[float, dict[str, object]]] = {}
        self._inflight: dict[tuple[str, tuple[str, ...], bool], threading.Event] = {}
        self._cache_lock = threading.Lock()

    @property
    def configured(self) -> bool:
        return bool(self._config.live_enabled and self._config.client_id and self._config.client_secret)

    def get_quotes(
        self,
        *,
        priority_date: date,
        symbols: tuple[str, ...],
        include_investor_trading: bool = False,
        capture_receipts: bool = False,
    ) -> dict[str, object]:
        normalized_symbols = tuple(symbol.strip() for symbol in symbols if symbol.strip())
        if not self.configured:
            return self._disabled_payload(priority_date=priority_date, symbols=normalized_symbols)
        if not normalized_symbols:
            return self._empty_payload(priority_date=priority_date)

        cache_key = (priority_date.isoformat(), normalized_symbols, include_investor_trading)
        now_monotonic = self._clock()
        with self._cache_lock:
            cached = self._cache.get(cache_key)
            if cached and now_monotonic - cached[0] <= self._cache_ttl_seconds:
                return _capture_receipt_payload({**cached[1], "cache": "hit"}, capture_receipts)
            inflight = self._inflight.get(cache_key)
            if inflight is None:
                inflight = threading.Event()
                self._inflight[cache_key] = inflight
                owns_request = True
            else:
                owns_request = False

        if not owns_request:
            inflight.wait(timeout=max(self._config.timeout_seconds * 4 + 1.0, 1.0))
            with self._cache_lock:
                shared = self._cache.get(cache_key)
            if shared:
                age = self._clock() - shared[0]
                if age <= self._cache_ttl_seconds:
                    return _capture_receipt_payload({**shared[1], "cache": "shared"}, capture_receipts)
                if age <= self._stale_ttl_seconds:
                    return _capture_receipt_payload(
                        {**shared[1], "cache": "stale", "stale_reason": "upstream_unavailable"},
                        capture_receipts,
                    )
            raise RuntimeError("Toss priority quote request failed.")

        started = time.perf_counter()
        try:
            response = self._fetch_with_token_recovery(normalized_symbols)
            price_received_at = datetime.now().astimezone().isoformat(timespec="microseconds")
            investor_trading = {
                "reference_date": priority_date.isoformat(),
                "available": False,
                "items": [],
            }
            investor_received_at_by_symbol: dict[str, str] = {}
            if include_investor_trading:
                try:
                    investor_trading = self._fetch_priority_investor_trading(
                        priority_date=priority_date,
                        symbols=normalized_symbols,
                        received_at_by_symbol=investor_received_at_by_symbol,
                    )
                except RuntimeError:
                    pass
            payload: dict[str, object] = {
                "surface": "web-view-toss-priority-quotes",
                "read_only": True,
                "configured": True,
                "live_fetch": True,
                "writes_db": False,
                "sends_telegram": False,
                "registers_scheduler": False,
                "affects_ordering": False,
                "priority_date": priority_date.isoformat(),
                "symbols": list(normalized_symbols),
                "fetched_at": datetime.now().astimezone().isoformat(timespec="seconds"),
                "latency_ms": round((time.perf_counter() - started) * 1000, 1),
                "rate_limit": response.rate_limit,
                "quotes": response.result,
                "investor_trading": investor_trading,
                "_capture_receipts": {
                    "price_received_at": price_received_at,
                    "investor_received_at_by_symbol": investor_received_at_by_symbol,
                },
                "cache": "miss",
            }
            with self._cache_lock:
                self._cache[cache_key] = (self._clock(), payload)
            return _capture_receipt_payload(payload, capture_receipts)
        except RuntimeError:
            with self._cache_lock:
                stale = self._cache.get(cache_key)
            if stale and self._clock() - stale[0] <= self._stale_ttl_seconds:
                return _capture_receipt_payload(
                    {**stale[1], "cache": "stale", "stale_reason": "upstream_unavailable"},
                    capture_receipts,
                )
            raise
        finally:
            with self._cache_lock:
                event = self._inflight.pop(cache_key, None)
                if event is not None:
                    event.set()

    def _disabled_payload(self, *, priority_date: date, symbols: tuple[str, ...]) -> dict[str, object]:
        return {
            "surface": "web-view-toss-priority-quotes",
            "read_only": True,
            "configured": False,
            "live_fetch": False,
            "writes_db": False,
            "sends_telegram": False,
            "registers_scheduler": False,
            "affects_ordering": False,
            "priority_date": priority_date.isoformat(),
            "symbols": list(symbols),
            "quotes": [],
            "investor_trading": {
                "reference_date": priority_date.isoformat(),
                "available": False,
                "items": [],
            },
            "cache": "disabled",
            "reason": "not_configured",
        }

    def get_market_calendar(self, *, query_date: date) -> dict[str, object]:
        if not self.configured:
            raise RuntimeError("Toss OpenAPI is not configured for a live market-calendar check.")
        endpoint = resolve_toss_readonly_endpoint("market-calendar-kr")
        response = self._fetch_endpoint_with_token_recovery(
            endpoint=endpoint,
            params={"date": query_date.isoformat()},
        )
        return response.result if isinstance(response.result, dict) else {}

    def get_stock_universe(self) -> dict[str, object]:
        """Collect the fixed-market listing responses and their diagnostics.

        `available` means the request sequence finished without an exception.
        Empty responses and semantically invalid rows can still be available.
        The capture CLI checks completeness before saving the listing cache.
        """
        if not self.configured:
            return {
                "surface": "toss-stock-universe",
                "read_only": True,
                "configured": False,
                "live_fetch": False,
                "available": False,
                "items": [],
                "market_counts": {},
                "market_diagnostics": {
                    market: {
                        "status": "NOT_ATTEMPTED",
                        "row_count": None,
                        "http_status": None,
                    }
                    for market in TOSS_KR_STOCK_UNIVERSE_MARKETS
                },
                "rate_limit": {},
                "reason": "not_configured",
            }

        items: list[dict[str, object]] = []
        market_counts: dict[str, int] = {}
        market_diagnostics = {
            market: {
                "status": "NOT_ATTEMPTED",
                "row_count": None,
                "http_status": None,
            }
            for market in TOSS_KR_STOCK_UNIVERSE_MARKETS
        }
        rate_limit: dict[str, dict[str, str]] = {}
        available = True
        interrupted = False
        for market in TOSS_KR_STOCK_UNIVERSE_MARKETS:
            endpoint = resolve_toss_stock_universe_endpoint(market)
            try:
                response = self._fetch_endpoint_with_token_recovery(
                    endpoint=endpoint,
                    params=dict(endpoint.fixed_params),
                )
            except Exception as exc:
                http_status = (
                    exc.status_code
                    if isinstance(exc, TossOpenApiHttpError) and type(exc.status_code) is int
                    else None
                )
                market_diagnostics[market] = {
                    "status": _stock_universe_failure_status(exc),
                    "row_count": None,
                    "http_status": http_status,
                }
                available = False
                interrupted = True
                break
            if not isinstance(response.result, list):
                market_diagnostics[market] = {
                    "status": "VALIDATION_ERROR",
                    "row_count": None,
                    "http_status": None,
                }
                rate_limit[endpoint.key] = response.rate_limit
                continue
            rows = response.result
            market_counts[market] = len(rows)
            valid_rows = all(
                isinstance(row, dict)
                and all(
                    str(row.get(key) or "").strip()
                    for key in ("symbol", "name", "securityType", "isinCode")
                )
                and isinstance(row.get("isCommonShare"), bool)
                for row in rows
            )
            market_diagnostics[market] = {
                "status": (
                    "EMPTY"
                    if not rows
                    else "SUCCESS"
                    if valid_rows
                    else "VALIDATION_ERROR"
                ),
                "row_count": len(rows),
                "http_status": None,
            }
            rate_limit[endpoint.key] = response.rate_limit
            items.extend({**row, "market": market} for row in rows if isinstance(row, dict))
        return {
            "surface": "toss-stock-universe",
            "read_only": True,
            "configured": True,
            "live_fetch": True,
            "available": available,
            "checked_at": datetime.now().astimezone().isoformat(),
            "markets": list(TOSS_KR_STOCK_UNIVERSE_MARKETS),
            "market_counts": market_counts,
            "market_diagnostics": market_diagnostics,
            "items": [] if interrupted else items,
            "rate_limit": rate_limit,
        }

    def get_priority_stock_daily_candles(
        self,
        *,
        priority_symbols: tuple[str, ...],
        before: datetime,
        count: int,
    ) -> dict[str, object]:
        if not isinstance(count, int) or isinstance(count, bool) or count not in TOSS_PRIORITY_DAILY_CANDLE_COUNTS:
            raise TossOpenApiSafetyError("Priority stock chart count must be 30, 90, or 180 trading-day bars.")
        if not isinstance(before, datetime) or before.tzinfo is None or before.utcoffset() is None:
            raise TossOpenApiSafetyError("Priority stock chart before must be timezone-aware.")
        if before.microsecond:
            raise TossOpenApiSafetyError("Priority stock chart before must use second precision.")
        if not isinstance(priority_symbols, tuple) or any(not isinstance(symbol, str) for symbol in priority_symbols):
            raise TossOpenApiSafetyError("Priority stock charts require server-supplied stock symbols.")

        symbols = tuple(dict.fromkeys(symbol.strip() for symbol in priority_symbols if symbol.strip()))
        if len(symbols) > 2 or any(len(symbol) != 6 or not symbol.isdigit() for symbol in symbols):
            raise TossOpenApiSafetyError("Priority stock charts accept at most two six-digit Korean stock codes.")

        before_text = before.isoformat(timespec="seconds")
        payload: dict[str, object] = {
            "surface": "web-view-toss-priority-daily-candles",
            "read_only": True,
            "configured": self.configured,
            "live_fetch": False,
            "writes_db": False,
            "sends_telegram": False,
            "registers_scheduler": False,
            "affects_ordering": False,
            "priority_date": before.date().isoformat(),
            "before": before_text,
            "interval": "1d",
            "count": count,
            "adjusted": True,
            "symbols": list(symbols),
            "items": [],
            "rate_limit": {},
            "cache": "disabled" if not self.configured else "empty" if not symbols else "miss",
            "available": False,
        }
        if not self.configured:
            payload["reason"] = "not_configured"
            return payload
        if not symbols:
            payload["reason"] = "no_priority_symbols"
            return payload

        endpoint = resolve_toss_priority_daily_candles_endpoint()
        items: list[dict[str, object]] = []
        rate_limit: dict[str, dict[str, str]] = {}
        for symbol in symbols:
            response = self._fetch_endpoint_with_token_recovery(
                endpoint=endpoint,
                params={
                    "symbol": symbol,
                    "interval": "1d",
                    "count": str(count),
                    "before": before_text,
                    "adjusted": "true",
                },
            )
            page = response.result if isinstance(response.result, dict) else {}
            candles = page.get("candles") if isinstance(page.get("candles"), list) else []
            items.append({"symbol": symbol, "candles": candles})
            rate_limit[symbol] = response.rate_limit

        payload.update(
            {
                "live_fetch": True,
                "items": items,
                "rate_limit": rate_limit,
                "fetched_at": datetime.now().astimezone().isoformat(timespec="seconds"),
                "available": any(item["candles"] for item in items),
            }
        )
        return payload

    def get_priority_stock_daily_history(
        self,
        *,
        priority_symbols: tuple[str, ...],
        as_of: date,
    ) -> dict[str, object]:
        if not isinstance(as_of, date) or isinstance(as_of, datetime):
            raise TossOpenApiSafetyError("Priority stock history as_of must be a date.")
        if not isinstance(priority_symbols, tuple) or any(not isinstance(symbol, str) for symbol in priority_symbols):
            raise TossOpenApiSafetyError("Priority stock history requires server-supplied stock symbols.")

        symbols = tuple(dict.fromkeys(symbol.strip() for symbol in priority_symbols if symbol.strip()))
        if len(symbols) > 2 or any(len(symbol) != 6 or not symbol.isdigit() for symbol in symbols):
            raise TossOpenApiSafetyError("Priority stock history accepts at most two six-digit Korean stock codes.")

        first_before = datetime.fromisoformat(f"{as_of.isoformat()}T23:59:59+09:00")
        payload: dict[str, object] = {
            "surface": "web-view-toss-priority-daily-history",
            "read_only": True,
            "configured": self.configured,
            "live_fetch": False,
            "writes_db": False,
            "sends_telegram": False,
            "registers_scheduler": False,
            "affects_ordering": False,
            "as_of": as_of.isoformat(),
            "interval": "1d",
            "adjusted": True,
            "page_size": TOSS_PRIORITY_DAILY_HISTORY_PAGE_SIZE,
            "max_pages": 4,
            "symbols": list(symbols),
            "items": [],
            "rate_limit": {},
            "cache": "disabled" if not self.configured else "empty" if not symbols else "miss",
            "available": False,
        }
        if not self.configured:
            payload["reason"] = "not_configured"
            return payload
        if not symbols:
            payload["reason"] = "no_priority_symbols"
            return payload

        endpoint = resolve_toss_priority_daily_history_endpoint()
        items: list[dict[str, object]] = []
        rate_limit: dict[str, list[dict[str, str]]] = {}
        started = time.perf_counter()
        for symbol in symbols:
            cursor = first_before
            cursor_text = cursor.isoformat(timespec="seconds")
            seen_cursors = {cursor_text}
            seen_timestamps: set[str] = set()
            candles: list[dict[str, object]] = []
            symbol_rate_limits: list[dict[str, str]] = []
            pages_fetched = 0
            history_status = "complete"
            try:
                for page_index in range(4):
                    response = self._fetch_endpoint_with_token_recovery(
                        endpoint=endpoint,
                        params={
                            "symbol": symbol,
                            "interval": "1d",
                            "count": str(TOSS_PRIORITY_DAILY_HISTORY_PAGE_SIZE),
                            "before": cursor_text,
                            "adjusted": "true",
                        },
                    )
                    pages_fetched += 1
                    if response.rate_limit:
                        symbol_rate_limits.append(response.rate_limit)
                    page = response.result if isinstance(response.result, dict) else {}
                    page_candles = page.get("candles") if isinstance(page.get("candles"), list) else []
                    for candle in page_candles:
                        if not isinstance(candle, dict):
                            continue
                        timestamp = candle.get("timestamp")
                        if not isinstance(timestamp, str) or timestamp[:10] > as_of.isoformat() or timestamp in seen_timestamps:
                            continue
                        seen_timestamps.add(timestamp)
                        candles.append(candle)

                    if "nextBefore" not in page:
                        history_status = "cursor_not_provided"
                        break
                    next_before = page["nextBefore"]
                    if next_before is None:
                        break
                    if not isinstance(next_before, str):
                        raise TossOpenApiSafetyError("Toss daily-history response could not advance its cursor.")
                    try:
                        next_cursor = datetime.fromisoformat(next_before)
                    except ValueError as exc:
                        raise TossOpenApiSafetyError("Toss daily-history cursor was malformed.") from exc
                    if (
                        next_cursor.tzinfo is None
                        or next_cursor.utcoffset() is None
                        or next_cursor >= cursor
                        or next_before in seen_cursors
                    ):
                        raise TossOpenApiSafetyError("Toss daily-history cursor did not move backwards.")
                    if page_index == 3:
                        history_status = "page_limit_reached"
                        break
                    seen_cursors.add(next_before)
                    cursor = next_cursor
                    cursor_text = next_before

                candles.sort(key=lambda candle: str(candle.get("timestamp") or ""), reverse=True)
                item: dict[str, object] = {
                    "symbol": symbol,
                    "candles": candles[:800],
                    "pages_fetched": pages_fetched,
                    "history_status": history_status,
                }
            except Exception as exc:
                reason = "provider_unavailable"
                item = {
                    "symbol": symbol,
                    "candles": [],
                    "pages_fetched": pages_fetched,
                    "history_status": "provider_error",
                }
                if isinstance(exc, TossOpenApiHttpError):
                    reason = "provider_http_error"
                    item["upstream_status"] = exc.status_code
                elif isinstance(exc, TossOpenApiSafetyError):
                    reason = "invalid_provider_response"
                elif isinstance(exc, TimeoutError) or isinstance(getattr(exc, "reason", None), TimeoutError):
                    reason = "provider_timeout"
                item["reason"] = reason
            items.append(item)
            rate_limit[symbol] = symbol_rate_limits

        payload.update(
            {
                "live_fetch": True,
                "items": items,
                "rate_limit": rate_limit,
                "fetched_at": datetime.now().astimezone().isoformat(timespec="seconds"),
                "latency_ms": round((time.perf_counter() - started) * 1000, 1),
                "available": any(item["candles"] for item in items),
            }
        )
        return payload

    def get_market_context(
        self,
        *,
        reference_date: date,
        priority_symbols: tuple[str, ...],
        capture_receipts: bool = False,
    ) -> dict[str, object]:
        normalized_symbols = tuple(dict.fromkeys(symbol.strip() for symbol in priority_symbols if symbol.strip()))[:2]
        if not self.configured:
            return self._disabled_market_context(reference_date=reference_date, priority_symbols=normalized_symbols)

        cache_key = (f"market-context:{reference_date.isoformat()}", normalized_symbols)
        now_monotonic = self._clock()
        with self._cache_lock:
            cached = self._cache.get(cache_key)
            if cached and now_monotonic - cached[0] <= self._cache_ttl_seconds:
                return _capture_receipt_payload({**cached[1], "cache": "hit"}, capture_receipts)
            inflight = self._inflight.get(cache_key)
            if inflight is None:
                inflight = threading.Event()
                self._inflight[cache_key] = inflight
                owns_request = True
            else:
                owns_request = False

        if not owns_request:
            inflight.wait(timeout=max(self._config.timeout_seconds * 4 + 1.0, 1.0))
            with self._cache_lock:
                shared = self._cache.get(cache_key)
            if shared:
                age = self._clock() - shared[0]
                if age <= self._cache_ttl_seconds:
                    return _capture_receipt_payload({**shared[1], "cache": "shared"}, capture_receipts)
                if age <= self._stale_ttl_seconds:
                    return _capture_receipt_payload(
                        {**shared[1], "cache": "stale", "stale_reason": "upstream_unavailable"},
                        capture_receipts,
                    )
            raise RuntimeError("Toss market-context request failed.")

        started = time.perf_counter()
        try:
            ranking_endpoint = resolve_toss_market_context_endpoint("ranking-kr-top20")
            ranking_response = self._fetch_endpoint_with_token_recovery(
                endpoint=ranking_endpoint,
                params=dict(ranking_endpoint.fixed_params),
            )
            ranking_received_at = datetime.now().astimezone().isoformat(timespec="microseconds")
            price_endpoint = resolve_toss_market_context_endpoint("market-indicator-prices")
            price_response = self._fetch_endpoint_with_token_recovery(
                endpoint=price_endpoint,
                params=dict(price_endpoint.fixed_params),
            )
            candle_results: dict[str, object] = {}
            investor_flow: dict[str, object] = {}
            rate_limit = {
                ranking_endpoint.key: ranking_response.rate_limit,
                price_endpoint.key: price_response.rate_limit,
            }
            for market, endpoint_key in (
                ("KOSPI", "market-indicator-kospi-daily-candles"),
                ("KOSDAQ", "market-indicator-kosdaq-daily-candles"),
            ):
                endpoint = resolve_toss_market_context_endpoint(endpoint_key)
                response = self._fetch_endpoint_with_token_recovery(
                    endpoint=endpoint,
                    params=dict(endpoint.fixed_params),
                )
                candle_results[market] = response.result
                rate_limit[endpoint.key] = response.rate_limit
            for market, endpoint_key in (("KOSPI", "market-investor-kospi"), ("KOSDAQ", "market-investor-kosdaq")):
                endpoint = resolve_toss_market_context_endpoint(endpoint_key)
                response = self._fetch_endpoint_with_token_recovery(
                    endpoint=endpoint,
                    params={**dict(endpoint.fixed_params), "until": reference_date.isoformat()},
                )
                result = response.result if isinstance(response.result, dict) else {}
                records = result.get("records") if isinstance(result.get("records"), list) else []
                record = next(
                    (
                        item
                        for item in records
                        if isinstance(item, dict) and item.get("date") == reference_date.isoformat()
                    ),
                    None,
                )
                investor_flow[market] = _project_market_investor_flow_record(record)
                rate_limit[endpoint.key] = response.rate_limit

            ranking_result = ranking_response.result if isinstance(ranking_response.result, dict) else {}
            rankings = ranking_result.get("rankings") if isinstance(ranking_result.get("rankings"), list) else []
            ranking_symbols = tuple(
                str(item.get("symbol") or "").strip()
                for item in rankings
                if isinstance(item, dict) and str(item.get("symbol") or "").strip()
            )
            stock_names: dict[str, str] = {}
            stock_markets: dict[str, str] = {}
            stock_security_types: dict[str, str] = {}
            etf_symbols: list[str] = []
            stock_metadata_available = not ranking_symbols
            stock_metadata_reason: str | None = None
            if ranking_symbols:
                try:
                    stock_endpoint = resolve_toss_market_context_endpoint("market-ranking-stocks")
                    stock_response = self._fetch_endpoint_with_token_recovery(
                        endpoint=stock_endpoint,
                        params={"symbols": ",".join(ranking_symbols)},
                    )
                    rate_limit[stock_endpoint.key] = stock_response.rate_limit
                    stock_names = {
                        str(item.get("symbol") or "").strip(): str(item.get("name") or "").strip()
                        for item in stock_response.result
                        if isinstance(item, dict)
                        and str(item.get("symbol") or "").strip()
                        and str(item.get("name") or "").strip()
                    }
                    stock_markets = {
                        str(item.get("symbol") or "").strip(): str(item.get("market") or "").strip()
                        for item in stock_response.result
                        if isinstance(item, dict) and str(item.get("symbol") or "").strip()
                    }
                    stock_security_types = {
                        str(item.get("symbol") or "").strip(): str(item.get("securityType") or "").strip()
                        for item in stock_response.result
                        if isinstance(item, dict) and str(item.get("symbol") or "").strip()
                    }
                    etf_symbols = [
                        str(item.get("symbol") or "").strip()
                        for item in stock_response.result
                        if isinstance(item, dict)
                        and str(item.get("symbol") or "").strip()
                        and str(item.get("securityType") or "").upper() == "ETF"
                    ]
                    stock_metadata_available = (
                        len(stock_names) == len(ranking_symbols)
                        and len(stock_security_types) == len(ranking_symbols)
                    )
                    if not stock_metadata_available:
                        stock_metadata_reason = "partial_stock_metadata"
                except RuntimeError:
                    stock_metadata_reason = "stock_metadata_unavailable"
            market_prices = price_response.result if isinstance(price_response.result, list) else []
            ranked_symbols = {
                str(item.get("symbol") or "").strip()
                for item in rankings
                if isinstance(item, dict) and str(item.get("symbol") or "").strip()
            }
            payload: dict[str, object] = {
                "surface": "toss-market-context",
                "read_only": True,
                "configured": True,
                "live_fetch": True,
                "writes_db": False,
                "sends_telegram": False,
                "registers_scheduler": False,
                "affects_ordering": False,
                "reference_date": reference_date.isoformat(),
                "ranked_at": ranking_result.get("rankedAt"),
                "_capture_receipts": {"ranking_received_at": ranking_received_at},
                "rankings": rankings,
                "stock_names": stock_names,
                "stock_markets": stock_markets,
                "stock_security_types": stock_security_types,
                "etf_symbols": etf_symbols,
                "stock_metadata_available": stock_metadata_available,
                "stock_metadata_reason": stock_metadata_reason,
                "market_prices": market_prices,
                "market_price_changes": _project_market_price_changes(
                    market_prices=market_prices,
                    candle_results=candle_results,
                    reference_date=reference_date,
                ),
                "priority_overlap_symbols": [symbol for symbol in normalized_symbols if symbol in ranked_symbols],
                "investor_flow": investor_flow,
                "fetched_at": datetime.now().astimezone().isoformat(timespec="seconds"),
                "latency_ms": round((time.perf_counter() - started) * 1000, 1),
                "rate_limit": rate_limit,
                "cache": "miss",
            }
            with self._cache_lock:
                self._cache[cache_key] = (self._clock(), payload)
            return _capture_receipt_payload(payload, capture_receipts)
        except RuntimeError:
            with self._cache_lock:
                stale = self._cache.get(cache_key)
            if stale and self._clock() - stale[0] <= self._stale_ttl_seconds:
                return _capture_receipt_payload(
                    {**stale[1], "cache": "stale", "stale_reason": "upstream_unavailable"},
                    capture_receipts,
                )
            raise
        finally:
            with self._cache_lock:
                event = self._inflight.pop(cache_key, None)
                if event is not None:
                    event.set()

    def get_market_ranking(self) -> dict[str, object]:
        if not self.configured:
            return {
                "surface": "toss-market-ranking",
                "read_only": True,
                "configured": False,
                "live_fetch": False,
                "ranked_at": None,
                "rankings": [],
                "rate_limit": None,
                "reason": "not_configured",
            }
        started = time.perf_counter()
        endpoint = resolve_toss_market_context_endpoint("ranking-kr-top20")
        response = self._fetch_endpoint_with_token_recovery(
            endpoint=endpoint,
            params=dict(endpoint.fixed_params),
        )
        result = response.result if isinstance(response.result, dict) else {}
        rankings = result.get("rankings") if isinstance(result.get("rankings"), list) else []
        return {
            "surface": "toss-market-ranking",
            "read_only": True,
            "configured": True,
            "live_fetch": True,
            "ranked_at": result.get("rankedAt"),
            "rankings": rankings,
            "fetched_at": datetime.now().astimezone().isoformat(timespec="seconds"),
            "latency_ms": round((time.perf_counter() - started) * 1000, 1),
            "rate_limit": response.rate_limit,
        }

    def _empty_payload(self, *, priority_date: date) -> dict[str, object]:
        return {
            "surface": "web-view-toss-priority-quotes",
            "read_only": True,
            "configured": True,
            "live_fetch": False,
            "writes_db": False,
            "sends_telegram": False,
            "registers_scheduler": False,
            "affects_ordering": False,
            "priority_date": priority_date.isoformat(),
            "symbols": [],
            "quotes": [],
            "investor_trading": {
                "reference_date": priority_date.isoformat(),
                "available": False,
                "items": [],
            },
            "cache": "empty",
            "reason": "no_priority_symbols",
        }

    def _disabled_market_context(
        self,
        *,
        reference_date: date,
        priority_symbols: tuple[str, ...],
    ) -> dict[str, object]:
        return {
            "surface": "toss-market-context",
            "read_only": True,
            "configured": False,
            "live_fetch": False,
            "writes_db": False,
            "sends_telegram": False,
            "registers_scheduler": False,
            "affects_ordering": False,
            "reference_date": reference_date.isoformat(),
            "ranked_at": None,
            "rankings": [],
            "market_prices": [],
            "priority_overlap_symbols": [],
            "investor_flow": {"KOSPI": None, "KOSDAQ": None},
            "priority_symbols": list(priority_symbols),
            "cache": "disabled",
            "reason": "not_configured",
        }

    def _fetch_with_token_recovery(self, symbols: tuple[str, ...]) -> TossReadonlyResponse:
        return self._fetch_endpoint_with_token_recovery(
            endpoint=self._endpoint,
            params={"symbols": ",".join(symbols)},
        )

    def _fetch_priority_investor_trading(
        self,
        *,
        priority_date: date,
        symbols: tuple[str, ...],
        received_at_by_symbol: dict[str, str] | None = None,
    ) -> dict[str, object]:
        endpoint = resolve_toss_market_context_endpoint("priority-investor-trading")
        items: list[dict[str, object]] = []
        for symbol in symbols:
            response = self._fetch_endpoint_with_token_recovery(
                endpoint=endpoint,
                params={"symbol": symbol, "count": "1", "until": priority_date.isoformat()},
            )
            if received_at_by_symbol is not None:
                received_at_by_symbol[symbol] = datetime.now().astimezone().isoformat(timespec="microseconds")
            result = response.result if isinstance(response.result, dict) else {}
            records = result.get("records") if isinstance(result.get("records"), list) else []
            record = next(
                (
                    item
                    for item in records
                    if isinstance(item, dict)
                    and item.get("date") == priority_date.isoformat()
                    and isinstance(item.get("updatedAt"), str)
                ),
                None,
            )
            if record is None:
                continue
            items.append(
                {
                    "symbol": symbol,
                    "business_date": priority_date.isoformat(),
                    "updated_at": record["updatedAt"],
                    "individual_net_buy_volume": _nested_int(record.get("individual"), "netBuyVolume"),
                    "foreigner_net_buy_volume": _nested_int(record.get("foreigner"), "netBuyVolume"),
                    "institution_net_buy_volume": _nested_int(record.get("institution"), "netBuyVolume"),
                }
            )
        return {
            "reference_date": priority_date.isoformat(),
            "available": bool(items),
            "items": items,
        }

    def _fetch_endpoint_with_token_recovery(
        self,
        *,
        endpoint: TossReadonlyEndpoint,
        params: dict[str, str],
    ) -> TossReadonlyResponse:
        fetch = self._fetch_stock_all if endpoint.rate_group == "STOCK_ALL" else self._fetch_endpoint
        token = self._get_token()
        try:
            return fetch(token, endpoint=endpoint, params=params)
        except RuntimeError as exc:
            if getattr(exc, "status_code", None) != 401:
                raise
        return fetch(self._reissue_token_once(failed_token=token), endpoint=endpoint, params=params)

    def _fetch_stock_all(
        self,
        token: TossAccessToken,
        *,
        endpoint: TossReadonlyEndpoint,
        params: dict[str, str],
    ) -> TossReadonlyResponse:
        with self._stock_all_lock:
            now = self._clock()
            max_wait = max(_STOCK_ALL_MIN_INTERVAL_SECONDS, self._config.timeout_seconds)
            if self._stock_all_ready_at > now + max_wait:
                raise TossOpenApiSafetyError("Toss STOCK_ALL cooldown exceeds the request timeout.")
            if self._stock_all_ready_at > now:
                self._sleep(self._stock_all_ready_at - now)
            cooldown = _STOCK_ALL_MIN_INTERVAL_SECONDS
            try:
                response = self._fetch_endpoint(token, endpoint=endpoint, params=params)
                cooldown = _stock_all_cooldown(response.rate_limit)
                return response
            except TossOpenApiHttpError as exc:
                if exc.status_code == 429:
                    cooldown = max(
                        _stock_all_cooldown(exc.rate_limit, exhausted=True),
                        _nonnegative_rate_value(exc.retry_after),
                    )
                raise
            finally:
                self._stock_all_ready_at = self._clock() + cooldown

    def _get_token(self) -> TossAccessToken:
        with self._token_lock:
            if self._token is None:
                self._token = self._issue_token(
                    base_url=self._config.base_url,
                    client_id=self._config.client_id or "",
                    client_secret=self._config.client_secret or "",
                    timeout_seconds=self._config.timeout_seconds,
                    live_enabled=self._config.live_enabled,
                    confirm_token_reissue=True,
                )
            return self._token

    def _reissue_token_once(self, *, failed_token: TossAccessToken) -> TossAccessToken:
        with self._token_lock:
            if self._token is not None and self._token is not failed_token:
                return self._token
            if self._automatic_reissue_used:
                raise TossOpenApiSafetyError("Toss automatic token reissue budget is exhausted.")
            self._automatic_reissue_used = True
            self._token = self._issue_token(
                base_url=self._config.base_url,
                client_id=self._config.client_id or "",
                client_secret=self._config.client_secret or "",
                timeout_seconds=self._config.timeout_seconds,
                live_enabled=self._config.live_enabled,
                confirm_token_reissue=True,
            )
            return self._token

    def _fetch(self, token: TossAccessToken, symbols: tuple[str, ...]) -> TossReadonlyResponse:
        return self._fetch_endpoint(token, endpoint=self._endpoint, params={"symbols": ",".join(symbols)})

    def _fetch_endpoint(
        self,
        token: TossAccessToken,
        *,
        endpoint: TossReadonlyEndpoint,
        params: dict[str, str],
    ) -> TossReadonlyResponse:
        return self._fetch_quotes(
            base_url=self._config.base_url,
            access_token=token.access_token,
            endpoint=endpoint,
            params=params,
            timeout_seconds=self._config.timeout_seconds,
            live_enabled=True,
        )


def _nested_int(value: object, key: str) -> int | None:
    if not isinstance(value, dict):
        return None
    try:
        return int(str(value.get(key)))
    except (TypeError, ValueError):
        return None

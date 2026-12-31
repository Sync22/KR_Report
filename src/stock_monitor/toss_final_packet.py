"""Normalize a bounded, already captured Toss close packet for the existing SQLite writer."""
from __future__ import annotations

from datetime import date, datetime, time, timedelta
from decimal import Decimal, InvalidOperation
import re
from typing import Any
from zoneinfo import ZoneInfo

from stock_monitor.toss_openapi_web_view import _project_market_investor_flow_record, _project_market_price_changes

KST = ZoneInfo("Asia/Seoul")
MARKETS = ("KOSPI", "KOSDAQ", "KR_ETC")
CAPTURE_START = time(20, 5)
CAPTURE_END = time(20, 20)
_STATUSES = {
    "COLLECTED", "PARTIAL", "NO_SESSION", "HOLIDAY", "INVALID_CALENDAR",
    "OUTSIDE_WINDOW", "UNAUTHORIZED", "FORBIDDEN", "RATE_LIMITED", "FAILED",
}
_FAIL_CLOSED = {"NO_SESSION", "HOLIDAY", "INVALID_CALENDAR", "OUTSIDE_WINDOW", "UNAUTHORIZED", "FORBIDDEN", "RATE_LIMITED", "FAILED"}
_SQLITE_INT_MAX = 9_223_372_036_854_775_807
_SQLITE_INT_MIN = -9_223_372_036_854_775_808


def _iso(value: object) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return stamp if stamp.tzinfo is not None and stamp.utcoffset() is not None else None


def _decimal(value: object) -> Decimal | None:
    if isinstance(value, bool) or not isinstance(value, (str, int, float)):
        return None
    try:
        result = Decimal(str(value))
    except InvalidOperation:
        return None
    value_tuple = result.as_tuple()
    if (not result.is_finite() or result.copy_abs() > _SQLITE_INT_MAX or len(value_tuple.digits) > 38
            or abs(value_tuple.exponent) > 18 or result.adjusted() > 18):
        return None
    return result


def _integer(value: object) -> int | None:
    result = _decimal(value)
    if result is None or result != result.to_integral_value():
        return None
    parsed = int(result)
    return parsed if _SQLITE_INT_MIN <= parsed <= _SQLITE_INT_MAX else None


def _record(value: object) -> dict[str, Any] | None:
    return value if isinstance(value, dict) else None


class FinalCloseProvider:
    """Validated, offline implementation of the existing live provider's capture methods."""

    def __init__(self, packet: dict[str, Any], business_date: date, symbols: tuple[str, ...], now: datetime) -> None:
        if not isinstance(packet, dict):
            raise ValueError("Final close packet must be an object")
        if not isinstance(business_date, date) or isinstance(business_date, datetime):
            raise ValueError("Final close business date is invalid")
        if not isinstance(now, datetime) or now.tzinfo is None or now.utcoffset() is None:
            raise ValueError("Final close validation clock must be timezone-aware")
        self.business_date = business_date
        self.now = now.astimezone(KST)
        if self.now.date() != business_date or not CAPTURE_START <= self.now.time().replace(tzinfo=None) <= CAPTURE_END:
            raise ValueError("Final close validation clock is outside the business-date capture window")
        if packet.get("date") != business_date.isoformat():
            raise ValueError("Final close packet date does not match business date")
        raw_symbols = packet.get("symbols")
        if not isinstance(raw_symbols, list) or any(not isinstance(item, str) or not re.fullmatch(r"[0-9A-Z]{6}", item) for item in raw_symbols):
            raise ValueError("Final close packet symbols are invalid")
        if len(set(raw_symbols)) != len(raw_symbols):
            raise ValueError("Final close packet has duplicate symbols")
        if not isinstance(symbols, tuple) or any(not isinstance(item, str) or not re.fullmatch(r"\d{6}", item) for item in symbols):
            raise ValueError("Final close requested symbols are invalid")
        if len(set(symbols)) != len(symbols):
            raise ValueError("Final close requested symbols are duplicated")
        self.symbols = tuple(item for item in symbols if item in raw_symbols)
        self.issues: list[str] = []
        self.source_times: dict[str, str] = {}
        self.received_times: dict[str, str] = {}
        self._rank_cache: tuple[str, list[dict[str, Any]]] | None = None
        self._metadata_cache: tuple[dict[str, str], dict[str, str], dict[str, str], list[str], bool] | None = None
        self._universe_cache: dict[str, Any] | None = None

        state = packet.get("state")
        if not isinstance(state, str) or state not in _STATUSES:
            raise ValueError("Final close packet state is invalid")
        self._blocked = state in _FAIL_CLOSED
        self.state = state
        if state == "PARTIAL":
            self.issues.append("packet:partial")
        self._responses = packet.get("responses")
        if not isinstance(self._responses, dict):
            raise ValueError("Final close packet responses are invalid")
        self._errors = packet.get("errors", {})
        if not isinstance(self._errors, dict):
            raise ValueError("Final close packet errors are invalid")
        self.retry_after_seconds = packet.get("retryAfterSeconds")
        if self.retry_after_seconds is not None and (type(self.retry_after_seconds) is not int or not 0 <= self.retry_after_seconds <= 3600):
            self.retry_after_seconds = None
        self._calendar = self._validate_calendar()

    def _issue(self, message: str) -> None:
        if message not in self.issues:
            self.issues.append(message)

    def _response(self, key: str) -> tuple[datetime, object] | None:
        if self._blocked:
            self._issue(f"packet:{key}:collection_{self.state.lower()}")
            return None
        reason = self._errors.get(key)
        if key in self._errors:
            code = reason.lower() if isinstance(reason, str) and re.fullmatch(r"[A-Z0-9_:-]{1,80}", reason) else "provider_error"
            self._issue(f"{key}:{code}")
            return None
        value = self._responses.get(key)
        if not isinstance(value, dict) or set(value) != {"receivedAt", "result"}:
            self._issue(f"{key}:missing_or_invalid_response")
            return None
        received = _iso(value.get("receivedAt"))
        if received is None:
            self._issue(f"{key}:missing_receipt_time")
            return None
        local = received.astimezone(KST)
        if local.date() != self.business_date or not CAPTURE_START <= local.time().replace(tzinfo=None) <= CAPTURE_END or local > self.now:
            self._issue(f"{key}:receipt_outside_capture_window")
            return None
        self.received_times[key] = local.isoformat()
        return local, value["result"]

    def _source_time(self, key: str, value: object, received: datetime, *, after: datetime | None = None, record: bool = True) -> datetime | None:
        stamp = _iso(value)
        if stamp is None:
            self._issue(f"{key}:missing_source_time")
            return None
        local = stamp.astimezone(KST)
        if local.date() != self.business_date or local > received:
            self._issue(f"{key}:source_time_outside_session")
            return None
        if after is not None and local < after:
            self._issue(f"{key}:source_time_before_integrated_close")
            return None
        if record:
            self.source_times[key] = local.isoformat()
        return local

    def _validate_calendar(self) -> tuple[datetime, datetime] | None:
        received_result = self._response("calendar")
        if received_result is None:
            return None
        received, raw = received_result
        payload = _record(raw)
        today = _record(payload.get("today")) if payload else None
        if today is None or today.get("date") != self.business_date.isoformat():
            self._issue("calendar:date_mismatch")
            return None
        if today.get("integrated") is None:
            self._issue("calendar:holiday")
            return None
        integrated = _record(today.get("integrated"))
        regular = _record(integrated.get("regularMarket")) if integrated else None
        if regular is None:
            self._issue("calendar:missing_regular_session")
            return None
        regular_start, regular_end = _iso(regular.get("startTime")), _iso(regular.get("endTime"))
        if regular_start is None or regular_end is None:
            self._issue("calendar:invalid_regular_session")
            return None
        regular_start, regular_end = regular_start.astimezone(KST), regular_end.astimezone(KST)
        if regular_start.date() != self.business_date or regular_end.date() != self.business_date or regular_start >= regular_end:
            self._issue("calendar:invalid_regular_session")
            return None
        after = _record(integrated.get("afterMarket"))
        after_start, after_end = (_iso(after.get("startTime")), _iso(after.get("endTime"))) if after else (None, None)
        if after_start is None or after_end is None:
            self._issue("calendar:invalid_after_market_session")
            return None
        after_start, after_end = after_start.astimezone(KST), after_end.astimezone(KST)
        if after_start.date() != self.business_date or after_end.date() != self.business_date or regular_end > after_start or after_start >= after_end:
            self._issue("calendar:invalid_after_market_session")
            return None
        close = after_end
        if close.date() != self.business_date or close.time().replace(tzinfo=None) != time(20, 0):
            self._issue("calendar:invalid_integrated_close")
            return None
        previous = _record(payload.get("previousBusinessDay")) if payload else None
        previous_date = previous.get("date") if previous else None
        try:
            parsed_previous = date.fromisoformat(previous_date) if isinstance(previous_date, str) else None
        except ValueError:
            parsed_previous = None
        if parsed_previous is None or parsed_previous >= self.business_date:
            self._issue("calendar:invalid_previous_business_date")
            return None
        self._previous_business_date = parsed_previous
        return regular_end, close

    def _validated_rankings(self) -> tuple[str, list[dict[str, Any]]]:
        if self._rank_cache is None:
            self._rank_cache = self._parse_rankings()
        return self._rank_cache

    def _parse_rankings(self) -> tuple[str, list[dict[str, Any]]]:
        if self._calendar is None:
            return "", []
        response = self._response("ranking")
        if response is None:
            return "", []
        received, raw = response
        payload = _record(raw)
        if payload is None or not isinstance(payload.get("rankings"), list):
            self._issue("ranking:invalid_shape")
            return "", []
        ranked_at = _iso(payload.get("rankedAt"))
        if ranked_at is None:
            self._issue("ranking:missing_source_time")
            return "", []
        local = ranked_at.astimezone(KST)
        if local.date() != self.business_date or local > received:
            self._issue("ranking:source_time_outside_session")
            return "", []
        if local < self._calendar[1]:
            self._issue("ranking:source_time_before_integrated_close")
            return "", []
        rows = payload["rankings"]
        valid: list[dict[str, Any]] = []
        ranks: set[int] = set()
        codes: set[str] = set()
        for item in rows:
            row = _record(item)
            rank = row.get("rank") if row else None
            symbol = row.get("symbol") if row else None
            if type(rank) is not int or not 1 <= rank <= 20 or not isinstance(symbol, str) or not re.fullmatch(r"[0-9A-Z]{6}", symbol) or row.get("currency") != "KRW":
                self._issue("ranking:invalid_row")
                return "", []
            if rank in ranks or symbol in codes:
                self._issue("ranking:duplicate_rank_or_symbol")
                return "", []
            price = _record(row.get("price"))
            last = _integer(price.get("lastPrice")) if price else None
            base = _integer(price.get("basePrice")) if price else None
            if (not last or last < 0 or not base or base < 0 or _decimal(price.get("changeRate")) is None):
                self._issue("ranking:invalid_price")
                return "", []
            amounts = [row.get("tradingAmount"), row.get("tradingVolume")]
            parsed_amounts = [_integer(value) if value is not None else None for value in amounts]
            if any(value is not None and parsed is None for value, parsed in zip(amounts, parsed_amounts)):
                self._issue("ranking:invalid_amount_or_volume")
                return "", []
            if any(parsed is not None and parsed < 0 for parsed in parsed_amounts):
                self._issue("ranking:negative_amount_or_volume")
                return "", []
            if any(value is None for value in amounts):
                self._issue("ranking:missing_turnover_or_volume")
            ranks.add(rank)
            codes.add(symbol)
            valid.append({**row, "price": {**price, "lastPrice": last, "basePrice": base},
                          "tradingAmount": parsed_amounts[0], "tradingVolume": parsed_amounts[1]})
        if len(rows) > 20:
            self._issue("ranking:too_many_rows")
            return "", []
        if len(valid) != 20 or ranks != set(range(1, 21)):
            self._issue("ranking:partial_top20")
        self.source_times["ranking"] = local.isoformat()
        return local.isoformat(), sorted(valid, key=lambda row: row["rank"])

    def _validated_metadata(self, ranked: list[dict[str, Any]]) -> tuple[dict[str, str], dict[str, str], dict[str, str], list[str], bool]:
        if self._metadata_cache is None:
            self._metadata_cache = self._parse_metadata(ranked)
        return self._metadata_cache

    def _parse_metadata(self, ranked: list[dict[str, Any]]) -> tuple[dict[str, str], dict[str, str], dict[str, str], list[str], bool]:
        response = self._response("metadata") if self._calendar is not None else None
        if response is None:
            return {}, {}, {}, [], False
        _received, raw = response
        if not isinstance(raw, list):
            self._issue("metadata:invalid_shape")
            return {}, {}, {}, [], False
        expected = {item["symbol"] for item in ranked}
        names: dict[str, str] = {}
        markets: dict[str, str] = {}
        kinds: dict[str, str] = {}
        for item in raw:
            row = _record(item)
            symbol = row.get("symbol") if row else None
            name, market, kind = row.get("name"), row.get("market"), row.get("securityType")
            if (not isinstance(symbol, str) or symbol not in expected or not isinstance(name, str) or not name.strip()
                    or market not in MARKETS or not isinstance(kind, str) or kind not in {"STOCK", "ETF"}):
                self._issue("metadata:invalid_or_unexpected_symbol")
                return {}, {}, {}, [], False
            if symbol in names:
                self._issue("metadata:duplicate_symbol")
                return {}, {}, {}, [], False
            if kind == "STOCK" and market == "KR_ETC":
                self._issue("metadata:stock_market_invalid")
                return {}, {}, {}, [], False
            names[symbol], markets[symbol], kinds[symbol] = name.strip(), market, kind
        etfs = [symbol for symbol, kind in kinds.items() if kind == "ETF"]
        complete = bool(ranked) and set(names) == expected
        if not complete:
            self._issue("metadata:incomplete_ranked_membership")
        return names, markets, kinds, etfs, complete

    def _validated_universe(self, ranked: list[dict[str, Any]], metadata: dict[str, str]) -> dict[str, Any]:
        if self._universe_cache is None:
            self._universe_cache = self._parse_universe(ranked, metadata)
        return self._universe_cache

    def _parse_universe(self, ranked: list[dict[str, Any]], metadata: dict[str, str]) -> dict[str, Any]:
        result: dict[str, Any] = {
            "surface": "toss-stock-universe", "read_only": True, "configured": True, "live_fetch": True,
            "available": False, "items": [], "market_counts": {},
            "market_diagnostics": {market: {"status": "NOT_ATTEMPTED", "row_count": None, "http_status": None} for market in MARKETS},
        }
        if self._calendar is None:
            return result
        rows: list[dict[str, Any]] = []
        valid = True
        all_codes: dict[str, str] = {}
        for market in MARKETS:
            response = self._response(f"universe:{market}")
            if response is None:
                result["market_diagnostics"][market]["status"] = "PROVIDER_ERROR"
                valid = False
                continue
            _received, raw = response
            if not isinstance(raw, list):
                result["market_diagnostics"][market]["status"] = "VALIDATION_ERROR"
                valid = False
                continue
            if not raw:
                result["market_counts"][market] = 0
                result["market_diagnostics"][market] = {"status": "EMPTY", "row_count": 0, "http_status": None}
                if market != "KR_ETC":
                    self._issue(f"universe:{market}:empty_market")
                    valid = False
                continue
            market_rows: list[dict[str, Any]] = []
            seen: set[str] = set()
            for item in raw:
                row = _record(item)
                symbol = row.get("symbol") if row else None
                name = row.get("name") if row else None
                kind = row.get("securityType") if row else None
                isin = row.get("isinCode") if row else None
                common = row.get("isCommonShare") if row else None
                if (not isinstance(symbol, str) or not re.fullmatch(r"[0-9A-Z]{6}", symbol)
                        or not isinstance(name, str) or not name.strip() or not isinstance(kind, str) or not kind.strip()
                        or not isinstance(isin, str) or not isin.strip() or type(common) is not bool):
                    self._issue(f"universe:{market}:invalid_row")
                    valid = False
                    continue
                if symbol in seen or symbol in all_codes:
                    self._issue(f"universe:{market}:duplicate_symbol")
                    valid = False
                    continue
                seen.add(symbol)
                all_codes[symbol] = market
                market_rows.append({**row, "market": market})
            if market_rows and len(market_rows) == len(raw):
                rows.extend(market_rows)
                result["market_counts"][market] = len(market_rows)
                result["market_diagnostics"][market] = {"status": "SUCCESS", "row_count": len(market_rows), "http_status": None}
            else:
                result["market_diagnostics"][market] = {"status": "VALIDATION_ERROR", "row_count": len(raw), "http_status": None}
        ranked_codes = {row["symbol"] for row in ranked}
        if ranked_codes:
            for symbol in ranked_codes:
                metadata_market = metadata.get(symbol)
                listed_market = all_codes.get(symbol)
                if listed_market is None or (metadata_market is not None and metadata_market != listed_market):
                    self._issue(f"universe:{listed_market or 'all'}:ranked_membership_mismatch")
                    valid = False
        if valid and set(result["market_counts"]) == set(MARKETS):
            result["available"] = True
        result["items"] = rows
        return result

    def get_market_context(self, *, reference_date: date, priority_symbols: tuple[str, ...], capture_receipts: bool = False) -> dict[str, Any]:
        if reference_date != self.business_date:
            raise ValueError("Final close packet must match capture business date")
        ranked_at, ranked = self._validated_rankings()
        names, markets, kinds, etfs, metadata_complete = self._validated_metadata(ranked)
        response = self._response("indices") if self._calendar is not None else None
        market_prices: list[dict[str, Any]] = []
        if response is not None:
            received, raw = response
            if isinstance(raw, list):
                seen: set[str] = set()
                for item in raw:
                    row = _record(item)
                    symbol = row.get("symbol") if row else None
                    value = _decimal(row.get("lastPrice")) if row else None
                    if symbol not in {"KOSPI", "KOSDAQ"} or value is None or value <= 0:
                        self._issue("indices:invalid_or_duplicate_row")
                        continue
                    if symbol in seen:
                        market_prices = [row for row in market_prices if row.get("symbol") != symbol]
                        self.source_times.pop(f"indices:{symbol}", None)
                        self._issue("indices:invalid_or_duplicate_row")
                        continue
                    if self._source_time(f"indices:{symbol}", row.get("timestamp"), received, after=self._calendar[1]) is None:
                        continue
                    seen.add(symbol)
                    market_prices.append(row)
            else:
                self._issue("indices:invalid_shape")
        candle_results: dict[str, Any] = {}
        for market in ("KOSPI", "KOSDAQ"):
            response = self._response(f"candles:{market}") if self._calendar is not None else None
            if response is None:
                continue
            received, raw = response
            page = _record(raw)
            candles = page.get("candles") if page else None
            if not isinstance(candles, list) or len(candles) != 2:
                self._issue(f"candles:{market}:invalid_shape")
                continue
            previous: dict[str, Any] | None = None
            current = False
            seen_days: set[date] = set()
            candle_source_times: dict[str, str] = {}
            valid = True
            for item in candles:
                row = _record(item)
                stamp = _iso(row.get("timestamp")) if row else None
                close = _decimal(row.get("closePrice")) if row else None
                if stamp is None:
                    self._issue(f"candles:{market}:missing_source_time")
                    valid = False
                    break
                if close is None or close <= 0:
                    valid = False
                    break
                local = stamp.astimezone(KST)
                if local.date() not in {self.business_date, self._previous_business_date} or local > received or local.date() in seen_days:
                    valid = False
                    break
                seen_days.add(local.date())
                candle_source_times[f"candles:{market}:{local.date().isoformat()}"] = local.isoformat()
                if local.date() == self.business_date:
                    if received < self._calendar[1] or (local < self._calendar[1] and local != datetime.combine(self.business_date, datetime.min.time(), KST)):
                        self._issue(f"candles:{market}:source_time_before_integrated_close")
                        valid = False
                        break
                    current = True
                elif local.date() < self.business_date:
                    if previous is None or local.date() > _iso(previous["timestamp"]).astimezone(KST).date():
                        previous = row
            if not valid or not current or previous is None:
                self._issue(f"candles:{market}:missing_or_invalid_current_session")
                continue
            price_row = next((row for row in market_prices if row["symbol"] == market), None)
            current_row = next(row for row in candles if _iso(row["timestamp"]).astimezone(KST).date() == self.business_date)
            candle_close = _decimal(current_row.get("closePrice"))
            index_close = _decimal(price_row.get("lastPrice")) if price_row else None
            if candle_close is None or index_close is None or candle_close != index_close:
                self._issue(f"candles:{market}:indicator_close_mismatch")
                continue
            candle_results[market] = page
            self.source_times.update(candle_source_times)
        investor_flow: dict[str, dict[str, Any]] = {}
        for market in ("KOSPI", "KOSDAQ"):
            response = self._response(f"flow:{market}") if self._calendar is not None else None
            if response is None:
                continue
            received, raw = response
            payload = _record(raw)
            records = payload.get("records") if payload else None
            matches = [row for row in records if isinstance(row, dict) and row.get("date") == self.business_date.isoformat()] if isinstance(records, list) else []
            if len(matches) != 1:
                self._issue(f"flow:{market}:missing_or_duplicate_session_record")
                continue
            record = matches[0]
            source_time = self._source_time(f"flow:{market}", record.get("updatedAt"), received, after=self._calendar[1])
            if source_time is None:
                continue
            projected: dict[str, Any] = {"date": record["date"], "updatedAt": source_time.isoformat()}
            for label in ("individual", "foreigner", "institution", "otherCorporation"):
                amount = _record(record.get(label))
                if amount is None:
                    continue
                result = {field: str(amount[field]) if isinstance(amount[field], (str, int)) and not isinstance(amount[field], bool) else amount[field] for field in ("buyAmount", "sellAmount") if field in amount}
                if any(_integer(value) is None or _integer(value) < 0 for value in result.values()):
                    self._issue(f"flow:{market}:invalid_amount")
                    result = {}
                if result:
                    projected[label] = result
            investor_flow[market] = projected
        delivered = max(self.received_times.values(), default=self.now.isoformat())
        candles_with_previous = {market: response for market, response in candle_results.items()}
        price_changes = _project_market_price_changes(
            market_prices=market_prices, candle_results=candles_with_previous, reference_date=reference_date,
        )
        output: dict[str, Any] = {
            "surface": "toss-market-context", "read_only": True, "configured": True, "live_fetch": True,
            "writes_db": False, "sends_telegram": False, "registers_scheduler": False, "affects_ordering": False,
            "reference_date": reference_date.isoformat(), "ranked_at": ranked_at, "rankings": ranked,
            "stock_names": names, "stock_markets": markets, "stock_security_types": kinds,
            "etf_symbols": etfs, "stock_metadata_available": metadata_complete,
            "stock_metadata_reason": None if metadata_complete else "incomplete_close_packet_metadata",
            "market_prices": market_prices, "market_price_changes": price_changes, "investor_flow": {
                market: _project_market_investor_flow_record(record) or {}
                for market, record in investor_flow.items()
            },
            "fetched_at": delivered,
        }
        selected = tuple(symbol for symbol in priority_symbols if symbol in self.symbols)
        output["priority_overlap_symbols"] = [symbol for symbol in selected if symbol in {row["symbol"] for row in ranked}]
        if capture_receipts and "ranking" in self.received_times and ranked_at:
            output["_capture_receipts"] = {"ranking_received_at": self.received_times["ranking"]}
        return output

    def get_stock_universe(self) -> dict[str, Any]:
        _, ranked = self._validated_rankings()
        _, markets, _, _, _ = self._validated_metadata(ranked)
        return self._validated_universe(ranked, markets)

    def get_quotes(self, *, priority_date: date, symbols: tuple[str, ...], include_investor_trading: bool = False, capture_receipts: bool = False) -> dict[str, Any]:
        if priority_date != self.business_date:
            raise ValueError("Final close quote date does not match packet")
        if self._calendar is None:
            return {"priority_date": priority_date.isoformat(), "symbols": [], "quotes": [], "investor_trading": {"reference_date": priority_date.isoformat(), "available": False, "items": []}}
        if not isinstance(symbols, tuple) or any(not isinstance(symbol, str) or not re.fullmatch(r"\d{6}", symbol) for symbol in symbols):
            raise ValueError("Final close quote symbols are invalid")
        requested = tuple(dict.fromkeys(symbols))
        if any(symbol not in self.symbols for symbol in requested):
            raise ValueError("Final close quote symbols are outside packet")
        ranked_by_symbol = {row["symbol"]: row for row in self._rankings_for_quotes()}
        _, metadata_markets, _, _, _ = self._validated_metadata(list(ranked_by_symbol.values()))
        universe = self._validated_universe(list(ranked_by_symbol.values()), metadata_markets)
        listed = {item["symbol"] for item in universe["items"]}
        quotes: list[dict[str, Any]] = []
        investor_items: list[dict[str, Any]] = []
        price_receipts: list[str] = []
        investor_receipts: dict[str, str] = {}
        for symbol in requested:
            response = self._response(f"price:{symbol}")
            if response is not None:
                received, raw = response
                rows = raw if isinstance(raw, list) else [raw]
                matches = [row for row in rows if isinstance(row, dict) and row.get("symbol") == symbol]
                if len(rows) != 1 or len(matches) != 1:
                    self._issue(f"price:{symbol}:missing_or_duplicate_symbol")
                else:
                    row = matches[0]
                    value, currency = _integer(row.get("lastPrice")), row.get("currency")
                    ranking = ranked_by_symbol.get(symbol)
                    if (value is not None and value > 0 and currency == "KRW"
                            and symbol in listed):
                        ranked_price = _decimal(_record(ranking.get("price")).get("lastPrice")) if ranking and _record(ranking.get("price")) else None
                        ranked_time = _iso(self.source_times.get("ranking")) if ranking else None
                        source = self._source_time(f"price:{symbol}", row.get("timestamp"), received, after=self._calendar[1], record=False)
                        if ranking and (ranked_price != value or ranked_time is None or source is None):
                            self._issue(f"price:{symbol}:ranking_price_or_time_conflict")
                            continue
                        if source is not None:
                            self.source_times[f"price:{symbol}"] = source.isoformat()
                            quotes.append({**row, "lastPrice": str(value)})
                            price_receipts.append(received.isoformat())
                    else:
                        self._issue(f"price:{symbol}:invalid_or_unlisted_item")
            if include_investor_trading:
                response = self._response(f"investor:{symbol}")
                if response is None:
                    continue
                received, raw = response
                payload = _record(raw)
                records = payload.get("records") if payload else None
                matches = [row for row in records if isinstance(row, dict) and row.get("date") == self.business_date.isoformat()] if isinstance(records, list) else []
                if len(matches) != 1:
                    self._issue(f"investor:{symbol}:missing_or_duplicate_session_record")
                    continue
                record = matches[0]
                amounts = [_record(record.get(label)) for label in ("foreigner", "institution")]
                if any(item is None or _integer(item.get("netBuyVolume")) is None for item in amounts):
                    self._issue(f"investor:{symbol}:incomplete_flow")
                    continue
                observed = self._source_time(f"investor:{symbol}", record.get("updatedAt"), received, after=self._calendar[1])
                if observed is None:
                    continue
                investor_items.append({
                    "symbol": symbol, "business_date": self.business_date.isoformat(), "updated_at": observed.isoformat(),
                    "individual_net_buy_volume": _integer(_record(record.get("individual")).get("netBuyVolume")) if _record(record.get("individual")) else None,
                    "foreigner_net_buy_volume": _integer(amounts[0]["netBuyVolume"]),
                    "institution_net_buy_volume": _integer(amounts[1]["netBuyVolume"]),
                })
                investor_receipts[symbol] = received.isoformat()
        result: dict[str, Any] = {
            "priority_date": priority_date.isoformat(), "symbols": list(requested), "quotes": quotes,
            "investor_trading": {"reference_date": priority_date.isoformat(), "available": bool(investor_items), "items": investor_items},
        }
        if capture_receipts:
            result["_capture_receipts"] = {
                **({"price_received_at": max(price_receipts)} if price_receipts else {}),
                "investor_received_at_by_symbol": investor_receipts,
            }
        return result

    def _rankings_for_quotes(self) -> list[dict[str, Any]]:
        return self._validated_rankings()[1] if self._calendar is not None else []

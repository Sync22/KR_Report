from __future__ import annotations

import json
from datetime import datetime, timedelta
from http import HTTPStatus
from http.client import HTTPConnection
from threading import Thread
from types import SimpleNamespace

import pytest

from stock_monitor import cli, operator_review_server as review
from stock_monitor.db.repository import StockMonitorRepository
from stock_monitor.models import Report
from stock_monitor.operator_investor_rankings import InvestorRankingsUnavailable
from test_operator_investor_rankings import DAY, stored_review

SYMBOL = "000003"
PATH = f"/api/operator-review/program-trades?date={DAY}&symbol={SYMBOL}"
SAME_ORIGIN = {"Sec-Fetch-Site": "same-origin"}
ACTION = {**SAME_ORIGIN, "X-Operator-Review-Action": "program-trades"}


class ProgramLookup:
    def __init__(self, records=(), failure=None):
        self.records = records
        self.failure = failure
        self.calls = []

    def program_trades(self, symbol, until):
        self.calls.append((symbol, until))
        if self.failure:
            raise self.failure
        return self.records


def record(day, arbitrage_net, non_arbitrage_net):
    def volume(net):
        return SimpleNamespace(buy_volume=max(net, 0), sell_volume=max(-net, 0), net_buy_volume=net)

    return SimpleNamespace(date=day, arbitrage=volume(arbitrage_net), non_arbitrage=volume(non_arbitrage_net))


@pytest.fixture
def get_review(stored_review):
    config, _ = stored_review
    original_bytes = config.db_path.read_bytes()
    lookup = ProgramLookup()
    with review.ThreadingHTTPServer(
        ("127.0.0.1", 0), review._make_operator_review_handler(config, investor_rankings=lookup),
    ) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        host, port = server.server_address

        def get(path, headers=ACTION, method="GET"):
            connection = HTTPConnection(host, port, timeout=3)
            try:
                connection.request(method, path, headers=headers)
                response = connection.getresponse()
                body = response.read()
                if response.getheader("Content-Type").startswith("application/json"):
                    body = json.loads(body)
                return response.status, body
            finally:
                connection.close()

        try:
            yield get, lookup, f"{host}:{port}"
        finally:
            server.shutdown()
            thread.join(timeout=3)
    assert config.db_path.read_bytes() == original_bytes


def test_candidate_list_is_local_ordered_and_program_lookup_is_exact(get_review, stored_review):
    get, lookup, _ = get_review
    config, limits = stored_review
    assert get(f"/?date={DAY}", {})[0] == 200
    stored_path = f"/api/operator-review?date={DAY}"
    status, payload = get(stored_path, SAME_ORIGIN)
    assert status == 200
    candidates = payload.pop("program_trade_candidates")
    assert limits == [10]
    assert payload == review.build_operator_review_snapshot(config, DAY)
    assert [item["stock_code"] for item in candidates] == [
        "000660", "005930", *(f"{index:06}" for index in range(3, 11)),
    ]
    assert candidates[2] == {
        "stock_code": SYMBOL, "stock_name": f"종목 {SYMBOL}", "report_count": 2,
        "brokers": "테스트증권(2)", "why_notable": ["저장 근거"],
        "stored_flow": {"reference_date": str(DAY), "foreign_net_buy_amount": "700"},
    }
    for headers in ({}, {**SAME_ORIGIN, "Host": "example.com"}, {**SAME_ORIGIN, "Forwarded": "proto=https"}):
        assert get(stored_path, headers) == (200, payload)
    assert lookup.calls == []
    lookup.records = [record(DAY, 18_446_744_073_709_551_617, -7), record(DAY - timedelta(days=4), -10, 14)]

    status, payload = get(PATH)

    assert status == 200
    assert lookup.calls == [(SYMBOL, DAY)]
    assert {key: payload[key] for key in (
        "source", "provider_operation", "symbol", "stock_name", "report_business_date",
        "market_scope", "unit", "provider_finality", "data_state", "report_day_record_state",
    )} == {
        "source": "toss_openapi", "provider_operation": "getStockProgramTrades", "symbol": SYMBOL,
        "stock_name": f"종목 {SYMBOL}", "report_business_date": str(DAY),
        "market_scope": "KRX_ONLY", "unit": "shares", "provider_finality": "unknown",
        "data_state": "SUCCESS", "report_day_record_state": "PRESENT",
    }
    assert payload["fetched_at_kst"].endswith("+09:00")
    assert payload["records"][0] == {
        "date": str(DAY),
        "arbitrage": {"buy_volume": "18446744073709551617", "sell_volume": "0", "net_buy_volume": "18446744073709551617"},
        "non_arbitrage": {"buy_volume": "0", "sell_volume": "7", "net_buy_volume": "-7"},
        "total_net_buy_volume": "18446744073709551610",
    }
    assert payload["aggregates"] == {
        "record_count": 2, "first_date": str(DAY - timedelta(days=4)), "last_date": str(DAY),
        "arbitrage_net_buy_volume": "18446744073709551607", "non_arbitrage_net_buy_volume": "7",
        "total_net_buy_volume": "18446744073709551614", "report_day_net_buy_volume": "18446744073709551610",
    }


@pytest.mark.parametrize("has_prior_records", [True, False])
def test_missing_report_day_and_empty_provider_data(get_review, has_prior_records):
    get, lookup, _ = get_review
    prior = DAY - timedelta(days=2)
    lookup.records = [record(prior, 3, -3)] if has_prior_records else []

    status, payload = get(PATH)

    assert status == 200
    assert lookup.calls == [(SYMBOL, DAY)]
    assert payload["data_state"] == ("REPORT_DAY_MISSING" if has_prior_records else "NO_DATA")
    assert payload["report_day_record_state"] == "MISSING"
    assert payload["fetched_at_kst"].endswith("+09:00")
    if has_prior_records:
        assert payload["aggregates"]["last_date"] == str(prior)
        assert payload["aggregates"]["report_day_net_buy_volume"] is None
        assert payload["aggregates"]["total_net_buy_volume"] == "0"
    else:
        assert payload["records"] == []
        assert payload["aggregates"] is None


def test_empty_candidate_date_and_unapproved_or_malformed_symbols_make_no_calls(get_review):
    get, lookup, _ = get_review
    old_date = str(DAY - timedelta(days=1))
    assert get(f"/api/operator-review?date={old_date}", SAME_ORIGIN)[1]["program_trade_candidates"] == []
    status, payload = get(PATH.replace(str(DAY), old_date))
    assert (status, payload["data_state"], payload["fetched_at_kst"]) == (200, "NO_CANDIDATES", None)
    for symbol in ("000011", "999999", "0102N0"):
        status, payload = get(PATH.replace(SYMBOL, symbol))
        assert (status, payload["data_state"]) == (403, "NOT_CANDIDATE")
    for malformed in (
        PATH.replace(SYMBOL, "AAPL"), PATH.replace(SYMBOL, "000003%2f.."),
        PATH.replace(str(DAY), "2026-02-30"), PATH + "&symbol=000003", PATH + "&count=100",
        PATH + "&url=https://example.com", PATH.replace(SYMBOL, ""),
    ):
        status, payload = get(malformed)
        assert (status, payload["data_state"]) == (400, "INVALID_REQUEST")
    assert lookup.calls == []


def test_program_trades_reuses_the_loopback_action_boundary(get_review):
    get, lookup, authority = get_review
    rejected = (
        {},
        {**ACTION, "Host": "example.com"},
        {**ACTION, "Origin": "https://example.com"},
        {**ACTION, "Sec-Fetch-Site": "none"},
        {**ACTION, "X-Operator-Review-Action": "investor-rankings"},
        {**ACTION, "Forwarded": "for=192.0.2.8"},
        {**ACTION, "X-Forwarded-Proto": "https"},
        {**ACTION, "CF-Connecting-IP": "192.0.2.8"},
    )
    for headers in rejected:
        assert get(PATH, headers)[0] == 403
    assert get(f"http://{authority}{PATH}")[0] == 403
    assert get(PATH, method="POST")[0] == 405
    assert lookup.calls == []
    assert get(PATH, {**ACTION, "Origin": f"http://{authority}"})[0] == 200
    assert lookup.calls == [(SYMBOL, DAY)]


@pytest.mark.parametrize(("code", "status", "state", "retry_after"), [
    ("toss_authentication_failed", HTTPStatus.BAD_GATEWAY, "AUTH_ERROR", None),
    ("toss_permission_denied", HTTPStatus.BAD_GATEWAY, "PERMISSION_DENIED", None),
    ("toss_rate_limited", HTTPStatus.TOO_MANY_REQUESTS, "RATE_LIMITED", 9),
    ("toss_lookup_busy", HTTPStatus.TOO_MANY_REQUESTS, "LOOKUP_BUSY", None),
    ("toss_invalid_response", HTTPStatus.BAD_GATEWAY, "INVALID_RESPONSE", None),
    ("toss_api_error", HTTPStatus.BAD_GATEWAY, "PROVIDER_ERROR", None),
])
def test_toss_failures_have_distinct_states_without_projecting_data(get_review, code, status, state, retry_after):
    get, lookup, _ = get_review
    lookup.failure = InvestorRankingsUnavailable(code, status, retry_after=retry_after)

    actual_status, payload = get(PATH)

    assert (actual_status, payload["data_state"]) == (status, state)
    assert lookup.calls == [(SYMBOL, DAY)]
    assert payload.get("retry_after_seconds") == retry_after
    assert payload["report_day_record_state"] == "UNKNOWN"
    assert payload["records"] == []
    assert payload["aggregates"] is None
    assert payload["fetched_at_kst"] is None


def test_program_lookup_is_disabled_by_default(stored_review):
    config, _ = stored_review
    status, _, body = review._route_operator_review_request("GET", PATH, config, program_action=True)
    assert (status, json.loads(body)["data_state"]) == (503, "DISABLED")


def test_missing_database_reports_unavailable_and_does_not_create_a_file(tmp_path):
    config = SimpleNamespace(db_path=tmp_path / "missing.db", timezone="Asia/Seoul")
    lookup = ProgramLookup()
    status, _, body = review._route_operator_review_request(
        "GET", PATH, config, investor_rankings=lookup, program_action=True,
    )
    assert (status, json.loads(body)["data_state"]) == (503, "STORED_DATA_UNAVAILABLE")
    base_status, _, _ = review._route_operator_review_request("GET", f"/api/operator-review?date={DAY}", config)
    assert base_status == 503
    assert not config.db_path.exists()
    assert lookup.calls == []


def test_program_lookup_route_is_absent_from_python_web_view(tmp_path):
    config = SimpleNamespace(root_dir=tmp_path, access_code_path=tmp_path / "absent-access-code")
    handler = cli._make_web_view_handler(config, None, limit=5, toss_quote_provider=object())
    with review.ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        connection = HTTPConnection(*server.server_address, timeout=3)
        try:
            connection.request("GET", PATH, headers=ACTION)
            response = connection.getresponse()
            assert response.status == 404
            assert b"program-trades" not in response.read()
        finally:
            connection.close()
            server.shutdown()
            thread.join(timeout=3)


def test_stored_alphanumeric_krx_report_candidate_can_be_looked_up(tmp_path):
    symbol = "0101N0"
    config = SimpleNamespace(db_path=tmp_path / "reports.db", timezone="Asia/Seoul", holiday_overrides=())
    repository = StockMonitorRepository(config.db_path, timezone=config.timezone)
    repository.initialize()
    published = datetime.combine(DAY, datetime.min.time())
    repository.insert_reports([Report("Sample", "Report", "Broker", published, published, DAY, symbol)])
    repository.rebuild_daily_summaries(DAY)
    before = config.db_path.read_bytes()

    status, _, body = review._route_operator_review_request(
        "GET", f"/api/operator-review?date={DAY}", config, same_origin_fetch=True,
    )
    assert status == HTTPStatus.OK
    assert [candidate["stock_code"] for candidate in json.loads(body)["program_trade_candidates"]] == [symbol]

    lookup = ProgramLookup()
    status, _, body = review._route_operator_review_request(
        "GET", PATH.replace(SYMBOL, symbol), config, investor_rankings=lookup, program_action=True,
    )
    assert status == HTTPStatus.OK
    assert json.loads(body)["data_state"] == "NO_DATA"
    assert lookup.calls == [(symbol, DAY)]
    assert config.db_path.read_bytes() == before

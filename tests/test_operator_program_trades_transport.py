from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from io import BytesIO
from threading import Event
from urllib.error import HTTPError, URLError

import pytest

from stock_monitor.fetch import toss_openapi
from stock_monitor.operator_investor_rankings import InvestorRankingsUnavailable, TossInvestorRankingsLookup


DAY = date(2026, 10, 20)
ACCESS_TOKEN = "mock-private-access-token"
CLIENT_SECRET = "mock-private-client-secret"


def trade_record(day: str, *, buy: str = "100", sell: str = "40") -> dict[str, object]:
    return {
        "date": day,
        "arbitrage": {"buyVolume": buy, "sellVolume": sell, "netBuyVolume": str(int(buy) - int(sell))},
        "nonArbitrage": {"buyVolume": "20", "sellVolume": "50", "netBuyVolume": "-30"},
    }


def program_result(*records: dict[str, object]) -> dict[str, object]:
    return {"records": list(records), "nextUntil": None}


class FakeResponse(BytesIO):
    headers = {}


class ProgramTransport:
    def __init__(self, result: object):
        self.result = result
        self.requests = []

    def __call__(self, http_request, *, timeout):
        self.requests.append(http_request)
        assert timeout == 5
        return FakeResponse(json.dumps({"result": self.result}).encode())


@pytest.mark.parametrize("symbol", ["005930", "0101N0"])
def test_fetch_program_trades_uses_fixed_count_and_parses_exact_integer_values(symbol):
    large_volume = "900719925474099300000000000000"
    payload = program_result(trade_record(DAY.isoformat(), buy=large_volume, sell="0"))
    payload["nextUntil"] = "2026-10-19"
    transport = ProgramTransport(payload)

    records = toss_openapi.fetch_toss_program_trades(
        base_url=toss_openapi.TOSS_OPENAPI_BASE_URL,
        access_token=ACCESS_TOKEN,
        symbol=symbol,
        until=DAY,
        timeout_seconds=5,
        live_enabled=True,
        urlopen=transport,
    )

    assert len(records) == 1
    assert records[0].date == DAY
    assert records[0].arbitrage.buy_volume == int(large_volume)
    assert records[0].arbitrage.net_buy_volume == int(large_volume)
    (http_request,) = transport.requests
    assert http_request.full_url == (
        f"https://openapi.tossinvest.com/api/v1/stocks/{symbol}/program-trades?count=10&until=2026-10-20"
    )
    assert http_request.get_method() == "GET"
    assert http_request.get_header("Authorization") == f"Bearer {ACCESS_TOKEN}"


def test_fetch_program_trades_accepts_optional_next_until_and_empty_results():
    transport = ProgramTransport({"records": []})

    records = toss_openapi.fetch_toss_program_trades(
        base_url=toss_openapi.TOSS_OPENAPI_BASE_URL,
        access_token=ACCESS_TOKEN,
        symbol="005930",
        until=DAY,
        timeout_seconds=5,
        live_enabled=True,
        urlopen=transport,
    )

    assert records == ()


def test_fetch_program_trades_allows_ten_records_and_rejects_an_eleventh():
    ten_records = [trade_record((DAY - timedelta(days=index)).isoformat()) for index in range(10)]
    transport = ProgramTransport(program_result(*ten_records))

    records = toss_openapi.fetch_toss_program_trades(
        base_url=toss_openapi.TOSS_OPENAPI_BASE_URL,
        access_token=ACCESS_TOKEN,
        symbol="005930",
        until=DAY,
        timeout_seconds=5,
        live_enabled=True,
        urlopen=transport,
    )

    assert len(records) == 10
    transport = ProgramTransport(program_result(*ten_records, trade_record("2026-10-10")))
    with pytest.raises(toss_openapi.TossOpenApiValidationError):
        toss_openapi.fetch_toss_program_trades(
            base_url=toss_openapi.TOSS_OPENAPI_BASE_URL,
            access_token=ACCESS_TOKEN,
            symbol="005930",
            until=DAY,
            timeout_seconds=5,
            live_enabled=True,
            urlopen=transport,
        )


@pytest.mark.parametrize(
    "records",
    [
        [trade_record("2026-10-21")],
        [trade_record("2026-10-19"), trade_record("2026-10-20")],
        [trade_record("2026-10-20"), trade_record("2026-10-20")],
        [{**trade_record("2026-10-20"), "arbitrage": {"buyVolume": "-1", "sellVolume": "0", "netBuyVolume": "-1"}}],
        [{**trade_record("2026-10-20"), "arbitrage": {"buyVolume": "5", "sellVolume": "2", "netBuyVolume": "4"}}],
        [{**trade_record("2026-10-20"), "arbitrage": {"buyVolume": "1e3", "sellVolume": "0", "netBuyVolume": "1000"}}],
        [{**trade_record("2026-10-20"), "unknown": "field"}],
        [{**trade_record("2026-10-20"), "nonArbitrage": {"buyVolume": "1", "sellVolume": "0"}}],
    ],
)
def test_fetch_program_trades_rejects_invalid_or_out_of_range_records(records):
    transport = ProgramTransport(program_result(*records))

    with pytest.raises(toss_openapi.TossOpenApiValidationError):
        toss_openapi.fetch_toss_program_trades(
            base_url=toss_openapi.TOSS_OPENAPI_BASE_URL,
            access_token=ACCESS_TOKEN,
            symbol="005930",
            until=DAY,
            timeout_seconds=5,
            live_enabled=True,
            urlopen=transport,
        )


@pytest.mark.parametrize("symbol", ["AAPL", "ABCDEF", "005930?x=1", "12345", "1234567", "０１２３４５"])
def test_fetch_program_trades_rejects_non_korean_or_injected_symbols_before_transport(symbol):
    transport = ProgramTransport(program_result())

    with pytest.raises(toss_openapi.TossOpenApiSafetyError):
        toss_openapi.fetch_toss_program_trades(
            base_url=toss_openapi.TOSS_OPENAPI_BASE_URL,
            access_token=ACCESS_TOKEN,
            symbol=symbol,
            until=DAY,
            timeout_seconds=5,
            live_enabled=True,
            urlopen=transport,
        )

    assert transport.requests == []


def test_program_trades_endpoint_is_not_a_generic_probe_selector():
    with pytest.raises(toss_openapi.TossOpenApiSafetyError):
        toss_openapi.resolve_toss_readonly_endpoint("stock-program-trades")


class SharedSessionTransport:
    def __init__(self, *, program_failure=None, program_response=None):
        self.requests = []
        self.program_failure = program_failure
        self.program_response = program_response

    def __call__(self, http_request, *, timeout):
        self.requests.append(http_request)
        if http_request.get_method() == "POST":
            assert CLIENT_SECRET in http_request.data.decode()
            return FakeResponse(json.dumps({
                "access_token": ACCESS_TOKEN,
                "token_type": "Bearer",
                "expires_in": 3600,
            }).encode())
        assert http_request.get_header("Authorization") == f"Bearer {ACCESS_TOKEN}"
        if "/program-trades?" in http_request.full_url and self.program_failure is not None:
            if isinstance(self.program_failure, Exception):
                raise self.program_failure
            code, retry_after = self.program_failure
            raise HTTPError(http_request.full_url, code, "", {"Retry-After": retry_after}, BytesIO(b"{}"))
        if "/program-trades?" in http_request.full_url:
            result = (
                self.program_response
                if self.program_response is not None
                else program_result(trade_record(DAY.isoformat()))
            )
        else:
            result = {
                investor: {"rankedAt": None, "netBuyRankings": [], "netSellRankings": []}
                for investor in ("foreigner", "institution", "individual")
            }
        return FakeResponse(json.dumps({"result": result}).encode())


def build_lookup(transport, clock=lambda: 100.0):
    return TossInvestorRankingsLookup(
        toss_openapi.TossOpenApiLabConfig(
            "mock-client", CLIENT_SECRET, True, toss_openapi.TOSS_OPENAPI_BASE_URL, 5,
        ),
        confirm_token_reissue=True,
        urlopen=transport,
        clock=clock,
    )


def test_program_trades_and_rankings_share_token_and_keep_rate_groups_separate():
    transport = SharedSessionTransport()
    lookup = build_lookup(transport)

    program_records = lookup.program_trades("0101N0", DAY)
    rankings = lookup()

    assert len(program_records) == 1 and rankings["foreigner"].ranked_at is None
    assert [request.get_method() for request in transport.requests] == ["POST", "GET", "GET"]
    assert sum(request.get_method() == "POST" for request in transport.requests) == 1
    assert "/0101N0/program-trades?count=10&until=2026-10-20" in transport.requests[1].full_url
    assert "/rankings/investor-trading?count=10" in transport.requests[2].full_url


def test_program_rate_limit_does_not_block_investor_rankings():
    now = [100.0]
    transport = SharedSessionTransport(program_failure=(429, "7"))
    lookup = build_lookup(transport, clock=lambda: now[0])

    with pytest.raises(InvestorRankingsUnavailable) as failure:
        lookup.program_trades("005930", DAY)

    assert failure.value.status == 429 and failure.value.retry_after == 7
    assert lookup()["foreigner"].ranked_at is None
    with pytest.raises(InvestorRankingsUnavailable) as cooldown:
        lookup.program_trades("005930", DAY)
    assert cooldown.value.status == 429 and cooldown.value.retry_after == 7
    assert [request.get_method() for request in transport.requests] == ["POST", "GET", "GET"]


def test_program_malformed_success_is_mapped_to_invalid_response():
    transport = SharedSessionTransport(program_response={"records": [{"date": "invalid"}]})
    lookup = build_lookup(transport)
    with pytest.raises(InvestorRankingsUnavailable) as failure:
        lookup.program_trades("005930", DAY)

    assert str(failure.value) == "toss_invalid_response"
    assert failure.value.status == 502
    assert [request.get_method() for request in transport.requests] == ["POST", "GET"]


@pytest.mark.parametrize(("transport_error", "expected_code"), [
    ((401, None), "toss_authentication_failed"),
    ((403, None), "toss_permission_denied"),
    (TimeoutError("private transport error"), "toss_api_error"),
    (URLError("private transport error"), "toss_api_error"),
])
def test_program_transport_failures_are_classified_without_retry(transport_error, expected_code):
    transport = SharedSessionTransport(program_failure=transport_error)
    lookup = build_lookup(transport)

    with pytest.raises(InvestorRankingsUnavailable, match=f"^{expected_code}$") as failure:
        lookup.program_trades("005930", DAY)

    assert failure.value.status == 502
    if expected_code == "toss_authentication_failed":
        with pytest.raises(InvestorRankingsUnavailable, match="^toss_authentication_failed$"):
            lookup()
    assert [request.get_method() for request in transport.requests] == ["POST", "GET"]


def test_program_lookup_blocks_duplicate_and_cross_group_concurrent_requests():
    started = Event()
    finish = Event()
    transport = SharedSessionTransport()

    def holding_transport(request, *, timeout):
        if "/program-trades?" in request.full_url:
            started.set()
            assert finish.wait(timeout=5)
        return transport(request, timeout=timeout)

    lookup = build_lookup(holding_transport)
    with ThreadPoolExecutor(max_workers=1) as worker:
        running = worker.submit(lookup.program_trades, "005930", DAY)
        try:
            assert started.wait(timeout=5)
            for attempt in (lookup, lambda: lookup.program_trades("005930", DAY)):
                with pytest.raises(InvestorRankingsUnavailable, match="^toss_lookup_busy$") as busy:
                    attempt()
                assert busy.value.status == 429
        finally:
            finish.set()
        assert len(running.result(timeout=5)) == 1

    assert [request.get_method() for request in transport.requests] == ["POST", "GET"]


def test_program_success_envelope_cannot_contain_provider_error():
    oauth = SharedSessionTransport()

    def transport(http_request, *, timeout):
        if http_request.get_method() == "GET":
            return FakeResponse(b'{"result":{"records":[]},"error":{"code":"internal-error"}}')
        return oauth(http_request, timeout=timeout)

    lookup = build_lookup(transport)
    with pytest.raises(InvestorRankingsUnavailable, match="^toss_invalid_response$"):
        lookup.program_trades("005930", DAY)

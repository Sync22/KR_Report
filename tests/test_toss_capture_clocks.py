import json
from datetime import date, datetime, timedelta
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest

import stock_monitor.cli as cli_module
import stock_monitor.toss_openapi_web_view as toss_web_view
from stock_monitor.config import RuntimeConfig
from stock_monitor.db.repository import StockMonitorRepository
from stock_monitor.fetch.toss_openapi import TOSS_OPENAPI_BASE_URL, TossOpenApiLabConfig
from stock_monitor.models import Report


BUSINESS_DATE = date(2026, 7, 10)
KST = ZoneInfo("Asia/Seoul")
CANDIDATES = (("000660", "SK하이닉스"), ("005930", "삼성전자"), ("035420", "NAVER"))


class SequenceDateTime(datetime):
    default_value: datetime = datetime(2026, 7, 10, 20, 5, tzinfo=KST)
    next_value: datetime | None = None

    @classmethod
    def now(cls, tz=None):
        value = cls.next_value or cls.default_value
        cls.next_value = None
        return value.astimezone(tz) if tz is not None else value


def _clock(hour: int, minute: int, second: int = 0) -> datetime:
    return datetime(2026, 7, 10, hour, minute, second, tzinfo=KST)


def test_toss_source_clock_preserves_naive_time_but_rejects_date_only_and_separator_injection():
    assert cli_module._toss_source_timestamp("2026-07-10T20:00:00") == "2026-07-10T20:00:00"
    assert cli_module._toss_source_timestamp("2026-07-10T20:00:00+09:00") == "2026-07-10T20:00:00+09:00"
    assert cli_module._toss_source_timestamp("2026-07-10") is None
    assert cli_module._toss_source_timestamp("2026-07-10;20:00:00") is None


def _repository_with_candidates(tmp_path, candidates=CANDIDATES):
    config = RuntimeConfig.from_env(root_dir=tmp_path)
    repository = StockMonitorRepository(config.db_path, timezone=config.timezone)
    repository.initialize()
    repository.insert_reports([
        Report(
            business_date=BUSINESS_DATE,
            stock_name=name,
            stock_code=code,
            title=f"{name} 저장 리포트",
            broker_name="테스트증권",
            published_at=datetime(2026, 7, 10, 9, 0),
            collected_at=datetime(2026, 7, 10, 9, 1),
            source_id=f"toss-clock-{code}",
            identity_key=f"toss-clock-{code}",
        )
        for code, name in candidates
    ])
    repository.rebuild_daily_summaries(BUSINESS_DATE)
    return config, repository


@pytest.mark.parametrize("scheduled", [True, False])
def test_priority_baseline_uses_each_probe_response_receipt_time_and_records_manual_runs(
    tmp_path, monkeypatch, capsys, scheduled,
):
    config, repository = _repository_with_candidates(tmp_path)
    SequenceDateTime.default_value = _clock(20, 5)
    SequenceDateTime.next_value = None
    monkeypatch.setattr(cli_module, "datetime", SequenceDateTime)
    probe_batches: list[tuple[str, ...]] = []

    class FakeTossConfig:
        live_enabled = True
        client_id = "client"
        client_secret = "secret"
        base_url = "https://example.test"
        timeout_seconds = 1.0

    def fake_probe(**kwargs):
        symbols = tuple(kwargs["symbols"])
        probe_batches.append(symbols)
        SequenceDateTime.next_value = _clock(20, 5, 10 + len(probe_batches) * 10)
        return {
            "result": [
                {
                    "symbol": symbol,
                    "lastPrice": 100_000,
                    "currency": "KRW",
                    "timestamp": (
                        "invalid;source-clock" if symbol == "035420"
                        else "2026-07-10T20:00:00" if symbol == "000660"
                        else "2026-07-10T20:00:00+09:00"
                    ),
                }
                for symbol in (*symbols, "999999")
            ],
            "rate_limit": {},
            "token_expires_in": 3600,
        }

    monkeypatch.setattr(
        cli_module.TossOpenApiLabConfig,
        "from_env",
        classmethod(lambda cls, *_args: FakeTossConfig()),
    )
    monkeypatch.setattr(cli_module, "run_toss_readonly_probe", fake_probe)

    assert cli_module._run_toss_priority_baseline_collect(
        config,
        repository,
        business_date=BUSINESS_DATE,
        baseline_time="20:00",
        live=True,
        confirm_token_reissue=True,
        confirm_save=True,
        scheduled=scheduled,
        as_json=True,
    ) == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["quote_count"] == 3
    assert payload["saved_count"] == 3

    rows = {
        row.stock_code: row
        for row in repository.list_toss_priority_quote_baselines(
            business_date=BUSINESS_DATE,
            stock_codes=[code for code, _ in CANDIDATES],
            baseline_time="20:00",
        )
    }
    for index, batch in enumerate(probe_batches):
        received_at = _clock(20, 5, 20 + index * 10)
        assert all(rows[stock_code].fetched_at == received_at for stock_code in batch)
    event = repository.list_operation_events(
        component="toss-priority-baseline",
        event_type="collect" if scheduled else "manual-collect",
        business_date=BUSINESS_DATE,
        limit=1,
    )[0]
    serialized = cli_module._extract_detail_field(event.detail, "baseline_field_receipts")
    assert serialized is not None
    assert ";" not in serialized
    receipts = json.loads(serialized)
    assert len(probe_batches) == 2
    assert receipts["000660"]["source_observed_at"] == "2026-07-10T20:00:00"
    assert receipts["035420"]["source_observed_at"] is None


@pytest.mark.parametrize("scheduled", [True, False])
@pytest.mark.parametrize("candidates", [CANDIDATES, ()], ids=["candidates", "empty"])
def test_market_context_event_records_only_this_run_candidate_fields_and_batch_clocks(
    tmp_path, monkeypatch, capsys, candidates, scheduled,
):
    config, repository = _repository_with_candidates(tmp_path, candidates)
    SequenceDateTime.default_value = _clock(20, 5, 6)
    SequenceDateTime.next_value = None
    monkeypatch.setattr(cli_module, "datetime", SequenceDateTime)
    quote_batches: list[tuple[str, ...]] = []

    class FakeProvider:
        def get_market_context(self, **_kwargs):
            SequenceDateTime.next_value = _clock(20, 5, 1)
            return {
                "live_fetch": True,
                "ranked_at": "2026-07-10T20:00:00+09:00",
                "fetched_at": "2026-07-10T20:00:03+09:00",
                "rankings": [{
                    "rank": 1,
                    "symbol": "005930",
                    "tradingAmount": 1_000,
                    "tradingVolume": 100,
                    "price": {"lastPrice": 70_000, "basePrice": 69_000, "changeRate": 0.01},
                }],
                "stock_names": {"005930": "삼성전자"},
                "stock_markets": {"005930": "KOSPI"},
                "stock_security_types": {"005930": "STOCK"},
                "stock_metadata_available": True,
                "etf_symbols": [],
                "market_prices": [],
                "market_price_changes": {},
                "investor_flow": {},
            }

        def get_stock_universe(self):
            SequenceDateTime.next_value = _clock(20, 5, 2)
            return {"available": False, "items": [], "market_counts": {}}

        def get_quotes(self, *, symbols, **_kwargs):
            quote_batches.append(tuple(symbols))
            SequenceDateTime.next_value = _clock(20, 5, 10 + len(quote_batches) * 10)
            quotes = []
            investor_items = []
            for symbol in symbols:
                quotes.append({
                    "symbol": symbol,
                    "lastPrice": 80_000 if symbol == "005930" else 60_000,
                    "currency": "KRW",
                    "timestamp": (
                        "2026-07-10T20:01:00+09:00"
                        if symbol != "000660"
                        else "invalid;source-clock"
                    ),
                })
                investor_items.append({
                    "symbol": symbol,
                    "updated_at": None if symbol == "000660" else "2026-07-10T20:02:00+09:00",
                    "foreigner_net_buy_volume": 120,
                    "institution_net_buy_volume": -30,
                })
            return {
                "quotes": quotes,
                "investor_trading": {"items": investor_items},
            }

    monkeypatch.setattr(
        cli_module,
        "_collect_after_close_top2_news",
        lambda *_args, **_kwargs: {"status": "skipped"},
    )
    assert cli_module._run_toss_market_context_capture(
        config,
        repository,
        business_date=BUSINESS_DATE,
        live=True,
        confirm_token_reissue=True,
        confirm_save=True,
        scheduled=scheduled,
        as_json=True,
        toss_provider=FakeProvider(),
    ) == 0
    capsys.readouterr()

    event = repository.list_operation_events(
        component="toss-market-context",
        event_type="capture" if scheduled else "manual-capture",
        business_date=BUSINESS_DATE,
        limit=1,
    )[0]
    serialized = cli_module._extract_detail_field(event.detail, "candidate_field_receipts")
    assert serialized is not None
    assert ";" not in serialized
    receipts = json.loads(serialized)
    if not candidates:
        assert quote_batches == []
        assert receipts == {}
        return

    assert quote_batches == [("000660", "005930"), ("035420",)]
    assert receipts["005930"] == {
        "market_price": {
            "value": 70_000,
            "source": "toss_openapi",
            "received_at": _clock(20, 5, 1).isoformat(),
            "source_observed_at": "2026-07-10T20:00:00+09:00",
        },
        "turnover": {
            "value": 1_000,
            "source": "toss_openapi",
            "received_at": _clock(20, 5, 1).isoformat(),
            "source_observed_at": "2026-07-10T20:00:00+09:00",
        },
        "baseline": {
            "value": 80_000,
            "source": "toss_openapi",
            "received_at": _clock(20, 5, 20).isoformat(),
            "source_observed_at": "2026-07-10T20:01:00+09:00",
        },
        "foreigner_flow": {
            "value": 120,
            "source": "toss_openapi",
            "received_at": _clock(20, 5, 20).isoformat(),
            "source_observed_at": "2026-07-10T20:02:00+09:00",
        },
        "institution_flow": {
            "value": -30,
            "source": "toss_openapi",
            "received_at": _clock(20, 5, 20).isoformat(),
            "source_observed_at": "2026-07-10T20:02:00+09:00",
        },
    }
    assert receipts["000660"] == {
        "market_price": {
            "value": 60_000,
            "source": "toss_openapi",
            "received_at": _clock(20, 5, 20).isoformat(),
            "source_observed_at": None,
        },
        "turnover": None,
        "baseline": {
            "value": 60_000,
            "source": "toss_openapi",
            "received_at": _clock(20, 5, 20).isoformat(),
            "source_observed_at": None,
        },
        "foreigner_flow": {
            "value": 120,
            "source": "toss_openapi",
            "received_at": _clock(20, 5, 20).isoformat(),
            "source_observed_at": None,
        },
        "institution_flow": {
            "value": -30,
            "source": "toss_openapi",
            "received_at": _clock(20, 5, 20).isoformat(),
            "source_observed_at": None,
        },
    }
    assert receipts["035420"]["baseline"]["received_at"] == _clock(20, 5, 30).isoformat()
    assert receipts["035420"]["foreigner_flow"]["received_at"] == _clock(20, 5, 30).isoformat()
    assert receipts["035420"]["market_price"]["received_at"] == _clock(20, 5, 30).isoformat()


def test_toss_quote_provider_keeps_each_http_receipt_private_until_requested(monkeypatch):
    class ProviderDateTime(datetime):
        values = [_clock(20, 0, 1), _clock(20, 0, 2), _clock(20, 0, 3), _clock(20, 0, 4)]
        index = 0

        @classmethod
        def now(cls, tz=None):
            value = cls.values[cls.index]
            cls.index += 1
            return value.astimezone(tz) if tz is not None else value

    monkeypatch.setattr(toss_web_view, "datetime", ProviderDateTime)
    config = TossOpenApiLabConfig(
        client_id="client",
        client_secret="secret",
        live_enabled=True,
        base_url=TOSS_OPENAPI_BASE_URL,
        timeout_seconds=1,
    )

    def fetch(**kwargs):
        endpoint = kwargs["endpoint"].key
        if endpoint == "prices":
            return SimpleNamespace(
                result=[
                    {"symbol": symbol, "timestamp": "2026-07-10T20:00:00", "lastPrice": 100}
                    for symbol in ("005930", "000660")
                ],
                rate_limit={},
            )
        symbol = kwargs["params"]["symbol"]
        return SimpleNamespace(
            result={"records": [{
                "date": "2026-07-10",
                "updatedAt": "2026-07-10T19:59:00",
                "foreigner": {"netBuyVolume": 10},
                "institution": {"netBuyVolume": -5},
            }]},
            rate_limit={},
        )

    provider = cli_module.TossPriorityQuoteProvider(
        config=config,
        issue_token=lambda **_kwargs: SimpleNamespace(access_token="token-value"),
        fetch_quotes=fetch,
        clock=lambda: 0.0,
    )
    captured = provider.get_quotes(
        priority_date=BUSINESS_DATE,
        symbols=("005930", "000660"),
        include_investor_trading=True,
        capture_receipts=True,
    )
    assert captured["_capture_receipts"] == {
        "price_received_at": "2026-07-10T20:00:01.000000+09:00",
        "investor_received_at_by_symbol": {
            "005930": "2026-07-10T20:00:02.000000+09:00",
            "000660": "2026-07-10T20:00:03.000000+09:00",
        },
    }
    public = provider.get_quotes(
        priority_date=BUSINESS_DATE,
        symbols=("005930", "000660"),
        include_investor_trading=True,
    )
    assert "_capture_receipts" not in public
    assert public["quotes"] == captured["quotes"]


def test_toss_market_context_provider_records_ranking_response_receipt_privately(monkeypatch):
    class ProviderDateTime(datetime):
        values = [_clock(20, 0, 1), _clock(20, 0, 2)]
        index = 0

        @classmethod
        def now(cls, tz=None):
            value = cls.values[cls.index]
            cls.index += 1
            return value.astimezone(tz) if tz is not None else value

    monkeypatch.setattr(toss_web_view, "datetime", ProviderDateTime)
    config = TossOpenApiLabConfig(
        client_id="client",
        client_secret="secret",
        live_enabled=True,
        base_url=TOSS_OPENAPI_BASE_URL,
        timeout_seconds=1,
    )

    def fetch(**kwargs):
        endpoint = kwargs["endpoint"].key
        if endpoint == "ranking-kr-top20":
            result = {"rankedAt": "2026-07-10T19:59:00", "rankings": [
                {"rank": 1, "symbol": "005930", "currency": "KRW", "price": {"lastPrice": 100}},
            ]}
        elif endpoint == "market-ranking-stocks":
            result = [{"symbol": "005930", "name": "Samsung", "securityType": "STOCK"}]
        elif endpoint.startswith("market-indicator-") and endpoint.endswith("-daily-candles"):
            result = {"candles": []}
        elif endpoint.startswith("market-investor-"):
            result = {"records": []}
        else:
            result = []
        return SimpleNamespace(result=result, rate_limit={})

    provider = cli_module.TossPriorityQuoteProvider(
        config=config,
        issue_token=lambda **_kwargs: SimpleNamespace(access_token="token-value"),
        fetch_quotes=fetch,
        clock=lambda: 0.0,
    )
    captured = provider.get_market_context(
        reference_date=BUSINESS_DATE,
        priority_symbols=("005930",),
        capture_receipts=True,
    )
    assert captured["_capture_receipts"] == {
        "ranking_received_at": "2026-07-10T20:00:01.000000+09:00",
    }
    public = provider.get_market_context(reference_date=BUSINESS_DATE, priority_symbols=("005930",))
    assert "_capture_receipts" not in public
    assert public["rankings"] == captured["rankings"]

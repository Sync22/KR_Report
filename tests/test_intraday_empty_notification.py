from dataclasses import replace
from datetime import date, datetime

import pytest

import stock_monitor.cli as cli_module
from stock_monitor.config import RuntimeConfig
from stock_monitor.db.repository import StockMonitorRepository
from stock_monitor.fetch.naver_stock_quote import StockQuoteSnapshot
from stock_monitor.models import Opinion, Report, StockMetadata


def _report(
    *,
    title: str = "recovery visible",
    broker_name: str = "NH",
    source_id: str = "91999",
    identity_key: str = "identity-1",
    target_price_value: int = 92_000,
) -> Report:
    return Report(
        stock_name="Samsung Electronics",
        stock_code="005930",
        title=title,
        broker_name=broker_name,
        published_at=datetime(2026, 4, 24, 9, 0, 0),
        collected_at=datetime(2026, 4, 24, 9, 30, 0),
        business_date=date(2026, 4, 24),
        target_price_raw=str(target_price_value),
        target_price_value=target_price_value,
        opinion_raw="Buy",
        opinion_normalized=Opinion.BUY.value,
        source_url=f"https://stock.naver.com/research/company/{source_id}",
        source_id=source_id,
        identity_key=identity_key,
    )


def _inspection(row_count: int) -> object:
    return type(
        "Inspection",
        (),
        {
            "api_pages_fetched": 1,
            "api_items": [{} for _ in range(row_count)],
            "candidate_rows": [object() for _ in range(row_count)],
            "api_item_parse_error_count": 0,
            "source_mode": "naver_api",
            "api_response_unverified": False,
        },
    )()


def _config_and_repository(tmp_path, monkeypatch) -> tuple[RuntimeConfig, StockMonitorRepository]:
    monkeypatch.delenv("STOCK_MONITOR_DB_PATH", raising=False)
    monkeypatch.setenv("STOCK_MONITOR_TELEGRAM_BOT_TOKEN", "test-token")
    monkeypatch.setenv("STOCK_MONITOR_TELEGRAM_CHAT_ID", "chat-1")
    config = RuntimeConfig.from_env(root_dir=tmp_path)
    config.ensure_runtime_dirs()
    repository = StockMonitorRepository(config.db_path, timezone=config.timezone)
    repository.initialize()
    return config, repository


def test_manual_poll_does_not_send_intraday_empty_notification_when_no_new_reports(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    repository.insert_reports([_report()], queue_intraday_alerts=False)

    monkeypatch.setattr(cli_module, "fetch_reports", lambda *_args, **_kwargs: ([_report()], _inspection(1)))

    process_calls: list[object] = []
    monkeypatch.setattr(
        cli_module,
        "_run_process_intraday_alerts",
        lambda *_args, **_kwargs: process_calls.append(_kwargs) or 0,
    )

    result = cli_module._run_manual_poll(
        config,
        repository,
        limit=50,
        dry_run=False,
        inspect_only=False,
        headless=True,
        send_intraday_alert=True,
    )

    assert result == 0
    assert len(process_calls) == 1
    assert repository.list_recent_deliveries(limit=10) == []


def test_manual_poll_retries_pending_intraday_batches_before_empty_notification(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    repository.insert_reports([_report()], queue_intraday_alerts=True)

    monkeypatch.setattr(cli_module, "fetch_reports", lambda *_args, **_kwargs: ([_report()], _inspection(1)))

    process_calls: list[object] = []
    monkeypatch.setattr(
        cli_module,
        "_run_process_intraday_alerts",
        lambda _config, _repository, **_kwargs: process_calls.append(_kwargs) or 1,
    )

    result = cli_module._run_manual_poll(
        config,
        repository,
        limit=50,
        dry_run=False,
        inspect_only=False,
        headless=True,
        send_intraday_alert=True,
    )

    assert result == 0
    assert len(process_calls) == 1


def test_manual_poll_cli_exits_nonzero_when_intraday_delivery_fails(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    monkeypatch.setattr(cli_module.RuntimeConfig, "from_env", lambda *_args, **_kwargs: config)
    monkeypatch.setattr(cli_module, "fetch_reports", lambda *_args, **_kwargs: ([_report()], _inspection(1)))

    def fail_send(*_args, **_kwargs):
        raise RuntimeError("telegram unavailable")

    monkeypatch.setattr(cli_module, "send_telegram_message", fail_send)

    result = cli_module.main(["manual-poll", "--send-intraday-alert"])

    assert result == 1
    assert repository.list_operation_events(
        component="intraday",
        event_type="send",
        business_date=date(2026, 4, 24),
        status="failed",
        limit=1,
    )


@pytest.mark.parametrize(
    ("hour", "expected"),
    [
        (8, True),
        (9, True),
        (15, True),
        (16, False),
    ],
)
def test_scheduled_intraday_briefing_time_allows_only_0830_through_1530(hour: int, expected: bool) -> None:
    scheduled_at = datetime(2026, 4, 24, hour, 30, tzinfo=cli_module.ZoneInfo("Asia/Seoul"))

    assert cli_module._is_scheduled_intraday_briefing_time(scheduled_at) is expected


def test_scheduled_poll_outside_hourly_delivery_window_collects_without_telegram_delivery(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    monkeypatch.setattr(cli_module, "fetch_reports", lambda *_args, **_kwargs: ([_report()], _inspection(1)))
    process_calls: list[object] = []
    monkeypatch.setattr(
        cli_module,
        "_run_process_intraday_alerts",
        lambda *_args, **_kwargs: process_calls.append(_kwargs) or 0,
    )

    result = cli_module._run_manual_poll(
        config,
        repository,
        limit=50,
        dry_run=False,
        inspect_only=False,
        headless=True,
        send_intraday_alert=True,
        scheduled_run_at=datetime(2026, 4, 24, 10, 0, tzinfo=cli_module.ZoneInfo(config.timezone)),
    )

    assert result == 0
    assert not process_calls
    assert repository.count_pending_intraday_alert_batches() == 1


def test_scheduled_manual_poll_collects_news_after_summary_with_canonical_scrapling(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    monkeypatch.setattr(cli_module, "fetch_reports", lambda *_args, **_kwargs: ([_report()], _inspection(1)))
    canonical_scrapling = tmp_path / "scrapling.exe"
    canonical_scrapling.touch()
    monkeypatch.setattr(cli_module, "_resolve_web_view_scrapling_exe", lambda _config: canonical_scrapling)
    captured: dict[str, object] = {}

    def fake_collect(_config, collected_repository, **kwargs):
        captured.update(kwargs)
        assert collected_repository.list_daily_summaries(date(2026, 4, 24))
        return 0

    monkeypatch.setattr(cli_module, "_run_news_intelligence_collect_top_candidates", fake_collect)

    result = cli_module._run_manual_poll(
        config,
        repository,
        limit=50,
        dry_run=False,
        inspect_only=False,
        headless=True,
        send_intraday_alert=False,
        collect_top_candidate_news=True,
        scheduled_run_at=datetime(2026, 4, 24, 10, 0, tzinfo=cli_module.ZoneInfo(config.timezone)),
    )

    assert result == 0
    assert captured["business_date"] == date(2026, 4, 24)
    assert captured["candidate_limit"] == 2
    assert captured["top_n"] == 2
    assert captured["scrapling_exe"] == canonical_scrapling


def test_process_intraday_alerts_returns_processed_batch_count(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    repository.insert_reports([_report()], queue_intraday_alerts=True)
    sent_messages: list[str] = []

    monkeypatch.setattr(cli_module, "_fetch_intraday_quotes_by_stock_code", lambda *_args, **_kwargs: {})

    def fake_send(_token, _chat_id, message, **_kwargs):
        sent_messages.append(message)
        return "message-1"

    monkeypatch.setattr(cli_module, "send_telegram_message", fake_send)

    result = cli_module._run_process_intraday_alerts(
        config,
        repository,
        dry_run=False,
        batch_ids=None,
    )

    assert result == 1
    assert len(sent_messages) == 1


def test_process_intraday_alerts_missing_report_batch_exits_nonzero_and_records_failure(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    repository.insert_reports([_report()], queue_intraday_alerts=True)
    monkeypatch.setattr(cli_module.RuntimeConfig, "from_env", lambda *_args, **_kwargs: config)
    monkeypatch.setattr(StockMonitorRepository, "list_reports_for_intraday_batch", lambda *_args, **_kwargs: [])

    result = cli_module.main(["process-intraday-alerts"])

    assert result == 1
    summaries = repository.list_intraday_alert_batch_summaries(date(2026, 4, 24))
    assert len(summaries) == 1
    assert summaries[0].status == "failed"
    assert repository.list_operation_events(
        component="intraday",
        event_type="send",
        business_date=date(2026, 4, 24),
        status="failed",
        limit=1,
    )


def test_scheduled_intraday_briefing_merges_current_day_pending_batches_once(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    first = _report()
    second = _report(
        title="memory rebound",
        broker_name="Meritz",
        source_id="92000",
        identity_key="identity-2",
        target_price_value=100_000,
    )
    repository.insert_reports([first], queue_intraday_alerts=True)
    repository.insert_reports([second], queue_intraday_alerts=True)
    sent_messages: list[str] = []

    monkeypatch.setattr(cli_module, "_fetch_intraday_quotes_by_stock_code", lambda *_args, **_kwargs: {})
    monkeypatch.setattr(
        cli_module,
        "_build_market_briefing_toss_priority_context",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("08:30 must not fetch Toss context")),
    )
    monkeypatch.setattr(
        cli_module,
        "send_telegram_message",
        lambda _token, _chat_id, message, **_kwargs: sent_messages.append(message) or "message-1",
    )

    result = cli_module._run_scheduled_intraday_briefing(
        config,
        repository,
        scheduled_run_at=datetime(2026, 4, 24, 8, 30, tzinfo=cli_module.ZoneInfo(config.timezone)),
        dry_run=False,
    )

    assert result == 2
    assert len(sent_messages) == 1
    assert "Meritz(1), NH(1)" in sent_messages[0]
    assert "92,000원 ~ 100,000원" in sent_messages[0]
    assert repository.count_pending_intraday_alert_batches() == 0


def test_scheduled_intraday_briefing_missing_report_batch_records_failure_and_raises(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    repository.insert_reports([_report()], queue_intraday_alerts=True)
    monkeypatch.setattr(StockMonitorRepository, "list_reports_for_intraday_batch", lambda *_args, **_kwargs: [])

    with pytest.raises(RuntimeError, match="No reports found for queued intraday batch"):
        cli_module._run_scheduled_intraday_briefing(
            config,
            repository,
            scheduled_run_at=datetime(2026, 4, 24, 8, 30, tzinfo=cli_module.ZoneInfo(config.timezone)),
            dry_run=False,
        )

    summaries = repository.list_intraday_alert_batch_summaries(date(2026, 4, 24))
    assert len(summaries) == 1
    assert summaries[0].status == "failed"
    assert repository.list_operation_events(
        component="intraday",
        event_type="hourly-send",
        business_date=date(2026, 4, 24),
        status="failed",
        limit=1,
    )


def test_scheduled_intraday_report_briefing_omits_market_context_after_0930(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    repository.insert_reports(
        [replace(_report(), collected_at=datetime(2026, 4, 24, 9, 32))],
        queue_intraday_alerts=True,
    )
    sent_messages: list[str] = []
    monkeypatch.setattr(cli_module, "_fetch_intraday_quotes_by_stock_code", lambda *_args, **_kwargs: {})
    monkeypatch.setattr(
        cli_module,
        "_build_market_briefing_toss_priority_context",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("report alerts must omit market flow")),
    )
    monkeypatch.setattr(
        cli_module,
        "send_telegram_message",
        lambda _token, _chat_id, message, **_kwargs: sent_messages.append(message) or "message-1",
    )

    result = cli_module._run_scheduled_intraday_briefing(
        config,
        repository,
        scheduled_run_at=datetime(2026, 4, 24, 9, 30, tzinfo=cli_module.ZoneInfo(config.timezone)),
        dry_run=False,
    )

    assert result == 1
    assert "장중 신규 리포트" in sent_messages[0]
    assert "리포트 영업일 26.04.24" in sent_messages[0]
    assert "최근 수집 26.04.24 09:32 · KST" in sent_messages[0]
    assert "recovery visible" in sent_messages[0]
    assert "목표가 92,000원" in sent_messages[0]
    assert "리포트 의견 매수" in sent_messages[0]
    assert "Toss" not in sent_messages[0]
    assert "KOSPI" not in sent_messages[0]
    assert "수급" not in sent_messages[0]


def test_market_briefing_toss_context_resolves_ranked_stock_names_from_metadata(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    repository.upsert_stock_metadata(
        StockMetadata(
            stock_code="000660",
            stock_name="SK hynix",
            sector_code=None,
            sector_name=None,
            updated_at=datetime(2026, 4, 24, 9, 30, 0),
        )
    )

    class FakeTossProvider:
        configured = True

        def get_quotes(self, **_kwargs) -> dict[str, object]:
            return {"configured": True, "live_fetch": True, "quotes": []}

        def get_market_context(self, **_kwargs) -> dict[str, object]:
            return {"live_fetch": True, "rankings": [{"symbol": "000660"}]}

    context = cli_module._build_market_briefing_toss_priority_context(
        config,
        repository,
        business_date=date(2026, 4, 24),
        candidate_rows=[{"stock_code": "005930", "stock_name": "Samsung Electronics"}],
        toss_quote_provider=FakeTossProvider(),
    )

    assert context["names_by_symbol"] == {"005930": "Samsung Electronics", "000660": "SK hynix"}


def test_market_briefing_toss_context_hides_unclassified_top20_symbols() -> None:
    _market_lines, _overlap_lines, ranking_lines, _has_market_data = cli_module._build_market_briefing_toss_market_context_sections(
        {
            "market_context": {
                "live_fetch": True,
                "rankings": [
                    {"symbol": "005930", "price": {"lastPrice": 72_000}},
                    {"symbol": "122630", "price": {"lastPrice": 10_000}},
                ],
                "stock_metadata_available": False,
                "etf_symbols": [],
            },
            "names_by_symbol": {"005930": "삼성전자"},
        }
    )

    assert ranking_lines == [
        "Toss 거래대금 상위",
        "- 종목명/ETF 분류를 확인하지 못해 이번 회차에는 생략",
    ]
    assert "122630" not in "\n".join(ranking_lines)


def test_scheduled_intraday_briefing_sends_nothing_when_only_prior_day_batch_is_pending(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    prior_day_report = replace(
        _report(),
        business_date=date(2026, 4, 23),
        published_at=datetime(2026, 4, 23, 15, 30, 0),
        collected_at=datetime(2026, 4, 23, 16, 0, 0),
    )
    repository.insert_reports([prior_day_report], queue_intraday_alerts=True)
    monkeypatch.setattr(
        cli_module,
        "send_telegram_message",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("must not send an empty alert")),
    )

    result = cli_module._run_scheduled_intraday_briefing(
        config,
        repository,
        scheduled_run_at=datetime(2026, 4, 24, 8, 30, tzinfo=cli_module.ZoneInfo(config.timezone)),
        dry_run=False,
    )

    assert result == 0
    assert repository.count_pending_intraday_alert_batches() == 1
    assert repository.list_recent_deliveries(limit=10) == []


def test_scheduled_poll_propagates_hourly_intraday_delivery_failure(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    monkeypatch.setattr(cli_module, "fetch_reports", lambda *_args, **_kwargs: ([_report()], _inspection(1)))
    monkeypatch.setattr(cli_module, "_fetch_intraday_quotes_by_stock_code", lambda *_args, **_kwargs: {})

    def fail_send(*_args, **_kwargs):
        raise RuntimeError("telegram unavailable")

    monkeypatch.setattr(cli_module, "send_telegram_message", fail_send)

    with pytest.raises(RuntimeError, match="telegram unavailable"):
        cli_module._run_manual_poll(
            config,
            repository,
            limit=50,
            dry_run=False,
            inspect_only=False,
            headless=True,
            send_intraday_alert=True,
            scheduled_run_at=datetime(2026, 4, 24, 8, 30, tzinfo=cli_module.ZoneInfo(config.timezone)),
        )

    assert repository.count_pending_intraday_alert_batches() == 1
    assert repository.list_operation_events(
        component="intraday",
        event_type="hourly-send",
        business_date=date(2026, 4, 24),
        status="failed",
        limit=1,
    )


def test_scheduled_intraday_briefing_limits_stock_blocks_without_paging_prompt(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    first = _report()
    second = replace(
        _report(
            title="memory rebound",
            broker_name="Meritz",
            source_id="92000",
            identity_key="identity-2",
            target_price_value=100_000,
        ),
        stock_name="SK hynix",
        stock_code="000660",
    )
    repository.insert_reports([first], queue_intraday_alerts=True)
    repository.insert_reports([second], queue_intraday_alerts=True)
    sent_messages: list[str] = []
    monkeypatch.setattr(cli_module, "_fetch_intraday_quotes_by_stock_code", lambda *_args, **_kwargs: {})
    monkeypatch.setattr(cli_module, "_effective_int_setting", lambda *_args, **_kwargs: 1)
    monkeypatch.setattr(
        cli_module,
        "send_telegram_message",
        lambda _token, _chat_id, message, **_kwargs: sent_messages.append(message) or "message-1",
    )

    cli_module._run_scheduled_intraday_briefing(
        config,
        repository,
        scheduled_run_at=datetime(2026, 4, 24, 8, 30, tzinfo=cli_module.ZoneInfo(config.timezone)),
        dry_run=False,
    )

    assert "나머지 1개 종목 있음" in sent_messages[0]
    assert "다음, 전부, 처음" not in sent_messages[0]


def test_manual_poll_rebuilds_summaries_before_intraday_alert_delivery_failure(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    repository.insert_reports([_report()], queue_intraday_alerts=False)
    repository.rebuild_daily_summaries(date(2026, 4, 24))

    second = _report(
        title="memory rebound",
        broker_name="Meritz",
        source_id="92000",
        identity_key="identity-2",
        target_price_value=100_000,
    )
    monkeypatch.setattr(cli_module, "fetch_reports", lambda *_args, **_kwargs: ([_report(), second], _inspection(2)))
    monkeypatch.setattr(
        cli_module,
        "_run_process_intraday_alerts",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(RuntimeError("send failed")),
    )

    with pytest.raises(RuntimeError, match="send failed"):
        cli_module._run_manual_poll(
            config,
            repository,
            limit=50,
            dry_run=False,
            inspect_only=False,
            headless=True,
            send_intraday_alert=True,
        )

    summaries = repository.list_daily_summaries(date(2026, 4, 24))
    assert len(summaries) == 1
    assert summaries[0].mention_count == 2
    assert "NH" in summaries[0].broker_display
    assert "Meritz" in summaries[0].broker_display


def test_hourly_intraday_send_omits_only_midnight_naver_prices(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    repository.insert_reports([
        _report(title="첫 종목 보고서"),
        replace(
            _report(title="둘째 종목 보고서", source_id="92005", identity_key="hourly-copy-detail"),
            stock_name="예시B", stock_code="000660",
        ),
    ], queue_intraday_alerts=True)
    quotes = {
        code: StockQuoteSnapshot(
            stock_code=code, stock_name=code, sector_code=None, sector_name=None,
            current_price=price, market_status="OPEN", trade_time=datetime.fromisoformat(at),
            prev_close_price=None, prev_change_price=None, prev_change_rate=None, trade_amount=None, trade_volume=None,
        )
        for code, price, at in (
            ("005930", 72_300, "2026-04-23T15:00:30Z"),
            ("000660", 91_000, "2026-04-24T00:31:00Z"),
        )
    }
    monkeypatch.setattr(cli_module, "_fetch_intraday_quotes_by_stock_code", lambda *_, **__: quotes)
    sends = []
    monkeypatch.setattr(cli_module, "send_telegram_message", lambda _token, _chat, body, **_: sends.append(body) or "fake")
    assert cli_module._run_scheduled_intraday_briefing(
        config, repository, scheduled_run_at=datetime(2026, 4, 24, 9, 30, tzinfo=cli_module.ZoneInfo(config.timezone)),
        dry_run=False,
    ) == 1
    assert len(sends) == 1
    body = sends[0]
    assert "장중 신규 리포트 · 2건" in body and "첫 종목 보고서" in body and "둘째 종목 보고서" in body
    assert "리포트 목표가 92,000원 · 리포트 의견 매수" in body
    assert "72,300원" not in body and "00:00" not in body
    assert "Naver 현재가 참고 91,000원 · 시세 기준 26.04.24 09:31" in body
    assert repository.count_pending_intraday_alert_batches() == 0

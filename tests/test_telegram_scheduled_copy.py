from __future__ import annotations

from dataclasses import replace
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

import stock_monitor.cli as cli
from stock_monitor.config import RuntimeConfig
from stock_monitor.db.repository import StockMonitorRepository
from stock_monitor.fetch.naver_stock_quote import StockQuoteSnapshot
from stock_monitor.models import DailyStockSummary, Report
from stock_monitor.notify.formatter import format_daily_briefing_messages, format_report_opening_messages
from stock_monitor.notify.telegram import TelegramRequestError


KST = ZoneInfo("Asia/Seoul")
REPORT_DAY = date(2026, 12, 2)
NEXT_DAY = date(2026, 12, 3)


def _clock(monkeypatch, day, hour, minute):
    now = datetime(day.year, day.month, day.day, hour, minute, tzinfo=KST)

    class FrozenDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return now.astimezone(tz) if tz else now.replace(tzinfo=None)

    monkeypatch.setattr(cli, "datetime", FrozenDateTime)
    return now


def _report(index, broker, target, *, day=REPORT_DAY):
    return Report(
        stock_name="GS건설", stock_code="006360", title=f"리포트 제목 예시 {index}",
        broker_name=broker,
        published_at=datetime(day.year, day.month, day.day, 9, tzinfo=KST),
        collected_at=datetime(day.year, day.month, day.day, 10, index, tzinfo=KST),
        business_date=day, target_price_raw=str(target), target_price_value=target,
        opinion_raw="매수", opinion_normalized="buy", source_url=None, source_id=f"synthetic-{day}-{index}",
        identity_key=f"{day}-{index}",
    )


def _quote():
    return StockQuoteSnapshot(
        stock_code="006360", stock_name="GS건설", sector_name="건설", sector_code=None,
        current_price=29_150, market_status="CLOSE",
        trade_time=datetime(2026, 12, 2, 15, tzinfo=ZoneInfo("UTC")), prev_close_price=None,
    )


@pytest.fixture
def transport(tmp_path, monkeypatch):
    monkeypatch.delenv("STOCK_MONITOR_DB_PATH", raising=False)
    config = replace(
        RuntimeConfig.from_env(root_dir=tmp_path),
        telegram_bot_token="fake-token", telegram_chat_id="fake-chat", holiday_overrides=frozenset(),
        daily_summary_min_mention_count=2, daily_summary_require_target_price=False,
        notification_default_limit=1,
    )
    assert config.db_path.is_relative_to(tmp_path)
    config.ensure_runtime_dirs()
    repository = StockMonitorRepository(config.db_path, timezone=config.timezone)
    repository.initialize()
    monkeypatch.setattr(cli.RuntimeConfig, "from_env", lambda **_kwargs: config)

    def no_network(*_args, **_kwargs):
        raise AssertionError("The fixture permits no HTTP requests")

    monkeypatch.setattr("urllib.request.urlopen", no_network)
    messages = []

    def fake_send(token, chat, message, **_kwargs):
        assert (token, chat) == ("fake-token", "fake-chat")
        messages.append(message)
        return str(len(messages))

    monkeypatch.setattr(cli, "send_telegram_message", fake_send)
    monkeypatch.setattr(cli, "_fetch_daily_summary_quotes_by_stock_code", lambda *_args, **_kwargs: {})
    monkeypatch.setattr(cli, "_fetch_intraday_quotes_by_stock_code", lambda *_args, **_kwargs: {})
    return config, repository, messages


def _compare(before, after):
    for label, text in (("BEFORE", before), ("AFTER", after)):
        print(f"\n{label} {len(text)} chars / {len(text.splitlines())} lines\n{text}")


@pytest.mark.parametrize("with_reports", [True, False], ids=["gs-construction", "empty"])
def test_0820_task_sends_same_text_as_dry_run(transport, monkeypatch, capsys, with_reports):
    _, repository, messages = transport
    day = NEXT_DAY if with_reports else date(2026, 12, 4)
    report_date = REPORT_DAY if with_reports else NEXT_DAY
    _clock(monkeypatch, day, 8, 20)
    quotes = {"006360": _quote()} if with_reports else {}
    if with_reports:
        repository.insert_reports(
            [_report(0, "iM증권", 42_000), _report(1, "신한투자증권", 43_000)], queue_intraday_alerts=False,
        )
    summaries = repository.rebuild_daily_summaries(report_date)
    monkeypatch.setattr(cli, "_fetch_daily_summary_quotes_by_stock_code", lambda *_args, **_kwargs: quotes)
    before = format_daily_briefing_messages(report_date, summaries, briefing_date=day, quotes_by_stock_code=quotes)[0]

    assert cli.main(["scheduled-notify", "--dry-run"]) == 0
    preview = capsys.readouterr().out.strip()
    assert messages == [] and not repository.has_successful_delivery(report_date, "telegram")
    assert cli.main(["scheduled-notify"]) == 0
    assert messages == [preview]
    assert repository.has_successful_delivery(report_date, "telegram")
    assert cli.main(["scheduled-notify"]) == 0
    assert messages == [preview]
    capsys.readouterr()
    assert "리포트 영업일 " + report_date.strftime("%y.%m.%d") in preview
    if with_reports:
        assert "GS건설(006360) · 리포트 2건 · iM증권(1), 신한투자증권(1)" in preview
        assert "리포트 목표가 42,000원 ~ 43,000원 · 리포트 의견 매수" in preview
        assert "Naver 현재가 참고 29,150원 · 시세 기준 26.12.03 00:00 KST" in preview
    else:
        assert preview.splitlines() == ["장전 리포트 · 26.12.04", "리포트 영업일 26.12.03 · 신규 리포트 없음"]
    _compare(before, preview)


def test_opening_counts_unshown_reports_including_filtered_rows():
    summaries = [
        DailyStockSummary(
            business_date=REPORT_DAY, stock_name=f"예시 종목 {index}", stock_code=f"{index:06}",
            mention_count=2, broker_display="증권사", target_price_min=None, target_price_max=None,
            dominant_opinion="N/A", generated_at=datetime(2026, 12, 2, 16, tzinfo=KST),
        )
        for index in range(7)
    ]
    kwargs = dict(briefing_date=NEXT_DAY, total_report_count=15, total_stock_count=8)
    message = format_report_opening_messages(REPORT_DAY, summaries, **kwargs)[0]
    assert "15건 / 8종목" in message and "이 외 3종목 · 5건" in message
    assert "/daily/2026-12-02/stocks?include_single=1" in message
    assert "목표가" not in message and "의견 없음" not in message and "종목 5(" not in message
    no_match = format_report_opening_messages(REPORT_DAY, [], **kwargs)[0]
    assert "표시 조건에 맞는 종목 없음" in no_match and "신규 리포트 없음" not in no_match

    pages = format_report_opening_messages(REPORT_DAY, summaries, **kwargs, max_chars=185)
    assert len(pages) > 1 and all(len(page) <= 185 for page in pages)
    assert "예시 종목 0" in pages[0] and "이 외 3종목 · 5건" in pages[-1]
    assert "종목 5(" not in "\n".join(pages)


def test_opening_uses_one_timezone_for_multiple_eligible_quotes():
    primary = DailyStockSummary(
        business_date=REPORT_DAY, stock_name="GS건설", stock_code="006360",
        mention_count=2, broker_display="증권사", target_price_min=None, target_price_max=None,
        dominant_opinion="N/A", generated_at=datetime(2026, 12, 2, 16, tzinfo=KST),
    )
    second = replace(primary, stock_name="예시 종목", stock_code="000001")
    quotes = {"006360": _quote(), "000001": replace(
        _quote(), stock_code="000001", trade_time=datetime(2026, 12, 3, 8, 2, tzinfo=KST),
    )}
    kwargs = dict(briefing_date=NEXT_DAY, total_report_count=4, total_stock_count=2, quotes_by_stock_code=quotes)
    opening = format_report_opening_messages(REPORT_DAY, [primary, second], **kwargs)[0]
    assert opening.splitlines()[1].endswith(" · KST") and opening.count("KST") == 1
    assert "시세 기준 26.12.03 00:00" in opening and "시세 기준 26.12.03 08:02" in opening

    quotes["000001"] = replace(quotes["000001"], trade_time=datetime(2026, 12, 2, 18, tzinfo=KST))
    opening = format_report_opening_messages(REPORT_DAY, [primary, second], **kwargs)[0]
    assert not opening.splitlines()[1].endswith(" · KST") and opening.count("KST") == 1
    assert "26.12.02 18:00" not in opening


@pytest.mark.parametrize("prepared_status", ["pending", "pass1", "failed", "ambiguous"])
def test_prepared_legacy_fragments_keep_text_and_sent_ids(transport, monkeypatch, prepared_status):
    _, repository, messages = transport
    now = _clock(monkeypatch, NEXT_DAY, 8, 20)
    reports = [
        replace(_report(index, f"긴증권사{index}" + "가" * 650, 42_000),
                stock_name=f"분할 예시 {index}", stock_code=f"{index:06}")
        for index in range(5)
    ]
    repository.insert_reports(reports, queue_intraday_alerts=False)
    summaries = repository.rebuild_daily_summaries(REPORT_DAY)
    if prepared_status == "pass1":
        quotes = {report.stock_code: replace(_quote(), stock_code=report.stock_code) for report in reports[:2]}
        monkeypatch.setattr(cli, "_fetch_daily_summary_quotes_by_stock_code", lambda *_args, **_kwargs: quotes)
        legacy = format_report_opening_messages(
            REPORT_DAY, summaries, briefing_date=NEXT_DAY, total_report_count=5, total_stock_count=5,
            quotes_by_stock_code=quotes, max_items=5, group_quote_timezone=False,
        )
        assert sum(page.count(" KST") for page in legacy) == 2
    else:
        legacy = format_daily_briefing_messages(REPORT_DAY, summaries, briefing_date=NEXT_DAY, max_items=5)
    assert len(legacy) > 1
    signature = cli._daily_summary_delivery_signature(
        REPORT_DAY, channel="telegram", effective_min_mentions=1, require_target_price=False, messages=legacy,
    )
    run = repository.start_or_resume_daily_summary_run(
        business_date=REPORT_DAY, channel="telegram", summary_signature=signature, messages=legacy, started_at=now,
    )
    command = ["scheduled-notify", "--min-mentions", "1"]
    if prepared_status in {"failed", "ambiguous"}:
        assert repository.claim_daily_summary_fragment(run.run_id, 0, attempted_at=now)
        repository.mark_daily_summary_fragment_sent(
            run.run_id, 0, attempted_at=now, message_id="already-sent", sent_at=now,
        )
        assert repository.claim_daily_summary_fragment(run.run_id, 1, attempted_at=now)
        mark = (repository.mark_daily_summary_fragment_failed if prepared_status == "failed"
                else repository.mark_daily_summary_fragment_ambiguous)
        mark(run.run_id, 1, attempted_at=now, error_detail="test failure", failed_at=now)
    if prepared_status == "ambiguous":
        assert cli.main(command) == 1 and not messages
        command.append("--allow-repeat")

    assert cli.main(command) == 0
    fragments = repository.list_daily_summary_fragments(run.run_id)
    assert messages == (legacy[1:] if prepared_status in {"failed", "ambiguous"} else legacy)
    assert [fragment.message_text for fragment in fragments] == legacy
    if prepared_status in {"failed", "ambiguous"}:
        assert fragments[0].message_id == "already-sent"
    assert all(fragment.status == "sent" for fragment in fragments)
    with repository.connect() as connection:
        assert connection.execute("SELECT count(*) FROM daily_summary_delivery_runs").fetchone()[0] == 1


def test_new_long_opening_retries_only_failed_fragment(transport, monkeypatch):
    _, repository, messages = transport
    _clock(monkeypatch, NEXT_DAY, 8, 20)
    repository.insert_reports(
        [replace(_report(index, "긴증권사" + "가" * 650, 42_000),
                 stock_name=f"새 분할 예시 {index}", stock_code=f"{index:06}")
         for index in range(5)],
        queue_intraday_alerts=False,
    )
    fake_send = cli.send_telegram_message

    def fail_second(token, chat, message, **kwargs):
        if messages:
            raise TelegramRequestError("Telegram sendMessage", 1, error_kind="api_rejected", ambiguous=False)
        return fake_send(token, chat, message, **kwargs)

    command = ["scheduled-notify", "--min-mentions", "1"]
    monkeypatch.setattr(cli, "send_telegram_message", fail_second)
    assert cli.main(command) == 1
    with repository.connect() as connection:
        run_id = connection.execute("SELECT run_id FROM daily_summary_delivery_runs").fetchone()["run_id"]
    prepared = repository.list_daily_summary_fragments(run_id)
    assert len(prepared) > 1 and all(len(fragment.message_text) <= 3000 for fragment in prepared)
    assert prepared[0].message_text.startswith("장전 리포트")

    monkeypatch.setattr(cli, "send_telegram_message", fake_send)
    assert cli.main(command) == 0
    assert messages == [fragment.message_text for fragment in prepared]
    resumed = repository.list_daily_summary_fragments(run_id)
    assert resumed[0].message_id == prepared[0].message_id
    assert all(fragment.status == "sent" for fragment in resumed)


@pytest.mark.parametrize(
    "quote_time,expected_quote",
    [
        ("2026-12-02T15:00:00+00:00", None),
        ("2026-12-03T01:25:00+00:00", "Naver 현재가 참고 29,150원 · 시세 기준 26.12.03 10:25"),
    ],
    ids=["midnight-hidden", "intraday-retained"],
)
def test_hourly_uses_grouped_compact_copy_and_keeps_command_pages(
    transport, monkeypatch, capsys, quote_time, expected_quote,
):
    config, repository, messages = transport
    now = _clock(monkeypatch, NEXT_DAY, 10, 30)
    reports = [
        _report(0, "iM증권", 42_000, day=NEXT_DAY),
        _report(1, "신한투자증권", 43_000, day=NEXT_DAY),
        replace(_report(2, "예시 증권사", None, day=NEXT_DAY), stock_name="예시 종목", stock_code="000001"),
    ]
    quotes = {"006360": replace(_quote(), trade_time=datetime.fromisoformat(quote_time))}
    monkeypatch.setattr(cli, "_fetch_intraday_quotes_by_stock_code", lambda *_args, **_kwargs: quotes)
    repository.insert_reports(reports, queue_intraday_alerts=True)
    batch = repository.list_pending_intraday_alert_batches()[0]
    collected_at = max(report.collected_at for report in reports)
    legacy = cli.format_intraday_batch_message(
        collected_at, reports, quotes_by_stock_code=quotes, limit=1,
    ).removesuffix("\n다음, 전부, 처음")

    assert cli._run_scheduled_intraday_briefing(config, repository, scheduled_run_at=now, dry_run=False) == 1
    after = messages[0]
    assert after.count("GS건설(006360)") == 1 and "최근 수집 제목 「리포트 제목 예시 1」" in after
    assert "나머지 1개 종목 있음" in after and "다음, 전부, 처음" not in after
    assert "상향" not in after and "리포트 영업일 26.12.03" in after
    assert after.splitlines()[1].endswith(" · KST") and after.count("KST") == 1
    assert "최근 수집 26.12.03 10:02" in after
    assert "리포트 목표가 42,000원 ~ 43,000원 · 리포트 의견 매수" in after
    if expected_quote is None:
        assert "29,150원" not in after and "시세 기준" not in after
        assert "26.12.03 00:00" in legacy
    else:
        assert expected_quote in after
    assert cli._run_scheduled_intraday_briefing(config, repository, scheduled_run_at=now, dry_run=False) == 0
    state = cli.TelegramControlState()
    state.set_active_intraday_delivery(batch_id=batch.batch_id, created_at=collected_at, delivered_count=1)
    assert cli._try_process_intraday_paging_command_with_fallback(
        config, repository, state, command="next", send_reply=lambda message: messages.append(message) or "page",
    )
    assert "예시 종목(000001)" in messages[1] and "GS건설" not in messages[1]
    capsys.readouterr()
    _compare(legacy, after)


@pytest.mark.parametrize("slot,hour,minute", [("mood", 9, 15), ("lunch", 12, 0), ("preclose", 15, 15)])
def test_market_slots_send_time_qualified_core_first(transport, monkeypatch, capsys, slot, hour, minute):
    config, repository, messages = transport
    now = _clock(monkeypatch, NEXT_DAY, hour, minute)
    prior_snapshot = ["지수 참고 · 26.12.02 Toss 저장값", "- KOSPI 3,000.00 +0.10%"]
    observed_at = (now - timedelta(minutes=1)).isoformat()
    context = {
        "payload": {},
        "names_by_symbol": {"006360": "GS건설"},
        "market_context": {
            "configured": True, "live_fetch": True, "reference_date": NEXT_DAY.isoformat(),
            "ranked_at": observed_at,
            "fetched_at": now.isoformat(),
            "market_prices": [
                {"symbol": "KOSPI", "lastPrice": "3010.00", "timestamp": observed_at},
                {"symbol": "KOSDAQ", "lastPrice": "901.00", "timestamp": observed_at},
            ],
            "market_price_changes": {"KOSPI": {"change_rate": 0.004}, "KOSDAQ": {"change_rate": -0.002}},
            "investor_flow": {"KOSPI": {
                "date": NEXT_DAY.isoformat(), "updatedAt": observed_at,
                "foreigner": {"buyAmount": 0, "sellAmount": 90_000_000_000},
            }},
            "rankings": [{"symbol": "006360"}],
        },
    }
    monkeypatch.setattr(cli, "_effective_bool_setting", lambda *_args, **_kwargs: True)
    monkeypatch.setattr(cli, "_market_briefing_manual_review_dates", lambda *_args: ["test1", "test2", "test3"])
    monkeypatch.setattr(cli, "_collect_scheduled_market_briefing_news_observations", lambda *_args, **_kwargs: {})
    monkeypatch.setattr(cli, "build_web_view_candidate_evidence_snapshot", lambda *_args, **_kwargs: {"rows": []})
    # Scheduled calls only use the existing shared reader; the public default has no real one.
    from stock_monitor.notify import briefing_market
    assert briefing_market.approved_reader() is None
    monkeypatch.setattr(briefing_market, "approved_reader", lambda: object())
    monkeypatch.setattr(cli, "_build_market_briefing_toss_priority_context", lambda *_args, **_kwargs: context)
    monkeypatch.setattr(cli, "_build_daily_briefing_market_reference_lines", lambda *_args, **_kwargs: prior_snapshot)
    assert cli._run_scheduled_market_briefing_slot(
        config, repository, slot=slot, dry_run=False, allow_repeat=False, allow_late=False, limit=5,
    ) == 0
    before = cli._build_market_briefing_message(
        config, repository, business_date=NEXT_DAY, limit=5, slot=slot, include_live_candidate_quotes=True,
    )
    after = messages[0]
    assert after.splitlines()[0].endswith(f"26.12.03 {hour:02}:{minute:02} · KST")
    assert after.count("KST") == 1
    assert "확인 포인트" not in after
    if slot in {"lunch", "preclose"}:
        expected_core = [
            "Toss 장중 시장 · 조회 12:00",
            "코스피 +0.40% · 시세 기준 11:59",
            "코스닥 -0.20% · 시세 기준 11:59",
            "코스피 외국인 순매도 900억 원 · 잠정 11:59",
        ] if slot == "lunch" else [
            "Toss 장중 잠정 · 조회 15:15",
            "코스피 3,010.00p (+0.40%) · 시세 기준 15:14",
            "코스닥 901.00p (-0.20%) · 시세 기준 15:14",
            "코스피 외국인 순매도 900억 원 · 잠정 15:14",
        ]
        assert after.splitlines()[2:6] == expected_core
        assert ("당일 누적 리포트" in after) == (slot == "lunch")
        assert "거래대금 상위" not in after and "랭킹 기준" not in after
        assert "저장 종가·수급 참고" not in after and "26.12.02" not in after
        assert "/daily/2026-12-03/candidates" in after
        assert any(line.startswith('최근 저장 시장·ETF ') and line.endswith("/market") for line in after.splitlines())
    else:
        assert after.index("당일 지수") < after.index("거래대금 상위") < after.index("26.12.02 Toss 저장값")
        assert "랭킹 기준 " in after and "조회 " in after
        assert "KOSPI: 외국인" in after and "당일 시장 수급 잠정" in after
    assert repository.has_successful_delivery(NEXT_DAY, cli._market_briefing_slot_delivery_channel(slot))
    context["market_context"]["reference_date"] = REPORT_DAY.isoformat()
    stale = cli._build_market_briefing_message(
        config, repository, business_date=NEXT_DAY, limit=5, slot=slot, scheduled_at=now,
    )
    assert "3010.00" not in stale
    if slot in {"lunch", "preclose"}:
        assert "확인된 당일 지수·외국인 수급 없음" in stale and "26.12.02" not in stale
        context["market_context"].update(reference_date=NEXT_DAY.isoformat(), market_prices=[], investor_flow={})
        missing = cli._build_market_briefing_message(
            config, repository, business_date=NEXT_DAY, limit=5, slot=slot, scheduled_at=now,
        )
        assert "확인된 당일 지수·외국인 수급 없음" in missing
        assert "Toss 장중" not in missing and "26.12.02" not in missing
    else:
        assert "당일 실시간 시장 데이터 확인 불가" in stale and "26.12.02 Toss 저장값" in stale
    capsys.readouterr()
    _compare(before, after)

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, time
from pathlib import Path
import subprocess
import sys
from threading import Event, Lock
from types import SimpleNamespace

import pytest

from stock_monitor.config import RuntimeConfig
from stock_monitor.db.repository import StockMonitorRepository
from stock_monitor.models import AppSetting, DeliveryLog, Report
import stock_monitor.cli as cli_module


def _config_and_repository(tmp_path, monkeypatch) -> tuple[RuntimeConfig, StockMonitorRepository]:
    monkeypatch.delenv("STOCK_MONITOR_DB_PATH", raising=False)
    monkeypatch.setenv("STOCK_MONITOR_TELEGRAM_BOT_TOKEN", "test-token")
    monkeypatch.setenv("STOCK_MONITOR_TELEGRAM_CHAT_ID", "test-chat")
    config = RuntimeConfig.from_env(root_dir=tmp_path)
    config.ensure_runtime_dirs()
    repository = StockMonitorRepository(config.db_path, timezone=config.timezone)
    repository.initialize()
    return config, repository


def _configure_market_briefing_fakes(monkeypatch) -> None:
    monkeypatch.setattr(cli_module, "_scheduled_skip_reason", lambda *_args: None)
    monkeypatch.setattr(cli_module, "_operation_profile_skip_reason", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(cli_module, "_effective_bool_setting", lambda *_args, **_kwargs: True)
    monkeypatch.setattr(cli_module, "_market_briefing_manual_review_dates", lambda _repository: [
        "2026-10-01", "2026-10-02", "2026-10-05",
    ])
    monkeypatch.setattr(cli_module, "_market_briefing_slot_window", lambda _slot: (time(0), time(23, 59)))
    monkeypatch.setattr(
        cli_module,
        "_collect_scheduled_market_briefing_news_observations",
        lambda *_args, **_kwargs: {
            "target_stock_codes": [], "ok": True, "saved_observation_count": 0, "saved_evidence_count": 0,
        },
    )
    monkeypatch.setattr(cli_module, "_build_market_briefing_message", lambda *_args, **_kwargs: "시장 참고 브리핑")


def _scheduled_slot(config: RuntimeConfig, repository: StockMonitorRepository, *, allow_repeat: bool = False, dry_run: bool = False) -> int:
    return cli_module._run_scheduled_market_briefing_slot(
        config,
        repository,
        slot="mood",
        dry_run=dry_run,
        allow_repeat=allow_repeat,
        allow_late=True,
        limit=5,
    )


def _crash_scheduled_slot_after_accept(root: Path, marker: Path) -> None:
    child_code = "\n".join(
        (
            "import os, sys",
            "from datetime import date, datetime, time",
            "from pathlib import Path",
            "sys.path.insert(0, sys.argv[2])",
            "from stock_monitor.config import RuntimeConfig",
            "from stock_monitor.db.repository import StockMonitorRepository",
            "import stock_monitor.cli as cli",
            "root = Path(sys.argv[1])",
            "config = RuntimeConfig.from_env(root_dir=root)",
            "repository = StockMonitorRepository(config.db_path, timezone=config.timezone)",
            "cli._scheduled_skip_reason = lambda *_args: None",
            "cli._operation_profile_skip_reason = lambda *_args, **_kwargs: None",
            "cli._effective_bool_setting = lambda *_args, **_kwargs: True",
            "cli._market_briefing_manual_review_dates = lambda _repository: ['2026-10-01','2026-10-02','2026-10-05']",
            "cli._market_briefing_slot_window = lambda _slot: (time(0), time(23, 59))",
            "cli._collect_scheduled_market_briefing_news_observations = lambda *_args, **_kwargs: {'target_stock_codes': [], 'ok': True, 'saved_observation_count': 0, 'saved_evidence_count': 0}",
            "cli._build_market_briefing_message = lambda *_args, **_kwargs: '시장 참고 브리핑'",
            "def accepted_then_crash(_token, _chat, _message, **_kwargs):",
            "    Path(sys.argv[3]).write_text('accepted', encoding='utf-8')",
            "    os._exit(73)",
            "cli.send_telegram_message = accepted_then_crash",
            "cli._run_scheduled_market_briefing_slot(config, repository, slot='mood', dry_run=False, allow_repeat=False, allow_late=True, limit=5)",
        )
    )
    result = subprocess.run(
        [sys.executable, "-c", child_code, str(root), str(Path(__file__).resolve().parents[1] / "src"), str(marker)],
        capture_output=True,
        check=False,
        text=True,
        # The child imports the full CLI before the simulated send.
        timeout=30,
    )
    assert result.returncode == 73, result.stdout + result.stderr
    assert marker.read_text(encoding="utf-8") == "accepted"


def test_scheduled_slot_crash_after_accept_is_ambiguous_until_explicit_repeat(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    _configure_market_briefing_fakes(monkeypatch)
    marker = tmp_path / "market-sender-accepted"
    _crash_scheduled_slot_after_accept(tmp_path, marker)
    base_channel = f"{cli_module.MARKET_BRIEFING_DELIVERY_CHANNEL}_mood"

    with repository.connect() as connection:
        row = connection.execute(
            "SELECT status FROM delivery_log WHERE business_date = ? AND channel = ?",
            (cli_module.datetime.now(cli_module.ZoneInfo(config.timezone)).date().isoformat(), base_channel),
        ).fetchone()
    assert row["status"] == "sending"

    retry_sends: list[str] = []
    monkeypatch.setattr(cli_module, "send_telegram_message", lambda *_args, **_kwargs: retry_sends.append("send") or "retry-id")
    assert _scheduled_slot(config, repository) == 0
    assert retry_sends == []
    assert repository.has_latest_delivery_status(
        cli_module.datetime.now(cli_module.ZoneInfo(config.timezone)).date(), base_channel, status="ambiguous",
    )

    assert _scheduled_slot(config, repository, allow_repeat=True) == 0
    assert retry_sends == ["send"]


def test_scheduled_slot_rechecks_date_channel_guard_after_lock_wait(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    _configure_market_briefing_fakes(monkeypatch)
    first_send_started = Event()
    second_send_started = Event()
    release_first_send = Event()
    count_lock = Lock()
    calls: list[str] = []

    def sender(_token, _chat, message, **_kwargs):
        with count_lock:
            calls.append(message)
            call_number = len(calls)
        if call_number == 1:
            first_send_started.set()
            assert release_first_send.wait(5)
        else:
            second_send_started.set()
        return str(call_number)

    monkeypatch.setattr(cli_module, "send_telegram_message", sender)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(_scheduled_slot, config, repository)
        assert first_send_started.wait(5)
        second_started = Event()

        def run_second() -> int:
            second_started.set()
            return _scheduled_slot(config, repository)

        second = pool.submit(run_second)
        assert second_started.wait(5)
        try:
            assert not second_send_started.wait(0.2)
        finally:
            release_first_send.set()
        assert (first.result(timeout=5), second.result(timeout=5)) == (0, 0)

    assert calls == ["시장 참고 브리핑"]


def test_scheduled_slot_recovers_repeat_attempt_before_base_channel_skip(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    _configure_market_briefing_fakes(monkeypatch)
    business_date = cli_module.datetime.now(cli_module.ZoneInfo(config.timezone)).date()
    base_channel = f"{cli_module.MARKET_BRIEFING_DELIVERY_CHANNEL}_mood"
    repeat_channel = f"{base_channel}:repeat:20261115123456789012"
    attempted_at = cli_module.datetime.now(cli_module.ZoneInfo(config.timezone))
    repository.record_delivery(
        DeliveryLog(
            business_date=business_date,
            channel=base_channel,
            status="sent",
            delivered_at=attempted_at,
            message_id="base-message",
        )
    )
    repository.record_delivery(
        DeliveryLog(
            business_date=business_date,
            channel=repeat_channel,
            status="sending",
            delivered_at=attempted_at,
        )
    )
    sends: list[str] = []
    monkeypatch.setattr(cli_module, "send_telegram_message", lambda *_args, **_kwargs: sends.append("send") or "new-message")

    assert _scheduled_slot(config, repository, allow_repeat=False) == 0

    assert sends == []
    with repository.connect() as connection:
        rows = connection.execute(
            "SELECT channel, status FROM delivery_log ORDER BY id",
        ).fetchall()
    assert [tuple(row) for row in rows] == [
        (base_channel, "sent"),
        (repeat_channel, "ambiguous"),
    ]


def test_scheduled_slot_allow_repeat_uses_a_separate_channel(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    _configure_market_briefing_fakes(monkeypatch)
    sends: list[str] = []
    monkeypatch.setattr(cli_module, "send_telegram_message", lambda *_args, **_kwargs: sends.append("send") or f"message-{len(sends)}")

    assert _scheduled_slot(config, repository) == 0
    assert _scheduled_slot(config, repository, allow_repeat=True) == 0

    assert sends == ["send", "send"]
    with repository.connect() as connection:
        rows = connection.execute(
            "SELECT status, channel FROM delivery_log ORDER BY id",
        ).fetchall()
    assert tuple(rows[0]) == ("sent", f"{cli_module.MARKET_BRIEFING_DELIVERY_CHANNEL}_mood")
    assert rows[1]["status"] == "sent"
    assert rows[1]["channel"].startswith(f"{cli_module.MARKET_BRIEFING_DELIVERY_CHANNEL}_mood:repeat:")


def test_same_day_manual_market_briefing_repeat_uses_sent_repeat_status(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    monkeypatch.setattr(cli_module, "_build_market_briefing_toss_priority_context", lambda *_args, **_kwargs: {})
    monkeypatch.setattr(cli_module, "_build_market_briefing_message", lambda *_args, **_kwargs: "시장 참고 브리핑")
    monkeypatch.setattr(cli_module, "_ensure_market_briefing_message_public_safe", lambda _message: None)
    sends: list[str] = []
    monkeypatch.setattr(cli_module, "send_telegram_message", lambda *_args, **_kwargs: sends.append("send") or f"manual-{len(sends)}")

    for _ in range(2):
        assert cli_module._run_market_briefing(
            config,
            repository,
            explicit_date=cli_module.datetime.now(cli_module.ZoneInfo(config.timezone)).date(),
            limit=5,
            send=True,
        ) == 0

    assert sends == ["send", "send"]
    with repository.connect() as connection:
        rows = connection.execute(
            "SELECT status, message_id FROM delivery_log WHERE business_date = ? AND channel = ? ORDER BY id",
            (cli_module.datetime.now(cli_module.ZoneInfo(config.timezone)).date().isoformat(), cli_module.MARKET_BRIEFING_DELIVERY_CHANNEL),
        ).fetchall()
    assert [tuple(row) for row in rows] == [("sent", "manual-1"), ("sent_repeat", "manual-2")]


def test_market_briefing_dry_run_does_not_write_attempt_or_lock(tmp_path, monkeypatch) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    _configure_market_briefing_fakes(monkeypatch)
    sends: list[str] = []
    monkeypatch.setattr(cli_module, "send_telegram_message", lambda *_args, **_kwargs: sends.append("send") or "id")
    business_date = cli_module.datetime.now(cli_module.ZoneInfo(config.timezone)).date()
    repository.record_delivery(cli_module.DeliveryLog(
        business_date=business_date,
        channel=f"{cli_module.MARKET_BRIEFING_DELIVERY_CHANNEL}_mood",
        status="sending",
        delivered_at=cli_module.datetime.now(cli_module.ZoneInfo(config.timezone)),
    ))

    assert _scheduled_slot(config, repository, dry_run=True) == 0

    assert sends == []
    with repository.connect() as connection:
        status = connection.execute("SELECT status FROM delivery_log").fetchone()[0]
    assert status == "sending"
    assert not repository.db_path.with_name(f"{repository.db_path.name}.delivery.lock").exists()


@pytest.mark.parametrize("partial", [False, True], ids=["full-preclose", "partial-preclose"])
def test_scheduled_slots_keep_mood_and_lunch_and_shorten_preclose(tmp_path, monkeypatch, partial) -> None:
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    business_date = date(2026, 12, 7)
    clocks = {"mood": "09:15", "lunch": "12:00", "preclose": "15:15"}
    phase = "mood"
    names = {"278470": "에이피알", "023530": "롯데쇼핑"}
    kst = cli_module.ZoneInfo(config.timezone)

    class SlotDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            clock = datetime.combine(business_date, time.fromisoformat(clocks[phase]), tzinfo=kst)
            return clock.astimezone(tz) if tz else clock.replace(tzinfo=None)

    repository.insert_reports([
        Report(
            business_date=business_date, stock_code=code, stock_name=name,
            title=f"{name} 실적 점검", broker_name="예시 증권", source_url=f"https://stock.naver.com/research/company/{code}",
            published_at=datetime(2026, 12, 7, 9, 1, tzinfo=kst),
            collected_at=datetime(2026, 12, 7, 9, 2, tzinfo=kst),
            source_id=f"lunch-source-{code}", identity_key=f"lunch-fixture-{code}",
        )
        for code, name in names.items()
    ])
    repository.rebuild_daily_summaries(business_date)
    repository.set_app_setting(
        AppSetting(
            setting_key=cli_module.MARKET_BRIEFING_PHONE_REVIEW_SETTING, setting_value="true",
            value_type="bool", updated_at=datetime(2026, 12, 4, 15, tzinfo=kst),
            updated_by="test", detail="fake approval", restart_required=False,
        ),
        audit_actor="test", audit_detail="fake approval",
    )
    for day in (1, 2, 3):
        repository.record_delivery(DeliveryLog(
            business_date=date(2026, 12, day), channel=cli_module.MARKET_BRIEFING_DELIVERY_CHANNEL,
            status="sent", delivered_at=datetime(2026, 12, day, 12, tzinfo=kst),
            message_id=f"fixture-{day}", detail="source=manual; market briefing",
        ))

    class FakeToss:
        def get_quotes(self, *, priority_date, symbols):
            assert priority_date == business_date
            assert symbols == tuple(names)
            as_of, fetched = {
                "mood": ("09:15", "09:16"), "lunch": ("12:01", "12:02"), "preclose": ("15:15", "15:16"),
            }[phase]
            prices = (303_000, 81_300) if phase == "preclose" else (313_500, 83_400)
            quoted = list(zip(symbols, prices))
            if phase == "preclose" and partial:
                quoted = quoted[:1]
            return {
                "priority_date": business_date.isoformat(), "live_fetch": True,
                "fetched_at": f"2026-12-07T{fetched}:00+09:00",
                "quotes": [
                    {"symbol": code, "lastPrice": price, "timestamp": f"2026-12-07T{as_of}:00+09:00"}
                    for code, price in quoted
                ],
            }

        def get_market_context(self, *, reference_date, priority_symbols):
            assert reference_date == business_date
            assert priority_symbols == tuple(names)
            as_of, fetched = {
                "mood": ("09:15", "09:16"), "lunch": ("12:01", "12:02"), "preclose": ("15:15", "15:16"),
            }[phase]
            rates = {"mood": (0.0071, 0.0145), "lunch": (0.012, 0.0066), "preclose": (-0.0023, -0.0045)}[phase]
            levels = ("5229.62", "708.21") if phase == "preclose" else ("5304.54", "716.10")
            at = f"2026-12-07T{as_of}:00+09:00"
            index_rows = [
                {"symbol": symbol, "lastPrice": level, "timestamp": at}
                for symbol, level in zip(("KOSPI", "KOSDAQ"), levels)
            ]
            if phase == "preclose" and partial:
                index_rows = index_rows[:1]
            symbols = [f"{index:06}" for index in range(100, 109)]
            return {
                "live_fetch": True, "reference_date": business_date.isoformat(),
                "ranked_at": at, "fetched_at": f"2026-12-07T{fetched}:00+09:00",
                "market_prices": index_rows,
                "market_price_changes": {"KOSPI": {"change_rate": rates[0]}, "KOSDAQ": {"change_rate": rates[1]}},
                "investor_flow": {"KOSPI": {"date": str(business_date), "updatedAt": None if phase == "preclose" and partial else at, "foreigner": {
                    "buyAmount": 100_000_000_000,
                    "sellAmount": {"mood": 334_700_000_000, "lunch": 716_100_000_000, "preclose": 1_100_000_000_000}[phase],
                }}},
                "rankings": [{"symbol": code} for code in symbols],
                "stock_names": {code: f"랭킹 {code}" for code in symbols},
                "etf_symbols": symbols[-1:],
            }

    monkeypatch.setattr(cli_module, "datetime", SlotDatetime)
    from stock_monitor.notify import briefing_market
    assert briefing_market.approved_reader() is None
    monkeypatch.setattr(briefing_market,"approved_reader",lambda:FakeToss())
    monkeypatch.setattr(cli_module,"TossPriorityQuoteProvider",lambda **_: (_ for _ in ()).throw(AssertionError("must use existing shared reader")))
    monkeypatch.setattr(
        cli_module, "_collect_scheduled_market_briefing_news_observations",
        lambda *_, **__: {"ok": True, "target_stock_codes": list(names)},
    )
    monkeypatch.setattr(cli_module, "_build_daily_briefing_market_reference_lines", lambda *_: ["전일 저장 지수"])
    monkeypatch.setattr(cli_module, "_build_market_briefing_news_observation_lines", lambda *_, **__: ["뉴스 관찰", "반복 뉴스"])
    sends = []
    monkeypatch.setattr(cli_module, "send_telegram_message", lambda _token, _chat, body, **_: sends.append(body) or "fake")

    naver_calls = []

    def missing_naver(code, **_):
        naver_calls.append(code)
        raise RuntimeError("fixture has no fallback quote")

    monkeypatch.setattr(cli_module, "fetch_stock_quote_snapshot", missing_naver)
    for phase in clocks:
        assert cli_module._run_scheduled_market_briefing_slot(
            config, repository, slot=phase, dry_run=False, allow_repeat=False, allow_late=False, limit=5,
        ) == 0

    mood, lunch, preclose = sends
    assert "당일 지수: KOSPI 5304.54 (+0.71%), KOSDAQ 716.10 (+1.45%)" in mood
    assert "외국인 순유출 2347억" in mood
    assert "Toss 현재가: 313,500원 · 조회 26.12.07 09:15" in mood
    assert "Toss 거래대금 상위 Top8" in mood and "Toss 거래대금 상위 ETF Top1" in mood
    assert "전일 저장 지수" in mood and "반복 뉴스" in mood
    assert preclose.splitlines() == [
        "장마감 전 점검 · 26.12.07 15:15 · KST",
        "",
        "Toss 장중 잠정 · 조회 15:16",
        "코스피 5,229.62p (-0.23%) · 시세 기준 15:15",
        *([] if partial else [
            "코스닥 708.21p (-0.45%) · 시세 기준 15:15",
            "코스피 외국인 순매도 1.0조 원 · 잠정 15:15",
        ]),
        "",
        "우선 확인 후보",
        "- 에이피알 · Toss 303,000원 · 조회 15:16",
        "- 롯데쇼핑 · 장중 시세 확인 불가" if partial else "- 롯데쇼핑 · Toss 81,300원 · 조회 15:16",
        "",
        "후보·뉴스 근거 /daily/2026-12-07/candidates",
        "최근 저장 시장·ETF /market",
    ]
    assert naver_calls == (["023530"] if partial else [])
    assert lunch.splitlines() == [
        "국장 점심 브리핑 · 26.12.07 12:00 · KST",
        "",
        "Toss 장중 시장 · 조회 12:02",
        "코스피 +1.20% · 시세 기준 12:01",
        "코스닥 +0.66% · 시세 기준 12:01",
        "코스피 외국인 순매도 6,161억 원 · 잠정 12:01",
        "",
        "당일 누적 리포트 2건 / 2종목",
        "",
        "우선 확인 후보",
        "- 에이피알 · Toss 313,500원 · 조회 12:02",
        "- 롯데쇼핑 · Toss 83,400원 · 조회 12:02",
        "",
        "후보·뉴스 근거 /daily/2026-12-07/candidates",
        "최근 저장 시장·ETF /market",
    ]
    assert "09:15" not in lunch and "→" not in lunch
    phase = "lunch"
    assert cli_module._run_scheduled_market_briefing_slot(
        config, repository, slot=phase, dry_run=False, allow_repeat=False, allow_late=False, limit=5,
    ) == 0
    assert len(sends) == 3

    # Ranking freshness is irrelevant to individual noon observations.
    market = FakeToss().get_market_context(reference_date=business_date, priority_symbols=tuple(names))
    market.update({"ranked_at": "2026-12-04T15:15:00+09:00"})
    market["market_prices"][0]["timestamp"] = "2026-12-04T15:15:00+09:00"
    market["market_prices"][1]["timestamp"] = "2026-12-07T03:01:00Z"
    market["investor_flow"]["KOSPI"]["updatedAt"] = "2026-12-07T12:03:00+09:00"
    assert cli_module._build_market_briefing_compact_market_lines({"market_context": market}, business_date) == [
        "Toss 장중 시장 · 조회 12:02",
        "코스닥 +0.66% · 시세 기준 12:01",
    ]
    market["cache"] = "stale"
    assert cli_module._build_market_briefing_compact_market_lines({"market_context": market}, business_date) == [
        "확인된 당일 지수·외국인 수급 없음",
    ]


def test_lunch_candidates_keep_valid_naver_fallback_without_placeholder_times() -> None:
    business_date = date(2026, 12, 7)
    candidates = [
        {"stock_code": "111111", "stock_name": "예시A"},
        {"stock_code": "222222", "stock_name": "예시B"},
    ]
    toss = {"payload": {
        "live_fetch": True, "priority_date": str(business_date),
        "fetched_at": "2026-12-07T03:02:00Z",
        "quotes": [{"symbol": "111111", "lastPrice": 95500, "timestamp": "2026-12-07T03:03:00Z"}],
    }}
    naver = {
        "111111": SimpleNamespace(current_price=95100, trade_time=datetime.fromisoformat("2026-12-07T03:01:00Z")),
        "222222": SimpleNamespace(current_price=60500, trade_time=datetime.fromisoformat("2026-12-06T15:00:00Z")),
    }
    lines = cli_module._build_market_briefing_priority_candidate_lines(
        candidates, toss_context=toss, business_date=business_date, include_live_candidate_quotes=True,
        naver_quote_fetcher=lambda code, **_: naver[code], timeout_seconds=1, show_timezone=False, compact_slot="lunch",
    )
    assert lines == [
        "우선 확인 후보",
        "- 예시A · Naver 참고 95,100원 · 시세 기준 12:01",
        "- 예시B · 장중 시세 확인 불가",
    ]

    calls = []

    def naver_lookup(code, **_):
        calls.append(code)
        return naver[code]

    assert cli_module._build_market_briefing_priority_candidate_lines(
        candidates, toss_context=toss, business_date=business_date, include_live_candidate_quotes=True,
        naver_quote_fetcher=naver_lookup, timeout_seconds=1, show_timezone=False, compact_slot="preclose",
    ) == ["우선 확인 후보", "- 예시A · 장중 시세 확인 불가", "- 예시B · 장중 시세 확인 불가"]
    assert calls == ["222222"]

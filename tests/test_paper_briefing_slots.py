from datetime import datetime, time
from zoneinfo import ZoneInfo

import pytest

from stock_monitor.notify import paper_briefing
import stock_monitor.cli as cli
from test_market_briefing_delivery import _config_and_repository, _configure_market_briefing_fakes
from test_paper_briefing import snapshot


@pytest.mark.parametrize("slot,hour,minute", [("mood",9,15), ("lunch",12,0), ("preclose",15,15)])
def test_scheduled_briefing_keeps_one_delivery_per_slot(monkeypatch, tmp_path, slot, hour, minute):
    now = datetime(2026, 12, 22, hour, minute, tzinfo=ZoneInfo("Asia/Seoul"))
    class SlotDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return now.astimezone(tz) if tz else now.replace(tzinfo=None)
    config, repository = _config_and_repository(tmp_path, monkeypatch)
    _configure_market_briefing_fakes(monkeypatch)
    monkeypatch.setattr(cli,"datetime", SlotDatetime)
    monkeypatch.setattr(paper_briefing,"_monitor_directory",lambda: tmp_path)
    monkeypatch.setattr(paper_briefing,"_ming_host",lambda: True)
    monkeypatch.setattr(paper_briefing, "_approved_sidecar", lambda _path: True)
    # The new index lane is independent and explicitly mocked; no provider DNS in a slot-unit test.
    monkeypatch.setattr(paper_briefing, "_naver_index_lines", lambda _now: ["synthetic index observation"])
    monkeypatch.setenv("STOCK_MONITOR_PAPER_BRIEFING_ENABLED","1")
    snapshot(tmp_path,when=now)
    (tmp_path/"KrReportPaperSnapshot.exe").write_text("fixture")
    calls=[]
    sends=[]
    monkeypatch.setattr(paper_briefing.subprocess,"run",lambda *a, **k: calls.append((a,k)) or type("Result",(),{"returncode":0})())
    def builder(*_args, **kwargs):
        assert kwargs["toss_context"] == {"payload": {}, "market_context": {}, "names_by_symbol": {}}
        return "기존 시장 브리핑"
    monkeypatch.setattr(cli,"_build_market_briefing_message",builder)
    monkeypatch.setattr(cli,"send_telegram_message",lambda _token, _chat, message, **kwargs: sends.append(message) or "fake")
    delivery = dict(slot=slot, dry_run=False, allow_repeat=False, allow_late=False, limit=5)
    assert cli._run_scheduled_market_briefing_slot(config,repository,**delivery) == 0
    assert cli._run_scheduled_market_briefing_slot(config,repository,**delivery) == 0
    assert len(calls) == len(sends) == 1
    assert sends[0].startswith("기존 시장 브리핑\n\n")
    assert "장중 분봉" in sends[0] and "A/B 장전" in sends[0]
    assert "0건" not in sends[0]
    assert repository.has_successful_delivery(now.date(),cli._market_briefing_slot_delivery_channel(slot))

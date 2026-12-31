from datetime import datetime, timedelta
import json
from pathlib import Path
from zoneinfo import ZoneInfo

from stock_monitor.notify import paper_briefing

NOW = datetime(2026, 12, 22, 12, 0, tzinfo=ZoneInfo("Asia/Seoul"))

def snapshot(tmp_path: Path, *, when=NOW, host="UNCONFIGURED_OPERATOR", day="2026-12-22"):
    path = tmp_path / "paper-report-latest.json"
    path.write_text(json.dumps(dict(
        schemaVersion=1, host=host, session=day, checkedAt=when.isoformat(), rows=[
            dict(key="ab_morning", state="FREEZE_MISSING", observedAt=when.isoformat(),
                 detail="UNTRUSTED TEXT"),
            dict(key="ab_after_close", state="NOT_DUE"),
            dict(key="intraday_supervisor", state="WATCHLIST_REQUIRED"),
            dict(key="intraday_minutes", state="WATCHLIST_REQUIRED"),
            dict(key="intraday_fills", state="BLOCKED_DATA", simulatedFills=0),
        ],
    )), encoding="utf-8")
    return path

def test_same_day_ming_rows_and_no_untrusted_detail(tmp_path):
    result = paper_briefing.format_section(snapshot(tmp_path), now=NOW)
    assert len(result) == 6
    assert "장중 모의체결" in "\n".join(result)
    assert "당일 감시목록" in "\n".join(result)
    assert "0건" not in "\n".join(result)
    assert "UNTRUSTED" not in "\n".join(result)

def test_reject_previous_day_wrong_host_and_stale(tmp_path):
    for kw in ({"day":"2026-12-21"}, {"host":"UNCONFIGURED_DEVELOPMENT"}, {"when":NOW-timedelta(minutes=20)}, {"when":NOW+timedelta(minutes=2)}):
        lines = paper_briefing.format_section(snapshot(tmp_path,**kw), now=NOW)
        assert len(lines) == 2 and "확인된" in lines[-1]
    assert len(paper_briefing.format_section(tmp_path/"missing", now=NOW)) == 2

def test_message_is_single_and_preserves_existing_text():
    s = ["모의매매 점검","- 검증 증거 없음"]
    assert paper_briefing.append_section("원래 메시지",s) == "원래 메시지\n\n모의매매 점검\n- 검증 증거 없음"
    capped = paper_briefing.append_section("예"*4070, ["모의매매 점검", "😀"*50])
    assert len(capped.encode("utf-16-le"))//2 <= 4096
    assert capped.startswith("예"*4070)

def test_refresh_not_run_in_preview_or_failure(tmp_path, monkeypatch):
    helper = tmp_path / "KrReportPaperSnapshot.exe"
    helper.write_bytes(b"fake")
    monkeypatch.setattr(paper_briefing, "_monitor_directory", lambda: tmp_path)
    monkeypatch.setattr(paper_briefing, "_ming_host", lambda: True)
    calls=[]
    def fake_run(*arg, **kw):
        calls.append((arg,kw))
        return type("Result", (), {"returncode":1})()
    monkeypatch.setattr(paper_briefing.subprocess, "run", fake_run)
    monkeypatch.setattr(paper_briefing, "_approved_sidecar", lambda _path: True)
    monkeypatch.setenv("STOCK_MONITOR_PAPER_BRIEFING_ENABLED", "1")
    snapshot(tmp_path)
    assert "당일 감시목록" in "\n".join(paper_briefing.scheduled_section(now=NOW, preview=True))
    assert calls == []
    assert "확인된" in "\n".join(paper_briefing.scheduled_section(now=NOW, preview=False))
    assert len(calls)==1 and calls[0][1]["shell"] is False

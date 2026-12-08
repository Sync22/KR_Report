from datetime import date, datetime
from zoneinfo import ZoneInfo

from stock_monitor.preliminary_market_close import capture_missing, eligible_slot

DAY = date(2026, 12, 8)
PREVIOUS = date(2026, 12, 7)

def at(clock):
    return datetime.fromisoformat(f"{DAY}T{clock}").replace(tzinfo=ZoneInfo("Asia/Seoul"))

def test_bounded_capture_slots_and_holiday():
    for clock in ("16:05", "17:06", "18:05", "19:09"):
        assert eligible_slot(at(clock), set())
    for clock in ("16:04", "16:14", "19:30", "20:05"):
        assert not eligible_slot(at(clock), set())
    assert not eligible_slot(at("16:05"), {DAY})

def test_partial_retry_does_not_fetch_saved_keys(tmp_path):
    path = tmp_path / "close.json"
    calls = []
    candles = {"candles": [
        {"timestamp": "2026-12-08T00:00:00+09:00", "closePrice": "105"},
        {"timestamp": "2026-12-07T00:00:00+09:00", "closePrice": "100"},
    ]}
    def first(metric):
        calls.append(metric)
        return candles if metric == "kospi" else {}
    a = capture_missing(path, DAY, PREVIOUS, at("16:05"), first)
    assert calls == ["kospi", "kosdaq", "foreignFlow"]
    assert a["kospi"]["value"] == 5
    assert a["kosdaq"] is None
    def second(metric):
        calls.append(metric)
        return candles if metric == "kosdaq" else {"records": [
            {"date": str(DAY), "updatedAt": "2026-12-08T15:50:00+09:00", "foreigner": {"buyAmount": "12", "sellAmount": "12"}}
        ]}
    calls.clear()
    b = capture_missing(path, DAY, PREVIOUS, at("17:05"), second)
    assert calls == ["kosdaq", "foreignFlow"]
    assert b["kospi"] == a["kospi"]
    assert b["foreignFlow"]["value"] == 0
    calls.clear()
    assert capture_missing(path, DAY, PREVIOUS, at("18:05"), second) == b
    assert not calls

def test_reject_previous_close_as_today_and_preclose_flow(tmp_path):
    def fetch(metric):
        if metric == "foreignFlow":
            return {"records":[{"date":str(DAY),"updatedAt":"2026-12-08T15:15:00+09:00","foreigner":{"buyAmount":"10","sellAmount":"5"}}]}
        return {"candles":[{"timestamp":"2026-12-07T00:00:00+09:00","closePrice":"100"}]}
    result = capture_missing(tmp_path / "close.json", DAY, PREVIOUS, at("16:05"), fetch)
    assert all(result[key] is None for key in ("kospi", "kosdaq", "foreignFlow"))


def test_throttle_keeps_saved_fields_and_honors_backoff(tmp_path):
    from stock_monitor.fetch.toss_openapi import TossOpenApiHttpError

    path = tmp_path / "close.json"
    calls = []
    def throttled(metric):
        calls.append(metric)
        if metric == "kospi":
            return {"candles": [
                {"timestamp": "2026-12-08T00:00:00+09:00", "closePrice": "101"},
                {"timestamp": "2026-12-07T00:00:00+09:00", "closePrice": "100"},
            ]}
        raise TossOpenApiHttpError("test", status_code=429, retry_after="4000")
    result = capture_missing(path, DAY, PREVIOUS, at("16:05"), throttled)
    assert result["kospi"]["value"] == 1
    assert calls == ["kospi", "kosdaq"]
    calls.clear()
    assert capture_missing(path, DAY, PREVIOUS, at("17:05"), throttled)["kospi"]["value"] == 1
    assert not calls

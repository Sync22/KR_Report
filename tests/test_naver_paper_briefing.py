from datetime import datetime,timedelta
import json
from zoneinfo import ZoneInfo
import pytest
from stock_monitor.notify import paper_briefing as p

NOW=datetime(2026,12,22,15,15,tzinfo=ZoneInfo("Asia/Seoul"))
DAY=NOW.date().isoformat()
ROOT=("StockMonitor","KRReport-Intraday-Operator","minute-observation-recovery")

def fixture(tmp_path,monkeypatch,*,checked=None,name="1510"):
    monkeypatch.setenv("LOCALAPPDATA",str(tmp_path))
    d=tmp_path.joinpath(*ROOT);d.mkdir(parents=True,exist_ok=True)
    checked=checked or NOW-timedelta(minutes=5)
    end=checked.replace(second=0,microsecond=0)
    row=dict(host="UNCONFIGURED_OPERATOR", reportDate=DAY, checkedAt=checked.isoformat(),
             source="NAVER_PAY_SECURITIES/KRX/regular", status="OBSERVATION_SAVED",
             usableForFill=False, ordersInvoked=False,
             items=[dict(symbol="005930",http="200",checkedAt=checked.isoformat(),
                         bars=[dict(time=(end-timedelta(minutes=1)).isoformat(),end=end.isoformat(),
                                    open=10,high=12,low=9,close=11,volume=100)])])
    return d / f"{DAY}__{name}.json",row

def write(path,row):
    path.write_text(json.dumps(row),encoding="utf-8")

def test_recent_real_bucket_receipt(tmp_path,monkeypatch):
    f,s=fixture(tmp_path,monkeypatch);write(f,s)
    line=p._naver_minute_observation_line(NOW)
    assert "1종목" in line and "1봉" in line
    assert "15:09" in line and "15:10" in line and "호가·모의체결 근거 아님" in line

@pytest.mark.parametrize("change",[
    {"host":"UNCONFIGURED_DEVELOPMENT"},{"reportDate":"2026-12-21"},{"status":"NO_FRESH_VALID_ROWS"},
    {"source":"TOSS"},{"usableForFill":True},{"ordersInvoked":True},
    {"items":[]},
])
def test_wrong_provenance_not_reported(tmp_path,monkeypatch,change):
    f,s=fixture(tmp_path,monkeypatch);write(f,s|change)
    assert p._naver_minute_observation_line(NOW) is None

def test_sanity_stale_and_wrong_bucket_unreported(tmp_path,monkeypatch):
    sanity,s=fixture(tmp_path,monkeypatch,name="naver-sanity");write(sanity,s)
    stale,s=fixture(tmp_path,monkeypatch,name="1505",checked=NOW-timedelta(minutes=10));write(stale,s)
    wrong,s=fixture(tmp_path,monkeypatch,name="1515",checked=NOW-timedelta(minutes=5));write(wrong,s)
    assert p._naver_minute_observation_line(NOW) is None

def test_repeated_or_inconsistent_bar_counts_not_reported(tmp_path,monkeypatch):
    f,s=fixture(tmp_path,monkeypatch)
    bars=s["items"][0]["bars"]
    bars.append(bars[0].copy());write(f,s)
    assert p._naver_minute_observation_line(NOW) is None
    bars.pop()
    bars[0]["close"]=20;write(f,s)
    assert p._naver_minute_observation_line(NOW) is None

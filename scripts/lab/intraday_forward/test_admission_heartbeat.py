import json
from datetime import datetime,timedelta
import ming_admission as admission
from ming_admission import can_start,score

GEN="11111111-2222-3333-4444-555555555555"
NOW=datetime.fromisoformat("2026-12-22T13:00:15+09:00")
DAY=NOW.date().isoformat()

def proof(tmp_path, age=12, reason="stream_open"):
    cases={
        "shadow-watchlist":dict(enabled=True,session=DAY,symbols=["005930"]),
        "shadow-ws-slot":dict(enabled=True,session=DAY,reservedFor="private-kr-orderbook",accountWideConfirmed=True,existingConnections=0),
        "shadow-ws-status":dict(session=DAY,subscriptions=1,reason=reason,generation=GEN,
          freshSymbols=["005930"],admissionBasis="measured_inventory",ackAt=(NOW-timedelta(seconds=20)).isoformat(),checkedAt=(NOW-timedelta(seconds=age)).isoformat(),
          lastPublishedAt=(NOW-timedelta(seconds=age+1)).isoformat())
    }
    for k,v in cases.items():
        (tmp_path/(k+".json")).write_text(json.dumps(v))
    return score(tmp_path,NOW)

def test_heartbeat_not_quote_age(tmp_path,monkeypatch):
    assert admission.MING_SYMBOLS == ()
    monkeypatch.setattr(admission,"MING_SYMBOLS",("005930",))
    p=proof(tmp_path)
    coverage={"state":"complete","expectedSymbols":1,"observedSymbols":1,"missingSymbols":[]}
    assert p["admission"]=="LOCAL_SIGNED_QUOTE_VERIFICATION_REQUIRED"
    assert not can_start(p,{"session":DAY,"coverage":coverage,"state":"active","openedAt":"2026-12-22T12:59:45+09:00","generation":GEN,"freshSymbols":[]})
    assert not can_start(p,{"session":DAY,"coverage":coverage,"state":"active","openedAt":"2026-12-22T12:59:45+09:00","generation":"different","freshSymbols":["005930"]})
    assert not can_start(p,{"session":DAY,"coverage":coverage,"state":"active","openedAt":"2026-12-22T12:59:45+09:00","generation":GEN,"freshSymbols":["000660"]})
    assert can_start(p,{"session":DAY,"coverage":coverage,"state":"active","openedAt":"2026-12-22T12:59:45+09:00","generation":GEN,"freshSymbols":["005930"]})

def test_stale_or_closed_status_cannot_admit(tmp_path,monkeypatch):
    monkeypatch.setattr(admission,"MING_SYMBOLS",("005930",))
    assert proof(tmp_path,age=41)["admission"]!="LOCAL_SIGNED_QUOTE_VERIFICATION_REQUIRED"
    assert proof(tmp_path,age=1,reason="awaiting_account_inventory")["admission"]!="LOCAL_SIGNED_QUOTE_VERIFICATION_REQUIRED"

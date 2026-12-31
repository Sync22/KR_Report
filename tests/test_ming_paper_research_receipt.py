import pytest
from pathlib import Path
from test_ming_toss_paper_fallback import CAL, FAIL, NOW, U, B, ADJUSTED, HOST, DAY
from ming_paper_ab_monitor_only import build as _build
from ming_paper_research_receipt import collect, publish_once

def build(*args, **kwargs):
    return _build(*args, expected_host=HOST, legacy_last_session=DAY, **kwargs)

@pytest.fixture(autouse=True)
def configured_fixture(monkeypatch, tmp_path):
    import ming_paper_research_receipt as lane
    monkeypatch.setenv("KR_AB_OPERATOR_HOST",HOST)
    db=(tmp_path/"synthetic-source.db").resolve()
    db.touch()
    monkeypatch.setattr(lane,"DB",db)

def test_observer_holds_canonical_and_records_saved_sample(monkeypatch, tmp_path):
    import ming_paper_research_receipt as lane
    monkeypatch.setattr(lane, "read_ming_db", lambda *_: ([U],[B]))
    monkeypatch.setattr(lane, "read_candle_proof", lambda *_: ADJUSTED)
    status=build("after-close",NOW,CAL,FAIL)
    r=collect(status,CAL,FAIL,NOW)
    assert status["state"]=="HOLD_KRX_HTTP_401"
    assert r["researchTurnoverSample"]["sampleCount"]==1
    assert r["adjustedCandleObservations"][0]["symbol"]=="034730"
    assert not r["fallbackUsed"] and not r["writesCanonicalLedger"]
    publish_once(tmp_path,r)
    files=list(tmp_path.glob("*.json"))
    assert len(files)==1
    old=files[0].read_bytes()
    publish_once(tmp_path,r)
    assert files[0].read_bytes()==old

def test_research_file_failure_does_not_change_canonical_hold(monkeypatch):
    import ming_paper_research_receipt as lane
    monkeypatch.setattr(lane, "read_ming_db", lambda *_: (_ for _ in ()).throw(OSError("blocked")))
    monkeypatch.setattr(lane, "read_candle_proof", lambda *_: {**ADJUSTED,"basisDate":"2026-12-19"})
    status=build("morning",NOW,CAL,FAIL)
    r=collect(status,CAL,FAIL,NOW)
    assert status["state"]=="HOLD_KRX_HTTP_401"
    assert r["researchTurnoverSample"]["sampleCount"]==0 and r["adjustedCandleObservations"]==[]
    assert "PERSISTED_TOSS_DB_UNAVAILABLE" in r["blockerCodes"]
    assert collect({**status,"state":"OK"},CAL,FAIL,NOW) is None

def test_saved_receipt_retains_source_time_and_actual_analysis_time(monkeypatch):
    import ming_paper_research_receipt as lane
    from datetime import datetime
    old="2026-12-22T09:05:00+09:00"
    receipt={**build("morning-watchdog",NOW,CAL,FAIL),"checkedAt":old}
    monkeypatch.setattr(lane,"saved_inputs",lambda *args: (receipt,CAL,FAIL,__import__("json").dumps(receipt).encode()))
    monkeypatch.setattr(lane,"read_ming_db",lambda *_: ([U],[B]))
    monkeypatch.setattr(lane,"read_candle_proof",lambda *_: ADJUSTED)
    report=lane.analyze_saved("morning-watchdog",NOW)
    assert report["checkedAt"]==NOW.isoformat() and report["sourceCheckedAt"]==old
    assert report["sourceReceiptPhase"]=="morning-watchdog"
    receipt["date"]="2026-12-21"
    import pytest
    with pytest.raises(ValueError):
        lane.analyze_saved("morning-watchdog",NOW)

def test_future_and_recovered_401_do_not_publish(monkeypatch):
    from copy import deepcopy
    import ming_paper_research_receipt as lane
    monkeypatch.setattr(lane,"read_ming_db",lambda *_: ([U],[B]))
    receipt=build("close-watchdog",NOW,CAL,FAIL)
    assert lane.collect({**receipt,"checkedAt":"2026-12-22T16:00:00+09:00"},CAL,FAIL,NOW) is None
    recovered=deepcopy(FAIL); recovered["admission"]["validatedBasisMarkets"]=["KOSPI","KOSDAQ"]
    assert lane.collect(receipt,CAL,recovered,NOW) is None

def test_invalid_existing_receipt_is_preserved_and_revised(monkeypatch,tmp_path):
    import ming_paper_research_receipt as lane
    monkeypatch.setattr(lane,"read_ming_db",lambda *_: ([U],[B]))
    status=build("close-watchdog",NOW,CAL,FAIL)
    r=lane.collect(status,CAL,FAIL,NOW)
    old=tmp_path / f"{r['tradeDate']}__{r['phase']}.json"
    old.write_text("invalid")
    revised=lane.publish_once(tmp_path,r)
    assert revised!=old and old.read_text()=="invalid" and revised.is_file()
    assert lane.publish_once(tmp_path,r)==revised and len(list(tmp_path.glob("*.json")))==2

def test_saved_price_received_before_basis_does_not_rank():
    from test_ming_toss_paper_fallback import inspect_saved
    stale={**B,"fetched_at":"2026-12-20T20:05:00+09:00"}
    r=inspect_saved(CAL,FAIL,"2026-12-22",NOW,[U],[stale])
    assert r["researchTurnoverSample"]["sampleCount"]==0

def test_concurrent_revision_and_exact_lineage(monkeypatch,tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    from hashlib import sha256
    import ming_paper_research_receipt as lane
    monkeypatch.setattr(lane,"read_ming_db",lambda *_: ([U],[B]))
    receipt=build("close-watchdog",NOW,CAL,FAIL)
    raw=(__import__('json').dumps(receipt)+'\r\n').encode()
    r=lane.collect(receipt,CAL,FAIL,NOW,raw)
    assert r["sourceReceiptSha256"]==sha256(raw).hexdigest()
    assert r["sourceReceiptFilename"]=="2026-12-22__close-watchdog.json"
    p=tmp_path / r["sourceReceiptFilename"]
    p.write_text("invalid old")
    with ThreadPoolExecutor(max_workers=4) as pool:
        outputs=list(pool.map(lambda _:lane.publish_once(tmp_path,r),range(8)))
    assert len(set(outputs))==1 and all(x!=p for x in outputs)
    assert len(list(tmp_path.glob("*.json")))==2 and p.read_text()=="invalid old"

def test_unsafe_old_receipt_does_not_claim_valid_sample(monkeypatch,tmp_path):
    import json
    import ming_paper_research_receipt as lane
    monkeypatch.setattr(lane,"read_ming_db",lambda *_: ([U],[B]))
    r=lane.collect(build("close-watchdog",NOW,CAL,FAIL),CAL,FAIL,NOW)
    old=tmp_path / r["sourceReceiptFilename"]
    old.write_text(json.dumps({**r,"armAdmitted":{"A":True,"B":False}}))
    assert lane.publish_once(tmp_path,r)!=old

def test_already_verified_market_does_not_reuse_stale_error(monkeypatch):
    from copy import deepcopy
    import ming_paper_research_receipt as lane
    monkeypatch.setattr(lane,"read_ming_db",lambda *_: ([U],[B]))
    proof=deepcopy(FAIL); proof["admission"]["validatedBasisMarkets"]=["KOSPI"]
    assert lane.collect(build("close-watchdog",NOW,CAL,FAIL),CAL,proof,NOW) is None

def test_source_bytes_and_parsed_receipt_must_match(monkeypatch):
    import json
    import ming_paper_research_receipt as lane
    monkeypatch.setattr(lane,"read_ming_db",lambda *_: ([U],[B]))
    status=build("close-watchdog",NOW,CAL,FAIL)
    raw=json.dumps({**status,"phase":"morning"}).encode()
    assert lane.collect(status,CAL,FAIL,NOW,raw) is None

def test_good_research_revises_error_and_retries_out_of_order(monkeypatch,tmp_path):
    from datetime import timedelta
    import ming_paper_research_receipt as lane
    receipt=build("close-watchdog",NOW,CAL,FAIL)
    monkeypatch.setattr(lane,"read_ming_db",lambda *_: (_ for _ in ()).throw(OSError()))
    no_data=lane.collect(receipt,CAL,FAIL,NOW)
    a=lane.publish_once(tmp_path,no_data)
    monkeypatch.setattr(lane,"read_ming_db",lambda *_: ([U],[B]))
    b=lane.publish_once(tmp_path,lane.collect(receipt,CAL,FAIL,NOW+timedelta(seconds=2)))
    c=lane.publish_once(tmp_path,lane.collect(receipt,CAL,FAIL,NOW+timedelta(seconds=1)))
    assert a!=b and b==c and len(list(tmp_path.glob("*.json")))==2

@pytest.mark.parametrize("mutation",[
    lambda r:r.update(executionAllowed=True,realOrders=1),
    lambda r:r["marketMetrics"]["KOSPI"].update(rosterMatchedRows=999),
    lambda r:r["adjustedCandleObservations"].append(r["adjustedCandleObservations"][0]),
])
def test_unknown_or_incoherent_existing_receipt_is_revised(monkeypatch,tmp_path,mutation):
    import json
    import ming_paper_research_receipt as lane
    monkeypatch.setattr(lane,"read_ming_db",lambda *_: ([U],[B]))
    monkeypatch.setattr(lane,"read_candle_proof",lambda *_: ADJUSTED)
    r=lane.collect(build("close-watchdog",NOW,CAL,FAIL),CAL,FAIL,NOW)
    bad=json.loads(json.dumps(r)); mutation(bad)
    old=tmp_path / r["sourceReceiptFilename"]
    old.write_text(json.dumps(bad))
    assert lane.publish_once(tmp_path,r)!=old
    assert json.loads(old.read_text())==bad

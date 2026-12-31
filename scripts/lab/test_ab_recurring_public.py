"""Synthetic recurring-date authority and unarmed public legacy A/B contract."""
import datetime as dt
import hashlib
import json
from pathlib import Path
from unittest.mock import patch
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import ab_recurring_projection as p
import ming_paper_ab_monitor_only as monitor
from toss_fallback_observer import toss_fallback as fallback

DAY = "2030-01-07"
BASIS = "2030-01-04"
HOST = "OPERATOR_FIXTURE"
def at(h=10, m=5):
    return dt.datetime.fromisoformat(DAY + f"T{h:02d}:{m:02d}:00+09:00")
def projection():
    return {"date": DAY, "basisDate": BASIS, "marketOpens": at(10,0).isoformat(),
            "marketCloses": at(15,30).isoformat(), "proofSha256": "a"*64,
            "source": "KR_TRADING_CALENDAR_V2"}
def admission():
    return {"schemaVersion":1,"reportDate":DAY,"host":HOST,"paperOnly":True,
            "admission":{"basisDate":BASIS,"aprKrxOwnership":"PAUSED",
                         "validatedBasisMarkets":["KOSPI","KOSDAQ"]}}
def test_recurring_monitor_requires_verified_current_proof():
    fake_static={"sessions":[{"date":DAY}]}
    assert monitor.build("morning",at(),fake_static,admission(),expected_host=HOST)["state"]=="HOLD_NO_VERIFIED_SESSION"
    got=monitor.build("morning",at(),fake_static,admission(),projection=projection(),expected_host=HOST)
    assert got["state"]=="READ_ONLY_MONITOR_NO_PAPER_ACTIVATION"
    assert got["providerCalls"]==0 and got["paperExecutionInvoked"] is False and got["fillsVerified"] is None
    assert got["basisDate"]==BASIS
def test_wrong_date_basis_host_or_partial_never_promoted():
    for key,val in [("date","2030-01-08"),("basisDate","2030-01-08"),("proofSha256","bad")]:
        q=projection();q[key]=val
        assert monitor.build("morning",at(),{},admission(),projection=q,expected_host=HOST)["state"]=="HOLD_NO_VERIFIED_SESSION"
    a=admission();a["admission"]["basisDate"]="2030-01-03"
    assert monitor.build("morning",at(),{},a,projection=projection(),expected_host=HOST)["state"].startswith("HOLD_NO_SAME_DATE")
    a=admission();a["admission"]["validatedBasisMarkets"]=["KOSPI"]
    assert monitor.build("morning",at(),{},a,projection=projection(),expected_host=HOST)["state"]=="HOLD_EXACT_BASIS_UNVERIFIED"
    assert monitor.build("morning",at(),{},admission(),projection=projection(),expected_host="OTHER_FIXTURE")["state"].startswith("HOLD_NO_SAME_DATE")
def test_legacy_boundary_explicit_only():
    calendar={"sessions":[{"date":DAY}]}
    assert monitor.build("morning",at(),calendar,admission(),expected_host=HOST,legacy_last_session=DAY)["state"]=="READ_ONLY_MONITOR_NO_PAPER_ACTIVATION"
    assert p.requires_recurring(DAY,None)
    assert p.requires_recurring(DAY,"2030-01-06")
def test_pinned_authority_delegation_and_missing_or_malformed(tmp_path):
    root=tmp_path.resolve();authority=root/"authority";authority.mkdir()
    core=authority/"calendar_core.py";core.write_text("CONTRACT = True\n",encoding="utf8")
    source=authority/"session_authority.py"
    proof={"session":DAY,"previousTradingDay":BASIS,"openAt":at(10,0).isoformat(),
           "closeAt":at(15,30).isoformat(),"proofSha256":"b"*64}
    source.write_text("from calendar_core import CONTRACT\n"+"def current_plan(now, root):\n    return "+repr(proof)+" if CONTRACT and now.date().isoformat()=="+repr(DAY)+" else None\n",encoding="utf8")
    pins={q.name:hashlib.sha256(q.read_bytes()).hexdigest() for q in (core,source)}
    assert p.recurring_plan(at(),root,authority,pins)["basisDate"]==BASIS
    assert p.recurring_plan(at(),root,authority,{}) is None
    assert p.configured_projection(at(),{}) is None
    assert p.recurring_plan(at()+dt.timedelta(days=1),root,authority,pins) is None
    source.write_text("raise AssertionError('tampered source executed')",encoding="utf8")
    assert p.recurring_plan(at(),root,authority,pins) is None
def test_fallback_unarmed_before_during_after_grant():
    for time,state in [(at(8,47),"TOSS_PREGRANT_OBSERVATION_ONLY"),(at(9,30),"TOSS_RECURRING_FORMAL_RUN_MISSING"),(at(10,0),"TOSS_OBSERVATION_EXPIRED_NO_RETROACTIVE")]:
        got=fallback.public_plan({},admission(),time,projection=projection())
        assert got["state"]==state and got["providerCalls"]==0 and got["executionAllowed"] is False
    assert fallback.public_plan({},admission(),at(9,30))["state"]=="NO_VERIFIED_SESSION"
    assert fallback.fetch(BASIS)["state"]=="TOSS_PUBLIC_EXECUTOR_UNARMED"
def test_public_main_no_configuration_never_writes_or_calls():
    with patch.dict("os.environ",{},clear=True),patch.object(sys,"argv",["monitor","morning"]):
        assert monitor.main()==2
    with patch.dict("os.environ",{},clear=True),patch.object(sys,"argv",["fallback"]):
        assert fallback.main()==2

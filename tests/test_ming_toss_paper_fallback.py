from datetime import datetime
from copy import deepcopy
import pathlib
import sqlite3
import pytest
import sys
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "scripts" / "lab"))
from ming_toss_paper_fallback import (
    inspect_saved as _inspect_saved, parse_adjusted_top2_proof as _parse_adjusted_top2_proof,
    read_ming_db,
)
HOST = "OPERATOR_FIXTURE"
def inspect_saved(*args, **kwargs):
    return _inspect_saved(*args, expected_host=HOST, **kwargs)
def parse_adjusted_top2_proof(*args, **kwargs):
    return _parse_adjusted_top2_proof(*args, expected_host=HOST, **kwargs)

DAY='2026-12-22'
BASIS='2026-12-21'
NOW=datetime.fromisoformat('2026-12-22T11:50:00+09:00')
CAL={"sessions":[{"date":BASIS, "open_at":BASIS+"T09:00:00+09:00","close_at":BASIS+"T15:30:00+09:00"},
                 {"date":DAY, "open_at":DAY+"T09:00:00+09:00","close_at":DAY+"T15:30:00+09:00"}]}
FAIL={"schemaVersion":1,"host":HOST,"reportDate":DAY,"paperOnly":True,"admission":{"basisDate":BASIS,"validatedBasisMarkets":[],
      "krxBasisProvider":{"KOSPI":{"status":"REQUEST_FAILED","rowsVerified":False,"httpStatus":401,"checkedAt":DAY+"T08:45:10+09:00"}}}}
U={"stock_code":"034730","market":"KOSPI","source":"toss_openapi","business_date":BASIS,"security_type":"STOCK","is_common_share":1,
   "fetched_at":BASIS+"T20:05:00+09:00"}
B={**U,"open_price":None,"high_price":None,"low_price":None,"close_price":553000,"volume":172598,"turnover":900000,"change_amount":1000}
CANDLE={"symbol":"034730","matching":[{"timestamp":BASIS+"T00:00:00+09:00","openPrice":"543000","highPrice":"554000",
        "lowPrice":"528000","closePrice":"553000","volume":"172598","currency":"KRW"}]}
ADJUSTED={"host":HOST,"purpose":"TOSS_PRIORITY_ADJUSTED_CANDLES_OBSERVATION_ONLY","marketOfficialKRX":False,
          "executionAllowed":False,"basisDate":BASIS,"checkedAt":DAY+"T11:48:30+09:00","http":200,"available":True,
          "adjusted":True,"symbolCount":1,"symbols":[CANDLE]}

def test_canonical_krx_preferred():
    proof=deepcopy(FAIL)
    proof["admission"]["validatedBasisMarkets"]=["KOSPI","KOSDAQ"]
    r=inspect_saved(CAL,proof,DAY,NOW,[U],[B])
    assert r["state"]=="krx_canonical_preferred" and not r["fallbackObservationUsed"]
    assert r["symbolObservations"]==[] and not r["fallbackUsed"]

def test_scope_and_thin_fields():
    r=inspect_saved(CAL,FAIL,DAY,NOW,[U,{**U,"stock_code":"111111","security_type":"ETF"}],
        [B,{**B,"stock_code":"111111"},{**B,"business_date":DAY},{**B,"market":"KR"},{**B,"source":"official_krx"}])
    assert r["unclassifiedKRDatedRowsExcluded"]==1
    assert r["marketMetrics"]["KOSPI"]["tossCommonStockRoster"]==1
    assert r["marketMetrics"]["KOSPI"]["rosterMatchedCompleteOhlcvTurnover"]==0
    assert r["fallbackObservationUsed"] and not r["fallbackUsed"] and r["armAdmitted"]=={"A":False,"B":False}
    obs=r["symbolObservations"]
    assert len(obs)==2
    assert obs[0]["turnoverKrw"]==900000 and obs[0]["exact21SessionTurnoverCount"]==1
    assert obs[0]["missingOhlcFields"]==["open_price","high_price","low_price"]
    assert obs[1]["commonStockRosterMatch"] is False
    assert all(not o["validForPaperFill"] for o in obs)

def test_never_admit_full_ohlc_without_separate_final_membership_kind_proofs():
    now=datetime.fromisoformat(DAY+"T08:47:00+09:00")
    r=inspect_saved(CAL,FAIL,DAY,now,[U],[{**B,"open_price":543000,"high_price":554000,"low_price":528000}])
    assert r["preopenWindowOpen"] and r["marketMetrics"]["KOSPI"]["rosterMatchedCompleteOhlcvTurnover"]==1
    assert "NO_INDEPENDENT_OFFICIAL_COMMON_STOCK_ROSTER" in r["blockerCodes"]
    assert "NO_EXACT_PREOPEN_KRX_KIND_ELIGIBILITY_PROOF" in r["blockerCodes"]
    assert not r["fallbackUsed"] and r["state"]=="fallback_data_blocked" and r["simulatedFills"] is None

def test_stale_or_out_of_order_provider_receipts_filtered():
    r=inspect_saved(CAL,FAIL,DAY,NOW,[U],[{**B,"fetched_at":DAY+"T15:00:00+09:00"}])
    assert not r["fallbackObservationUsed"] and r["symbolObservations"]==[]
    stale=deepcopy(FAIL);stale["reportDate"]=BASIS
    r=inspect_saved(CAL,stale,DAY,NOW,[U],[B])
    assert not r["fallbackObservationUsed"] and "KRX_FAILURE_NOT_PROVEN_FOR_EXACT_BASIS" in r["blockerCodes"]

def test_after_window_research_receipt_is_not_simulated_freeze():
    r=inspect_saved(CAL,FAIL,DAY,NOW,[U],[B])
    assert not r["preopenWindowOpen"] and r["fallbackObservationUsed"]
    assert "PREOPEN_WINDOW_CLOSED_OR_NOT_OPEN" in r["blockerCodes"]
    assert r["providerCalls"]==0 and not r["writesCanonicalLedger"] and not r["writesFallbackLedger"]

def test_adjusted_receipt_keeps_evidence_separate():
    result=parse_adjusted_top2_proof(ADJUSTED,BASIS,DAY,NOW)
    assert len(result)==1 and result[0]["closePrice"]==553000
    assert result[0]["adjusted"] and not result[0]["verifiedOfficialClose"] and not result[0]["validForPaperFill"]
    assert result[0]["observedAt"]!=result[0]["providerCandleDateMarker"] and result[0]["turnoverKrw"] is None

@pytest.mark.parametrize("mutator",[
    lambda x:x.update(executionAllowed=True),lambda x:x.update(adjusted=False),
    lambda x:x.update(symbolCount=2,symbols=[x["symbols"][0]]*2),
    lambda x:x["symbols"][0]["matching"][0].update(timestamp=DAY+"T00:00:00+09:00"),
    lambda x:x["symbols"][0]["matching"][0].update(openPrice="900000"),
])
def test_adjusted_rejects_stale_duplicate_unsafe_or_inconsistent(mutator):
    p=deepcopy(ADJUSTED);mutator(p)
    assert parse_adjusted_top2_proof(p,BASIS,DAY,NOW)==[]

def test_sqlite_reader_fetches_only_toss_exact_basis_roster_and_session_bars(tmp_path):
    f=tmp_path/"fixture.db"
    with sqlite3.connect(f) as c:
        c.execute("create table toss_stock_universe_cache(market,stock_code,security_type,is_common_share,business_date,fetched_at,source)")
        c.executemany("insert into toss_stock_universe_cache values(?,?,?,?,?,?,?)",
            [("KOSPI","034730","STOCK",1,BASIS,BASIS+"T20:05:00+09:00","toss_openapi"),("KOSPI","034730","STOCK",1,DAY,DAY+"T20:05:00+09:00","toss_openapi")])
        c.execute("create table stock_market_daily(market,stock_code,business_date,fetched_at,source,open_price,high_price,low_price,close_price,volume,turnover,change_amount)")
        c.executemany("insert into stock_market_daily values(?,?,?,?,?,?,?,?,?,?,?,?)",
            [("KOSPI","034730",BASIS,BASIS+"T20:05:00+09:00","toss_openapi",None,None,None,553000,1,553000,500),
             ("KOSPI","034730",BASIS,BASIS+"T20:05:00+09:00","official_krx",1,2,1,2,1,2,1)])
    fingerprint=f.read_bytes()
    u,b=read_ming_db(f,BASIS,[BASIS])
    assert len(u)==len(b)==1 and b[0]["open_price"] is None and f.read_bytes()==fingerprint
def test_toss_research_is_a_ranked_sample_never_an_ab_pool():
    k={**U,"market":"KOSDAQ","stock_code":"012330"}
    rows=[{**B,"turnover":2_000}, {**B,**k,"turnover":9_000}, {**B,"stock_code":"111111","turnover":99_000}]
    r=inspect_saved(CAL,FAIL,DAY,NOW,[U,k],rows)
    sample=r["researchTurnoverSample"]
    assert sample["cohort"]=="TOSS_SAVED_TURNOVER_SAMPLE_NOT_AB"
    assert sample["sampleCount"]==2 and sample["rosterCount"]==2 and not sample["marketWide"]
    assert [row["symbol"] for row in sample["rows"]]==["012330","034730"]
    assert not r["fallbackUsed"] and r["simulatedFills"] is None

def test_toss_research_excludes_duplicate_basis_rows_without_choosing_arbitrarily():
    r=inspect_saved(CAL,FAIL,DAY,NOW,[U],[B,{**B,"turnover":999999}])
    sample=r["researchTurnoverSample"]
    assert sample["sampleCount"]==0 and sample["excludedDuplicateCount"]==1

def test_toss_research_suppressed_if_canonical_krx_is_ready():
    proof=deepcopy(FAIL)
    proof["admission"]["validatedBasisMarkets"]=["KOSPI","KOSDAQ"]
    assert inspect_saved(CAL,proof,DAY,NOW,[U],[B])["researchTurnoverSample"] is None



def test_saved_evidence_host_requires_explicit_configuration(monkeypatch):
    monkeypatch.delenv("KR_AB_OPERATOR_HOST", raising=False)
    denied = _inspect_saved(CAL, FAIL, DAY, NOW, [U], [B])
    assert denied["canonicalKrxGate"] == "KRX_STATUS_NOT_VERIFIED"
    assert denied["providerCalls"] == 0
    assert _parse_adjusted_top2_proof(ADJUSTED, BASIS, DAY, NOW) == []
    monkeypatch.setenv("KR_AB_OPERATOR_HOST", HOST)
    accepted = _inspect_saved(CAL, FAIL, DAY, NOW, [U], [B])
    assert accepted["canonicalKrxGate"] == "KRX_HTTP_401"
    assert _parse_adjusted_top2_proof(ADJUSTED, BASIS, DAY, NOW)
    wrong = _inspect_saved(CAL, FAIL, DAY, NOW, [U], [B], expected_host="OTHER_FIXTURE")
    assert wrong["canonicalKrxGate"] == "KRX_STATUS_NOT_VERIFIED"
    assert _parse_adjusted_top2_proof(ADJUSTED, BASIS, DAY, NOW, expected_host="OTHER_FIXTURE") == []

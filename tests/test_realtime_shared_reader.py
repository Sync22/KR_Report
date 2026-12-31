"""No default direct Toss provider in scheduled 15:00 snapshot; test-only data."""
from datetime import date,datetime
from zoneinfo import ZoneInfo
from stock_monitor import cli
from stock_monitor.config import RuntimeConfig
from stock_monitor.db.repository import StockMonitorRepository
from stock_monitor.models import Report
from stock_monitor.notify import briefing_market
import hashlib
KST=ZoneInfo("Asia/Seoul")
DAY=date(2026,7,3)
def fixture(tmp_path,monkeypatch):
    config=RuntimeConfig.from_env(root_dir=tmp_path)
    repo=StockMonitorRepository(config.db_path,timezone=config.timezone);repo.initialize()
    repo.insert_reports([Report(business_date=DAY,stock_name=name,stock_code=code,title=f"{name} review",broker_name="Fixture Securities",published_at=datetime(2026,7,3,9,i),collected_at=datetime(2026,7,3,9,i,30),target_price_value=100000+i,source_id=f"rt-review-{code}",identity_key=f"rt-review-{code}") for i,(code,name) in enumerate((("483650","Dalba Global"),("462870","Shift Up")))])
    repo.rebuild_daily_summaries(DAY)
    attempts=[]
    def forbidden(*args,**kwargs):
        attempts.append("direct_provider_constructor")
        raise AssertionError("no direct Toss provider allowed")
    monkeypatch.setattr(cli,"TossPriorityQuoteProvider",forbidden)
    return config,repo,attempts
def payload(config,repo):
    return cli._build_realtime_first_review_snapshot_payload(config,repo,business_date=DAY,snapshot_time=datetime(2026,7,3,15,0).time(),generated_at=datetime(2026,7,3,15,1,tzinfo=KST))
def digest(repo):return hashlib.sha256(repo.db_path.read_bytes()).hexdigest()
def test_no_pin_stored_only_no_provider(tmp_path,monkeypatch):
    config,repo,attempts=fixture(tmp_path,monkeypatch);before=digest(repo)
    monkeypatch.setattr(briefing_market,"approved_reader",lambda:None)
    r=payload(config,repo)
    assert r["metadata"]["toss_observation_mode"]=="stored_only_shared_unavailable"
    assert r["metadata"]["read_only"] and not r["metadata"]["writes_db"]
    assert len(r["top2"])==2 and all(x["current_evidence"]["quote"]["status"]=="missing" for x in r["top2"])
    assert attempts==[] and digest(repo)==before
def test_shared_success_quote_and_other_lane_error_do_not_fallback(tmp_path,monkeypatch):
    config,repo,attempts=fixture(tmp_path,monkeypatch);before=digest(repo)
    calls=[]
    class Reader:
        def get_quotes(self,*,priority_date,symbols):
            calls.append(("quotes",priority_date,symbols))
            return {"configured":True,"live_fetch":True,"priority_date":DAY.isoformat(),"fetched_at":"2026-07-03T15:00:00+09:00","quotes":[{"symbol":c,"lastPrice":100000,"currency":"KRW","timestamp":"2026-07-03T15:00:00+09:00"} for c in symbols]}
        def get_market_context(self,*,reference_date,priority_symbols):
            calls.append(("market",reference_date,priority_symbols));raise RuntimeError("simulated shared market error")
    monkeypatch.setattr(briefing_market,"approved_reader",lambda:Reader())
    r=payload(config,repo)
    assert r["metadata"]["toss_observation_mode"]=="shared_next_reader"
    assert len(r["top2"])==2 and [c[0] for c in calls]==["quotes","market"]
    assert all(x["current_evidence"]["quote"]["status"]!="missing" for x in r["top2"])
    assert attempts==[] and digest(repo)==before
def test_denied_shared_read_stored_evidence_retained(tmp_path,monkeypatch):
    config,repo,attempts=fixture(tmp_path,monkeypatch);before=digest(repo)
    class Reader:
        def get_quotes(self,**kwargs):raise RuntimeError("simulated 401")
        def get_market_context(self,**kwargs):return {}
    monkeypatch.setattr(briefing_market,"approved_reader",lambda:Reader())
    r=payload(config,repo)
    assert len(r["top2"])==2 and all(x["current_evidence"]["quote"]["status"]=="missing" for x in r["top2"])
    assert attempts==[] and digest(repo)==before
def test_missing_pin_or_build_mismatch_never_http(tmp_path,monkeypatch):
    config,repo,attempts=fixture(tmp_path,monkeypatch)
    b=tmp_path/"BUILD_ID";b.write_text("different-build",encoding="ascii")
    monkeypatch.setattr(briefing_market,"BUILD",b)
    monkeypatch.setattr(briefing_market.socket,"gethostname",lambda:"UNCONFIGURED_OPERATOR")
    monkeypatch.setenv("STOCK_MONITOR_BRIEFING_SHARED_BUILD_ID","approved-build")
    monkeypatch.setattr(briefing_market,"HTTPConnection",lambda *a,**k:(_ for _ in ()).throw(AssertionError("must not connect")))
    assert briefing_market.approved_reader() is None
    assert payload(config,repo)["metadata"]["toss_observation_mode"]=="stored_only_shared_unavailable"
    assert attempts==[]

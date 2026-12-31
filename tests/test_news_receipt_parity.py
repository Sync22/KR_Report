from datetime import date,datetime
from pathlib import Path
from types import SimpleNamespace as NS
from dataclasses import replace
import hashlib,json,pytest
from stock_monitor import cli
from stock_monitor.models import NewsIntelligenceRun
DAY=date(2026,12,24)
def run(warnings=(),matched=0,parsed=0,stock="464500"):
    return NewsIntelligenceRun(run_id="fixture",target_date=DAY,stock_name="Fixture",stock_code=stock,aliases=(),source_mode="fixture",page_limit=1,full_day_complete=False,live_fetch=False,parsed_count=parsed,deduped_count=parsed,matched_count=matched,operator_summary_snapshot="",warnings=tuple(warnings),created_at=datetime(2026,12,24,10,0))
def receipt(tmp_path):
    lanes=("flashnews","mainnews","ranknews","section_market_outlook","section_company_analysis")
    sources=[];archive_rows={}
    for lane in lanes:
        body=("<html><section>fixture "+lane+" 2026-12-24 no match</section></html>").encode("utf8")
        archive_rows[lane]=body.decode("utf8")
        sources.append(NS(source=NS(value=lane),response_sha256=hashlib.sha256(body).hexdigest(),error_stage=None,parse_state="confirmed_empty",parsed_count=0,matched_count=0,fetched=True))
    raw=json.dumps(dict(date=DAY.isoformat(),stock_code="464500",bodies=archive_rows),sort_keys=True,separators=(",",":")).encode("utf8")
    archive_file=tmp_path/"raw-archive.json";archive_file.write_bytes(raw)
    archive=NS(status="stored",archived_lanes=lanes,sha256=hashlib.sha256(raw).hexdigest(),relative_file=archive_file.name)
    warning=cli._news_source_receipt_warning(NS(sources=sources),DAY,archive=archive)
    doc=json.loads(warning.removeprefix("source_receipt_v1:"))
    assert doc["raw_archive_sha256"]==hashlib.sha256(archive_file.read_bytes()).hexdigest()
    return doc
def warn(d):return "source_receipt_v1:"+json.dumps(d)
def state(r,prior=True):return cli._web_view_news_collection_state([r],[object()] if prior else [])
def test_no_receipt_zero_is_unverified_and_prior_not_erased():
    got=state(run())
    assert got["latest_collection_status"]=="unverified" and got["daily_evidence_retained"] is False
def test_exact_date_complete_five_lane_raw_archive_zero_is_no_match(tmp_path):
    d=receipt(tmp_path);r=run([warn(d)])
    assert state(r)["latest_collection_status"]=="no_match"
    assert state(r)["daily_evidence_retained"] is True
    assert state(r,prior=False)["daily_evidence_retained"] is False
def test_partial_failed_and_legacy_lane_failure(tmp_path):
    d=receipt(tmp_path);d["sources"][0].update(fetched=False,body_archived=False,response_sha256=None,error_stage="transport",parse_state="not_attempted")
    d.update(fetched_source_count=4,archived_source_count=4,status="partial")
    assert state(run([warn(d)]))["latest_collection_status"]=="partial"
    for s in d["sources"]:s.update(fetched=False,body_archived=False,response_sha256=None,error_stage="transport",parse_state="not_attempted")
    d.update(fetched_source_count=0,archived_source_count=0,status="failed",raw_archive_status="missing")
    assert state(run([warn(d)]))["latest_collection_status"]=="failed"
    assert state(run(["mainnews:timeout"],parsed=1))["latest_collection_status"]=="partial"
    assert state(run(["mainnews:timeout"]))["latest_collection_status"]=="failed"
    assert state(run(matched=1))["latest_collection_status"]=="matched"
@pytest.mark.parametrize("mutate",[lambda d:d.update(target_date="2026-12-23"),lambda d:d.update(raw_archive_file="../escape.json"),lambda d:d.update(raw_archive_sha256="not-a-digest"),lambda d:d.update(archived_source_count=99),lambda d:d["sources"][1].update(lane=d["sources"][0]["lane"]),lambda d:d["sources"][0].update(response_sha256=None),lambda d:d["sources"][0].update(parse_state="unverified_empty"),lambda d:d.update(status="partial")])
def test_malformed_or_unverified_receipt_never_no_match(tmp_path,mutate):
    d=receipt(tmp_path);mutate(d)
    assert state(run([warn(d)]))["latest_collection_status"]=="unverified"
def test_duplicate_receipts_and_wrong_day(tmp_path):
    d=receipt(tmp_path);w=warn(d)
    assert state(run([w,w]))["latest_collection_status"]=="unverified"
    assert state(replace(run([w]),target_date=date(2026,12,25)))["latest_collection_status"]=="unverified"

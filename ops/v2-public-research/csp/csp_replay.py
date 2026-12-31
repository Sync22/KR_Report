"""Real Point72 CSP C++ simulation graph over availability time; shadow/read-only only."""
import collections
import dataclasses
import datetime as dt
import hashlib
import importlib.metadata
import json
import pathlib
import random
import statistics
import sys
import time
import csp
from csp import ts

KST=dt.timezone(dt.timedelta(hours=9))
UTC=dt.timezone.utc
LANES=("reports","summaries","news_runs","news_evidence")
METRICS=(*LANES,"report_codes","summary_codes","report_codes_without_summary",
         "report_codes_summary_older","news_unique_stock_url","late_recorded")

@dataclasses.dataclass(frozen=True)
class Event:
    target:str
    lane:str
    key:str
    code:str
    available:dt.datetime
    distinct_item:str=""

def utc_naive(value):
    if not isinstance(value,dt.datetime) or value.utcoffset() is None:
        raise ValueError("naive availability or checkpoint")
    return value.astimezone(UTC).replace(tzinfo=None)

def canonical_event(e):
    if e.lane not in LANES or not e.key or not e.code:
        raise ValueError("invalid event identity")
    at=e.available
    utc_naive(at)
    return {"kind":"event","target":e.target,"lane":e.lane,"key":e.key,
            "code":e.code,"available":at.astimezone(KST).isoformat(),
            "distinct_item":str(e.distinct_item or "")}

class Ledger:
    def __init__(self):
        self.rows={}
    def ingest(self,event):
        k=(event["target"],event["lane"],event["key"])
        existing=self.rows.get(k)
        if existing is not None and existing!=event:
            raise ValueError("conflicting event identity")
        self.rows[k]=event
    def metrics(self,target):
        rows=[e for (d,_,_),e in self.rows.items() if d==target]
        per={lane:[e for e in rows if e["lane"]==lane] for lane in LANES}
        reports={}
        summaries={}
        for lane,result in (("reports",reports),("summaries",summaries)):
            for e in per[lane]:
                instant=dt.datetime.fromisoformat(e["available"])
                code=e["code"]
                result[code]=max(result.get(code,instant),instant)
        return {**{lane:len(per[lane]) for lane in LANES},
                "report_codes":len(reports),"summary_codes":len(summaries),
                "report_codes_without_summary":len(reports.keys()-summaries.keys()),
                "report_codes_summary_older":sum(reports[k]>summaries[k] for k in reports.keys()&summaries.keys()),
                "news_unique_stock_url":len({(e["code"],e["distinct_item"]) for e in per["news_evidence"] if e["distinct_item"]}),
                "late_recorded":sum(e["available"][:10]>target for e in rows)}

def checkpoint_rows(ledger, checkpoint, targets):
    return [{"as_of":checkpoint,"target":target,**ledger.metrics(target)}
            for target in targets if target<=checkpoint[:10]]

def verify_tick_time(message,engine_now):
    instant=dt.datetime.fromisoformat(message["available"])
    expected=utc_naive(instant)
    actual=engine_now if engine_now.tzinfo is None else utc_naive(engine_now)
    if actual!=expected:
        raise ValueError("availability tick mismatch: input clock differs from CSP simulation clock")

@csp.node
def snapshot_node(tick:ts[str],targets:tuple)->ts[str]:
    with csp.state():
        s_ledger=Ledger()
    if csp.ticked(tick):
        message=json.loads(tick)
        verify_tick_time(message,csp.now())
        if message["kind"]=="event":
            s_ledger.ingest(message)
        elif message["kind"]=="checkpoint":
            return json.dumps(checkpoint_rows(s_ledger,message["available"],targets),sort_keys=True,separators=(",",":"))
        else:
            raise ValueError("invalid envelope kind")

@csp.node
def lane_node(tick:ts[str],lane:str,targets:tuple)->ts[str]:
    with csp.state():
        s_seen={}
    if csp.ticked(tick):
        message=json.loads(tick)
        verify_tick_time(message,csp.now())
        if message["kind"]=="event" and message["lane"]==lane:
            key=(message["target"],message["key"])
            previous=s_seen.get(key)
            if previous is not None and previous!=message:
                raise ValueError("conflicting event identity")
            s_seen[key]=message
        elif message["kind"]=="checkpoint":
            counts={target:sum(k[0]==target for k in s_seen) for target in targets if target<=message["available"][:10]}
            return json.dumps({"as_of":message["available"],"counts":counts},sort_keys=True,separators=(",",":"))

def evidence_graph(points,targets):
    # NON_COLLAPSING preserves every equal-time row. At a shared clock,
    # events are sorted before the checkpoint, so <= as-of is inclusive.
    tick=csp.curve(str,points,push_mode=csp.PushMode.NON_COLLAPSING)
    csp.add_graph_output("snapshots",snapshot_node(tick,targets))
    for lane in LANES:
        csp.add_graph_output(lane,lane_node(tick,lane,targets))

def timeline(records,checkpoints):
    rows=[]
    for event in records:
        value=canonical_event(event)
        rows.append((utc_naive(event.available),0,event.target,event.lane,event.key,json.dumps(value,sort_keys=True,separators=(",",":"))))
    for cp in checkpoints:
        iso=cp.astimezone(KST).isoformat()
        rows.append((utc_naive(cp),1,"","","",json.dumps({"kind":"checkpoint","available":iso},sort_keys=True,separators=(",",":"))))
    rows.sort()
    return [(r[0],r[-1]) for r in rows]

def run_graph(records,checkpoints,targets):
    targets=tuple(sorted(set(targets)))
    checkpoints=sorted(set(checkpoints))
    if not checkpoints:
        return []
    for cp in checkpoints:
        utc_naive(cp)
    points=timeline(records,checkpoints)
    end=utc_naive(checkpoints[-1])
    # Endtime is made exclusive by one microsecond after clipping the ordered adapter
    # at the final requested checkpoint. There are no events after that checkpoint in
    # this replay session; earlier checkpoints still cannot see later input.
    points=[p for p in points if p[0]<=end]
    output=csp.run(evidence_graph,points,targets,starttime=points[0][0],
                   endtime=end+dt.timedelta(microseconds=1),realtime=False)
    emitted=output["snapshots"]
    if len(emitted)!=len(checkpoints):
        raise AssertionError(("checkpoint loss",len(emitted),len(checkpoints)))
    result=[]
    for _,tick in emitted:
        result.extend(json.loads(tick))
    for lane in LANES:
        observed={(v["as_of"],d):n for _,tick in output[lane] for v in [json.loads(tick)] for d,n in v["counts"].items()}
        expected={(r["as_of"],r["target"]):r[lane] for r in result}
        if observed!=expected: raise AssertionError(("independent CSP lane mismatch",lane))
    return result

def sql_all(conn,target,cp):
    # Independent SQL based on raw tables, no existing reference replay state.
    # Age comparisons and late date use the DB timestamps with explicit UTC+9.
    query="""WITH
      rr AS (select stock_code code,julianday(collected_at) at from reports
             where business_date=:target and julianday(collected_at)<=julianday(:cutoff)),
      ss AS (select stock_code code,julianday(generated_at) at from daily_stock_summaries
             where business_date=:target and julianday(generated_at)<=julianday(:cutoff)),
      nr AS (select stock_code code,julianday(created_at) at from news_intelligence_runs
             where target_date=:target and julianday(created_at)<=julianday(:cutoff)),
      ne AS (select e.stock_code code,max(julianday(e.created_at),julianday(r.created_at)) at,
                    coalesce(nullif(e.canonical_url,''),e.url,'') url
             from report_linked_news_evidence e join news_intelligence_runs r
               on r.run_id=e.run_id and r.target_date=e.target_date
             where e.target_date=:target and julianday(e.created_at)<=julianday(:cutoff)
               and julianday(r.created_at)<=julianday(:cutoff)),
      rcode AS (select code,max(at) at from rr group by code),
      scode AS (select code,max(at) at from ss group by code),
      ct AS (select at from rr union all select at from ss union all select at from nr union all select at from ne)
      select (select count(*) from rr),(select count(*) from ss),(select count(*) from nr),
             (select count(*) from ne),(select count(*) from rcode),(select count(*) from scode),
             (select count(*) from rcode left join scode using(code) where scode.code is null),
             (select count(*) from rcode join scode using(code) where rcode.at>scode.at),
             (select count(*) from (select distinct code,url from ne where url<>'')),
             (select count(*) from ct where date(at,'+9 hours')>:target)"""
    vals=conn.execute(query,{"target":target,"cutoff":cp}).fetchone()
    return dict(zip(METRICS,vals,strict=True))

def verify_snapshot(reference_path, output_path):
    reference_path=pathlib.Path(reference_path)
    baseline=json.loads(reference_path.read_text(encoding="utf-8-sig"))
    source=pathlib.Path(baseline["source"])
    # Reuse the audited extraction/connection contract only, not the reference replay state.
    sys.path.insert(0,str(reference_path.parent))
    import evidence_replay as prior
    expected=baseline["checkpoints"]
    st=source.stat()
    assert (st.st_size,st.st_mtime_ns)==(baseline["source_bytes"],baseline["source_mtime_ns"]),"snapshot differs"
    started=time.perf_counter()
    conn=prior.connect(source)
    try:
        input_events,errors=prior.events(conn)
        if errors: raise ValueError(errors)
        rows=[Event(e.target,e.lane,e.key,e.code,e.available,e.distinct_item) for e in input_events]
        assert len(rows)==baseline["event_count"]
        assert dict(collections.Counter(e.lane for e in rows))==baseline["lane_counts"]
        checkpoints=sorted({dt.datetime.fromisoformat(r["as_of"]) for r in expected})
        targets=baseline["dates"]
        load_ms=(time.perf_counter()-started)*1000
        elapsed=[]
        hashes=[]
        repetitions=3
        for idx in range(repetitions):
            copy=list(rows)
            random.Random(idx+101).shuffle(copy)
            t=time.perf_counter()
            result=run_graph(copy,checkpoints,targets)
            elapsed.append((time.perf_counter()-t)*1000)
            assert result==expected,("reference mismatch",idx)
            packed=json.dumps(result,sort_keys=True,ensure_ascii=False,separators=(",",":")).encode()
            hashes.append(hashlib.sha256(packed).hexdigest())
        # Real prior SQL oracle, plus independently formulated full metric SQL.
        lanes_checked=0
        full_checked=0
        sql_started=time.perf_counter()
        for row in result:
            cp=dt.datetime.fromisoformat(row["as_of"])
            target=row["target"]
            old_oracle=prior.sql_oracle(conn,target,cp)
            assert all(row[k]==old_oracle[k] for k in LANES),("prior SQL mismatch",row,old_oracle)
            lanes_checked+=len(LANES)
            oracle=sql_all(conn,target,row["as_of"])
            assert all(row[k]==oracle[k] for k in METRICS),("independent SQL mismatch",row,oracle)
            full_checked+=len(METRICS)
        sql_ms=(time.perf_counter()-sql_started)*1000
    finally:
        conn.close()
    st2=source.stat()
    assert (st2.st_size,st2.st_mtime_ns)==(st.st_size,st.st_mtime_ns)
    assert not any(pathlib.Path(str(source)+s).exists() for s in ("-wal","-shm"))
    out={"engine":"Point72 CSP actual native simulation","version":importlib.metadata.version("csp"),
         "module":csp.__file__,"source":str(source),"source_bytes":st.st_size,"source_mtime_ns":st.st_mtime_ns,
         "mode":"immutable read-only SQLite; CSP offline simulation; non-collapsing timestamp ordering",
         "events":len(rows),"lanes":baseline["lane_counts"],"distinct_checkpoints":len(checkpoints),
         "target_checkpoint_rows":len(result),"graph_repetitions":repetitions,
         "graph_lane_counter_checks_per_run":len(result)*len(LANES),
         "reference_metric_checks_per_run":len(result)*len(METRICS),
         "prior_sql_oracle_checks":lanes_checked,"independent_sql_full_metric_checks":full_checked,
         "result_hashes":hashes,"graph_elapsed_ms":[round(x,3) for x in elapsed],
         "graph_median_ms":round(statistics.median(elapsed),3),"load_ms":round(load_ms,3),"sql_ms":round(sql_ms,3),
         "source_unchanged":True,"formal":False,"fill_eligible":False,"provider_calls":0,"db_writes":0,
         "checkpoints":result}
    pathlib.Path(output_path).write_text(json.dumps(out,indent=2,ensure_ascii=False),encoding="utf-8")
    print(json.dumps({k:v for k,v in out.items() if k!="checkpoints"},ensure_ascii=False))

if __name__=="__main__":
    verify_snapshot(sys.argv[1],sys.argv[2])

"""CSP-inspired deterministic replay of already-stored evidence; not Point72 CSP.
Read-only SQLite snapshot; no provider, order, score, canonical mutation, or inference.
"""
from __future__ import annotations
import collections, dataclasses, datetime as dt, hashlib, html, json, pathlib, sqlite3, statistics, sys, time
KST=dt.timezone(dt.timedelta(hours=9))
DAYS=()
CLOCKS=("08:30","08:45","09:15","12:00","15:30","16:32","17:30","23:15")
LANES=("reports","summaries","news_runs","news_evidence")
def clock(value):
    if not isinstance(value,str): raise ValueError("missing availability timestamp")
    ts=dt.datetime.fromisoformat(value.replace("Z","+00:00"))
    if ts.tzinfo is None: raise ValueError("naive availability timestamp")
    return ts.astimezone(KST)
@dataclasses.dataclass(frozen=True)
class Event:
    target:str
    lane:str
    key:str
    code:str
    available:dt.datetime
    distinct_item:str=""
def connect(path):
    path=pathlib.Path(path).resolve(strict=True)
    if any(pathlib.Path(str(path)+x).exists() for x in ("-wal","-shm")):
        raise ValueError("snapshot has WAL/SHM: require separately verified consistent copy")
    c=sqlite3.connect(path.as_uri()+"?mode=ro&immutable=1",uri=True)
    c.execute("pragma query_only=ON")
    return c
def events(c):
    bound=(DAYS[0],DAYS[-1])
    queries=[
      ("reports","select business_date,identity_key,stock_code,collected_at,'' from reports where business_date between ? and ?"),
      ("summaries","select business_date,cast(id as text),stock_code,generated_at,'' from daily_stock_summaries where business_date between ? and ?"),
      ("news_runs","select target_date,run_id,stock_code,created_at,'' from news_intelligence_runs where target_date between ? and ?"),
      ("news_evidence","select e.target_date,e.run_id||':'||e.evidence_key,e.stock_code,e.created_at,coalesce(nullif(e.canonical_url,''),e.url,''),r.created_at,r.target_date from report_linked_news_evidence e left join news_intelligence_runs r on r.run_id=e.run_id where e.target_date between ? and ?"),
    ]
    out=[];errors=[]
    for lane,sql in queries:
        for target,key,code,ts,item,*rest in c.execute(sql,bound):
            if target not in DAYS: continue
            try:
                at=clock(ts)
                if rest:
                    if rest[1]!=target: raise ValueError("missing or cross-day parent run")
                    at=max(at,clock(rest[0]))
                if not key or not code: raise ValueError("missing identity")
                # A target-date event cannot be seen before actually recorded; no source-published clock substitution.
                out.append(Event(target,lane,str(key),str(code),at,str(item or "")))
            except (ValueError,TypeError) as exc:
                errors.append((lane,target,str(exc)))
    return sorted(out,key=lambda z:(z.available,z.lane,z.key)),errors
class Replay:
    def __init__(self,events):
        self.events=sorted(events,key=lambda z:(z.available,z.lane,z.key))
        self.index=0;self.previous=None
        self.state=collections.defaultdict(dict)
    def advance(self,asof):
        if self.previous is not None and asof<self.previous: raise ValueError("cannot move replay backwards")
        self.previous=asof
        while self.index<len(self.events) and self.events[self.index].available<=asof:
            e=self.events[self.index]; self.index+=1
            k=(e.lane,e.key)
            prior=self.state[e.target].get(k)
            if prior is not None:
                if prior!=e: raise ValueError("conflicting event identity")
                continue
            self.state[e.target][k]=e
    def metrics(self,target):
        rows=list(self.state[target].values())
        by={lane:[e for e in rows if e.lane==lane] for lane in LANES}
        reports={e.code:max(z.available for z in by["reports"] if z.code==e.code) for e in by["reports"]}
        sums={e.code:max(z.available for z in by["summaries"] if z.code==e.code) for e in by["summaries"]}
        return dict(**{lane:len(by[lane]) for lane in LANES},
                    report_codes=len(reports),summary_codes=len(sums),
                    report_codes_without_summary=len(reports.keys()-sums.keys()),
                    report_codes_summary_older=sum(reports[k]>sums[k] for k in reports.keys()&sums.keys()),
                    news_unique_stock_url=len({(e.code,e.distinct_item) for e in by["news_evidence"] if e.distinct_item}),
                    late_recorded=sum(e.available.date().isoformat()>target for e in rows))
def sql_oracle(c,target,asof):
    ts=asof.isoformat()
    result={}
    for lane,table,day,at in (("reports","reports","business_date","collected_at"),("summaries","daily_stock_summaries","business_date","generated_at"),("news_runs","news_intelligence_runs","target_date","created_at")):
        result[lane]=c.execute(f"select count(*) from {table} where {day}=? and julianday({at})<=julianday(?)",(target,ts)).fetchone()[0]
    result["news_evidence"]=c.execute("""select count(*) from report_linked_news_evidence e join news_intelligence_runs r on r.run_id=e.run_id and r.target_date=e.target_date
      where e.target_date=? and julianday(e.created_at)<=julianday(?) and julianday(r.created_at)<=julianday(?)""",(target,ts,ts)).fetchone()[0]
    return result
def run(path,outdir):
    path=pathlib.Path(path)
    size0=path.stat().st_size;mtime0=path.stat().st_mtime_ns
    c=connect(path);t=time.perf_counter()
    rows,errors=events(c);load_ms=(time.perf_counter()-t)*1000
    if errors: raise ValueError(errors)
    checkpoints=sorted({clock(day+"T"+t+":00+09:00") for day in DAYS for t in CLOCKS})
    # Stop at the last checkpoint before the known 23:15:22 snapshot copy timestamp.
    replay=Replay(rows);output=[];checks=0;dur=[]
    for cp in checkpoints:
        start=time.perf_counter()
        replay.advance(cp)
        # Compare each target up to as-of date; older dates may acquire later recovery rows.
        for target in DAYS:
            if target>cp.date().isoformat():continue
            metrics=replay.metrics(target); oracle=sql_oracle(c,target,cp)
            assert all(metrics[k]==oracle[k] for k in LANES),(target,cp,metrics,oracle)
            checks+=len(LANES)
            output.append(dict(as_of=cp.isoformat(),target=target,**metrics))
        dur.append((time.perf_counter()-start)*1000)
    missing={t:c.execute(f"select count(*) from {t} where business_date between ? and ?",(DAYS[0],DAYS[-1])).fetchone()[0] for t in ("stock_market_daily","market_index_daily","market_investor_flow_daily","toss_market_context_snapshots")}
    c.close()
    assert path.stat().st_size==size0 and path.stat().st_mtime_ns==mtime0
    assert not any(pathlib.Path(str(path)+x).exists() for x in ("-wal","-shm"))
    final=[x for x in output if x["as_of"]==checkpoints[-1].isoformat()]
    proof=dict(source=str(path.resolve()),source_bytes=size0,source_mtime_ns=mtime0,mode="sqlite mode=ro&immutable=1; query_only",
      dates=DAYS,event_count=len(rows),lane_counts=dict(collections.Counter(e.lane for e in rows)),checkpoint_count=len(checkpoints),oracle_checks=checks,load_ms=round(load_ms,3),
      checkpoint_median_ms=round(statistics.median(dur),3),checkpoint_max_ms=round(max(dur),3),final=final,market_rows=missing,
      engine="python stdlib CSP-inspired simulation; not Point72 CSP installation",formal=False,fill_eligible=False,provider_calls=0,db_writes=0,checkpoints=output)
    dest=pathlib.Path(outdir);dest.mkdir(exist_ok=True)
    (dest/"replay-proof.json").write_text(json.dumps(proof,indent=2,ensure_ascii=False),encoding="utf-8")
    cols=["as_of","target",*LANES,"report_codes","summary_codes","report_codes_without_summary","report_codes_summary_older","news_unique_stock_url","late_recorded"]
    def esc(v):return html.escape(str(v))
    data="".join("<tr>"+"".join("<td>"+esc(x[k])+"</td>" for k in cols)+"</tr>" for x in output)
    header="".join("<th>"+esc(k)+"</th>" for k in cols)
    page=f"""<!doctype html><html lang="ko"><meta charset="utf-8"><title>KR Evidence Replay</title><style>body{{font:14px system-ui;margin:24px;background:#111827;color:#e5e7eb}}table{{border-collapse:collapse;width:100%}}th,td{{padding:7px;border:1px solid #374151;text-align:right}}th{{position:sticky;top:0;background:#1f2937}}td:first-child,td:nth-child(2){{text-align:left}}p{{max-width:90ch}}</style><h1>KR Evidence Replay — actual stored observation only</h1><p>{len(rows)} events, {checks} SQL oracle checks. No live requests, fills or status promotion. Last four trading dates; prior target may arrive later. No canonical market data in this selected date range.</p><table><thead><tr>{header}</tr></thead><tbody>{data}</tbody></table></html>"""
    (dest/"replay.html").write_text(page,encoding="utf-8")
    print(json.dumps({k:v for k,v in proof.items() if k!="checkpoints"},ensure_ascii=False))
if __name__=="__main__":
    run(sys.argv[1],sys.argv[2])

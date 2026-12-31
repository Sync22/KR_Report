"""Verified local immutable SQLite backup -> real Point72 CSP daily aggregate.
No live connection, no DB writer, no provider calls. Explicit operator only."""
import argparse,datetime as dt,hashlib,importlib.metadata,json,os,pathlib,random,statistics,sys,time
from authority import runtime_root,HERE
from public_collect_sidecar import atomic_idempotent
from calendar_guard import date_exact,safe_path,KST,Calendar
def sha_bytes(b):return hashlib.sha256(b).hexdigest()
def digest(p):
    with p.open("rb") as f:return hashlib.file_digest(f,"sha256").hexdigest()
def canon(x):return json.dumps(x,sort_keys=True,separators=(",",":"),ensure_ascii=False,allow_nan=False).encode()
def write_new(p,b):
    with p.open("xb") as f:f.write(b);f.flush();os.fsync(f.fileno())
def main():
    p=argparse.ArgumentParser();p.add_argument("--date",required=True);p.add_argument("--snapshot",type=pathlib.Path,required=True);p.add_argument("--snapshot-sha256",required=True);p.add_argument("--calendar",type=pathlib.Path,default=HERE/"rolling-calendar-seed.json");p.add_argument("--calendar-sha256",required=True);a=p.parse_args()
    root,m=runtime_root();date=date_exact(a.date);now=dt.datetime.now(KST)
    opens,closed=Calendar(a.calendar,a.calendar_sha256).load()
    if date not in opens or now<dt.datetime.combine(date,dt.time(23,15),KST):raise ValueError("date is unverified or final retrospective checkpoint pending")
    snapshots=safe_path(root/"data"/"v2-research-snapshots")
    db=safe_path(a.snapshot)
    if not db.is_relative_to(snapshots) or db.suffix!=".db" or any(pathlib.Path(str(db)+x).exists() for x in ("-wal","-shm")):raise ValueError("requires verified immutable backup, no live DB")
    st=db.stat()
    if digest(db)!=a.snapshot_sha256:raise ValueError("snapshot SHA mismatch")
    path=safe_path(root/"data"/"v2-evidence"/"daily"/a.date)
    if (path/"manifest.json").exists():
        m=json.loads(safe_path(path/"manifest.json").read_bytes())
        name=m.get("summary_file");pin=m.get("summary_sha256")
        if m.get("source_sha256")!=a.snapshot_sha256 or not isinstance(pin,str) or len(pin)!=64 or any(x not in "0123456789abcdef" for x in pin) or name!="summary."+pin+".json":raise ValueError("existing date publication differs")
        raw=safe_path(path/name).read_bytes();v=json.loads(raw)
        if sha_bytes(raw)!=pin or v.get("source_sha256")!=a.snapshot_sha256 or v.get("formal") is not False or v.get("fill_eligible") is not False or v.get("provider_calls")!=0 or v.get("db_writes")!=0:raise ValueError("existing publication invalid")
        print(json.dumps({"state":"REUSED_VERIFIED_CSP_AGGREGATE","date":a.date,"events":v["events"],"checkpoints":v["distinct_checkpoints"],"runs":v["graph_repetitions"],"provider_calls":0,"db_writes":0}));return
    sys.path.insert(0,str(HERE/"csp"))
    # Native CSP is strictly offline; record and reject any actual network attempt.
    blocked=[]
    deny={"socket.connect","socket.sendto","socket.sendmsg","socket.getaddrinfo","socket.gethostbyname","socket.gethostbyname_ex","socket.gethostbyaddr","http.client.connect","urllib.Request","subprocess.Popen","os.system"}
    def guard(event,args):
        if event in deny:
            blocked.append(event);raise RuntimeError("offline CSP blocked "+event)
    sys.addaudithook(guard)
    import csp_replay as native,evidence_replay as prior
    if importlib.metadata.version("csp")!="0.19.1":raise ValueError("unexpected CSP engine")
    prior.DAYS=(a.date,)
    with prior.connect(db) as conn:
        events,errs=prior.events(conn)
        if errs or len(events)>10000:raise ValueError("event scope invalid/too large")
        es=[native.Event(e.target,e.lane,e.key,e.code,e.available,e.distinct_item) for e in events]
        cps=[dt.datetime.combine(date,dt.time.fromisoformat(x),KST) for x in prior.CLOCKS]
        cps=[x for x in cps if x<=now]
        if not cps:raise ValueError("no elapsed checkpoint")
        hashes=[];timings=[]
        for i in range(3):
            shuffled=list(es);random.Random(i+101).shuffle(shuffled);t=time.perf_counter()
            rows=native.run_graph(shuffled,cps,(a.date,));timings.append((time.perf_counter()-t)*1000);hashes.append(sha_bytes(canon(rows)))
            for row in rows:
                oracle=native.sql_all(conn,a.date,row["as_of"])
                if any(row[k]!=oracle[k] for k in native.METRICS):raise ValueError("independent SQL mismatch")
    conn.close()
    st2=db.stat()
    if (st2.st_size,st2.st_mtime_ns)!=(st.st_size,st.st_mtime_ns) or digest(db)!=a.snapshot_sha256 or len(set(hashes))!=1 or blocked:raise ValueError("changed snapshot/different native result")
    # Aggregate only; no stock codes, report titles, URLs, path, or DB bytes in publication.
    out={"schema":1,"engine":"Point72 CSP native offline simulation","version":"0.19.1","source_sha256":a.snapshot_sha256,"events":len(events),"distinct_checkpoints":len(cps),"target_checkpoint_rows":len(rows),"graph_repetitions":3,"result_hashes":hashes,"rows":rows,"median_ms":round(statistics.median(timings),3),"formal":False,"fill_eligible":False,"provider_calls":0,"db_writes":0}
    path.mkdir(parents=True,exist_ok=True)
    body=canon(out);summary="summary."+sha_bytes(body)+".json";m=canon({"schema":1,"summary_file":summary,"summary_sha256":sha_bytes(body),"source_sha256":a.snapshot_sha256})
    if (path/"manifest.json").exists():
        if (path/"manifest.json").read_bytes()!=m:raise ValueError("publication differs; existing remains")
    else:
        if (path/summary).exists():
            if (path/summary).read_bytes()!=body:raise ValueError("payload differs")
        else:atomic_idempotent(path/summary,body)
        # Manifest last: only complete publication visible. No replacement of existing data.
        atomic_idempotent(path/"manifest.json",m)
    print(json.dumps({"state":"VERIFIED_CSP_AGGREGATE","date":a.date,"events":len(events),"checkpoints":len(cps),"runs":3,"provider_calls":0,"db_writes":0}))
if __name__=="__main__":main()
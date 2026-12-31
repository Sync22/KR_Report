"""Bounded public daily observation collector library. No automatic call or server on import."""
from __future__ import annotations
import argparse,datetime as dt,hashlib,http.server,json,os,pathlib,re,threading,urllib.error,urllib.request,uuid,xml.etree.ElementTree as ET
from calendar_guard import Calendar,KST,sha,safe_path,read_limited,unique_json,date_exact
HOST="127.0.0.1";PORT=18763;ORIGIN="http://127.0.0.1:8878"
MAX_CALLS=8;MAX_BODY=512;MAX_BYTES=1_048_576;COUNT=300
BASE=pathlib.Path(__file__).resolve().parent
SOURCE="NAVER_FCHART_PUBLIC_DAILY"
ADJUSTMENT="PROVIDER_UNDISCLOSED_UNTRANSFORMED_OHLC"
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):return None
def code_ok(symbol):
    return isinstance(symbol,str) and re.fullmatch(r"[0-9]{6}",symbol) is not None
def url_for(symbol):
    if not code_ok(symbol):raise ValueError("symbol")
    return f"https://fchart.stock.naver.com/sise.nhn?symbol={symbol}&timeframe=day&count=300&requestType=0"
def canon(obj):return json.dumps(obj,ensure_ascii=False,sort_keys=True,separators=(",",":"),allow_nan=False).encode("utf8")
def immutable_new(path,raw):
    path=safe_path(path)
    with path.open("xb") as fp:fp.write(raw);fp.flush();os.fsync(fp.fileno())
def atomic_idempotent(path,raw):
    path=safe_path(path)
    if path.exists():
        if read_limited(path,MAX_BYTES)!=raw:raise ValueError("existing publication differs")
        return
    tmp=safe_path(path.parent/("."+path.name+"."+uuid.uuid4().hex+".tmp"))
    owned=False
    try:
        immutable_new(tmp,raw);owned=True
        try:os.link(tmp,path)
        except FileExistsError:
            if read_limited(path,MAX_BYTES)!=raw:raise
    finally:
        if owned and tmp.exists() and read_limited(tmp,MAX_BYTES)==raw:tmp.unlink()
    if read_limited(path,MAX_BYTES)!=raw:raise ValueError("readback")
def parse_bars(raw,symbol,date,basis):
    if len(raw)>MAX_BYTES or b"<!DOCTYPE" in raw.upper() or b"<!ENTITY" in raw.upper():raise ValueError("unsafe XML")
    chart=ET.fromstring(raw.decode("euc-kr",errors="strict")).find(".//chartdata")
    if chart is None or chart.get("symbol")!=symbol or chart.get("timeframe")!="day":raise ValueError("source identity")
    items=chart.findall("item")
    if len(items)!=COUNT or chart.get("count")!=str(COUNT):raise ValueError("partial source, expected exactly 300 rows")
    rows=[];prev=None
    for it in items:
        x=it.get("data","").split("|")
        if len(x)!=6 or not re.fullmatch(r"\d{8}",x[0]) or any(not re.fullmatch(r"\d+",v) for v in x[1:]):raise ValueError("row shape")
        d=dt.datetime.strptime(x[0],"%Y%m%d").date();day=d.isoformat()
        o,h,l,c,v=map(int,x[1:])
        if d.weekday()>=5 or day>date or (prev is not None and day<=prev):raise ValueError("date sequence")
        if not 0<l<=min(o,c)<=max(o,c)<=h or v<0 or max(o,h,l,c,v)>2**53-1:raise ValueError("OHLCV")
        rows.append(dict(time=day,open=o,high=h,low=l,close=c,volume=v));prev=day
    if rows[-1]["time"]!=date:raise ValueError("source latest date mismatch")
    # The bounded approved calendar cannot verify earlier dates. It can reject a
    # missing or extra date anywhere in the overlapping verified span.
    first=max(rows[0]["time"],basis["calendar_first"]);last=min(date,basis["calendar_last"])
    known={x for x in basis["verified_dates"] if first<=x<=last}
    actual={x["time"] for x in rows if first<=x["time"]<=last}
    if actual!=known:raise ValueError("source conflicts with verified calendar span")
    name=chart.get("name")
    if not isinstance(name,str) or not name or len(name)>200:raise ValueError("name")
    return name,rows
def plan(symbol,date):
    return dict(symbol=symbol,expected_date=date,count=COUNT,url=url_for(symbol),scope="one public daily chart GET",formal=False,fill_eligible=False)
def sample_doc(symbol,date,name,rows,raw,at):
    return dict(schema=1,symbol=symbol,display_name=name,source=SOURCE,source_url=url_for(symbol),source_raw_sha256=sha(raw),fetched_at=at,data_date=date,first_date=rows[0]["time"],row_count=COUNT,market=None,currency="KRW",timezone="Asia/Seoul",timestamp_semantics="KST_TRADING_DATE_ONLY",adjustment=ADJUSTMENT,formal=False,fill_eligible=False,bars=rows)
def checked_doc(path):return unique_json(read_limited(path,MAX_BYTES))
def verify_claim(claim,symbol,date):
    expected=plan(symbol,date)
    for k in ("symbol","expected_date","count","url","formal","fill_eligible"):
        if claim.get(k)!=expected[k]:raise ValueError("claim scope")
    if type(claim.get("attempt")) is not int or claim["attempt"]!=1 or type(claim.get("count")) is not int or claim.get("formal") is not False or claim.get("fill_eligible") is not False or claim.get("state")!="CLAIMED":raise ValueError("claim")
def verify_payload(symbol,date,basis,raw,cache,rec,claim,cache_sha):
    verify_claim(claim,symbol,date)
    expected=plan(symbol,date)
    for k in ("symbol","expected_date","count","url","formal","fill_eligible"):
        if rec.get(k)!=expected[k]:raise ValueError("receipt scope")
    if rec.get("formal") is not False or rec.get("fill_eligible") is not False or any(type(rec.get(k)) is not int for k in ("count","status","provider_calls","rows","bytes")) or rec.get("state")!="VERIFIED_OBSERVATION" or rec.get("status")!=200 or rec.get("provider_calls")!=1 or rec.get("raw_sha256")!=sha(raw) or rec.get("rows")!=COUNT or rec.get("bytes")!=len(raw) or rec.get("cache_sha256")!=cache_sha:raise ValueError("receipt evidence")
    if not re.fullmatch(r"[0-9a-f]{64}",str(cache_sha)):raise ValueError("cache pin")
    at=rec.get("fetched_at")
    if not isinstance(at,str):raise ValueError("fetch timestamp")
    t=dt.datetime.fromisoformat(at)
    if t.utcoffset()!=dt.timedelta(hours=9) or not dt.datetime.fromisoformat(basis["cutoff"])<=t<=dt.datetime.fromisoformat(basis["now"]):raise ValueError("fetch time outside approved basis cutoff")
    name,rows=parse_bars(raw,symbol,date,basis)
    if type(cache.get("schema")) is not int or cache.get("formal") is not False or cache.get("fill_eligible") is not False or type(cache.get("row_count")) is not int or cache!=sample_doc(symbol,date,name,rows,raw,at):raise ValueError("normalized sample mismatch")
    return rows
class App:
    def __init__(self,source,target,calendar,*,seed=None,seed_pin=None,op=None,enable_public_fetch=False,clock=None):
        self.source=safe_path(source);self.target=safe_path(target)
        if self.source==self.target or self.source.is_relative_to(self.target) or self.target.is_relative_to(self.source):raise ValueError("source/target overlap")
        self.calendar=calendar;self.seed=safe_path(seed) if seed else None
        if self.seed and (not isinstance(seed_pin,str) or not re.fullmatch(r"[0-9a-f]{64}",seed_pin)):raise ValueError("seed hash required")
        self.seed_pin=seed_pin;self.op=op;self.enable_public_fetch=enable_public_fetch is True;self.clock=clock or (lambda:dt.datetime.now(KST))
        self.lock=threading.Lock()
    def health(self):
        try:
            b=self.calendar.basis(self.clock())
            return 200,dict(state="READY_LOCAL_ONLY",data_date=b["date"],today_state=b["today_state"],cutoff=b["cutoff"],calendar_sha256=b["calendar_sha256"],max_public_calls=MAX_CALLS,public_fetch_enabled=self.enable_public_fetch and b["new_fetch_allowed"])
        except Exception:
            return 503,dict(state="CALENDAR_UNVERIFIED",provider_calls=0)
    def claims(self,date):
        day=safe_path(self.source/date)
        if not day.exists():return 0
        n=0
        for p in day.iterdir():
            safe_path(p)
            if p.is_dir():
                if not code_ok(p.name):raise ValueError("unverified claim directory")
                c=safe_path(p/"claim.json")
                if c.exists():
                    verify_claim(checked_doc(c),p.name,date);n+=1
                elif any(p.iterdir()):raise ValueError("unclaimed evidence")
            elif p.name not in ("COLLECT.lock","PROVIDER_BLOCK.json"):raise ValueError("unexpected day file")
        return n
    def published(self,symbol,date,basis):
        d=safe_path(self.target/date/symbol);p=safe_path(d/"manifest.json")
        if not p.exists():return None
        m=checked_doc(p)
        if type(m.get("schema")) is not int or type(m.get("rows")) is not int or m.get("formal") is not False or m.get("fill_eligible") is not False or any(m.get(k)!=v for k,v in dict(schema=2,state="VERIFIED_PREVIEW_OBSERVATION",symbol=symbol,data_date=date,rows=COUNT,source_url=url_for(symbol),formal=False,fill_eligible=False).items()):raise ValueError("published scope")
        checked={}
        for fk,hk,prefix,ext in (("raw_file","raw_sha256","raw","xml"),("sample_file","sample_sha256","sample","json"),("receipt_file","source_receipt_sha256","receipt","json"),("claim_file","source_claim_sha256","claim","json")):
            digest=m.get(hk);name=m.get(fk)
            if not isinstance(digest,str) or not re.fullmatch(r"[a-f0-9]{64}",digest) or name!=f"{prefix}.{digest}.{ext}":raise ValueError("published filename")
            checked[prefix]=read_limited(d/name,MAX_BYTES)
            if sha(checked[prefix])!=digest:raise ValueError("published hash")
        verify_payload(symbol,date,basis,checked["raw"],unique_json(checked["sample"]),unique_json(checked["receipt"]),unique_json(checked["claim"]),m["source_cache_sha256"])
        return dict(state="REUSED_PUBLISHED_OBSERVATION",symbol=symbol,data_date=date,rows=COUNT,sample_path=f"incremental/{date}/{symbol}/{m['sample_file']}",provider_calls=0)
    def seeded(self,symbol,date,basis):
        if self.seed is None:return None
        raw=read_limited(self.seed,MAX_BYTES)
        if sha(raw)!=self.seed_pin:raise ValueError("seed hash")
        a=unique_json(raw);s=a.get("symbols",{}).get(symbol)
        if a.get("data_date")!=date or s is None:return None
        if a.get("formal") is not False or a.get("fill_eligible") is not False or s.get("formal") is not False or s.get("fill_eligible") is not False or s.get("symbol")!=symbol or s.get("data_date")!=date or s.get("row_count")!=COUNT or s.get("source")!=SOURCE or s.get("source_url")!=url_for(symbol) or s.get("raw_file")!="naver-fchart-"+symbol+".raw.xml":raise ValueError("seed scope")
        raw=read_limited(self.seed.parent/s["raw_file"],MAX_BYTES);_,rows=parse_bars(raw,symbol,date,basis)
        if sha(raw)!=s.get("source_raw_sha256") or rows!=s.get("bars"):raise ValueError("seed raw mismatch")
        return dict(state="REUSED_SEEDED_CACHE",symbol=symbol,data_date=date,rows=COUNT,provider_calls=0)
    def publish(self,symbol,date,basis,source):
        a={k:read_limited(source/k,MAX_BYTES) for k in ("claim.json","receipt.json","cache.json","raw.xml")}
        raw=a["raw.xml"];claim,rec,cache=(unique_json(a[k]) for k in ("claim.json","receipt.json","cache.json"))
        verify_payload(symbol,date,basis,raw,cache,rec,claim,sha(a["cache.json"]))
        sample=canon(cache)
        payload={f"raw.{sha(raw)}.xml":raw,f"sample.{sha(sample)}.json":sample,f"receipt.{sha(a['receipt.json'])}.json":a["receipt.json"],f"claim.{sha(a['claim.json'])}.json":a["claim.json"]}
        m=dict(schema=2,state="VERIFIED_PREVIEW_OBSERVATION",symbol=symbol,data_date=date,rows=COUNT,source_url=url_for(symbol),raw_file=f"raw.{sha(raw)}.xml",raw_sha256=sha(raw),sample_file=f"sample.{sha(sample)}.json",sample_sha256=sha(sample),source_cache_sha256=sha(a["cache.json"]),receipt_file=f"receipt.{sha(a['receipt.json'])}.json",source_receipt_sha256=sha(a["receipt.json"]),claim_file=f"claim.{sha(a['claim.json'])}.json",source_claim_sha256=sha(a["claim.json"]),formal=False,fill_eligible=False)
        d=safe_path(self.target/date/symbol);d.mkdir(parents=True,exist_ok=True);safe_path(d)
        for k,v in payload.items():atomic_idempotent(d/k,v)
        atomic_idempotent(d/"manifest.json",canon(m))
        return self.published(symbol,date,basis)
    def fetch(self,symbol,date,basis,work):
        p=plan(symbol,date)
        claim={**p,"state":"CLAIMED","attempt":1,"at":self.clock().astimezone(KST).isoformat(),"calendar_sha256":basis["calendar_sha256"],"basis_cutoff":basis["cutoff"]}
        immutable_new(work/"claim.json",canon(claim))
        rec={**p,"state":"UNVERIFIED_NO_RETRY","provider_calls":1,"started_at":claim["at"],"calendar_sha256":basis["calendar_sha256"],"basis_cutoff":basis["cutoff"]}
        block=None
        try:
            rq=urllib.request.Request(p["url"],headers={"Accept":"application/xml,text/xml","User-Agent":"stock-monitor/0.1"},method="GET")
            op=self.op or urllib.request.build_opener(NoRedirect).open
            with op(rq,timeout=10) as response:
                rec["status"]=response.status
                if response.status!=200:raise ValueError("HTTP status")
                raw=response.read(MAX_BYTES+1)
                if len(raw)>MAX_BYTES:raise ValueError("body cap")
            immutable_new(work/"raw.xml",raw);rec.update(raw_sha256=sha(raw),bytes=len(raw),fetched_at=self.clock().astimezone(KST).isoformat())
            name,rows=parse_bars(raw,symbol,date,basis)
            # Revalidate the authority and exact latest basis before publication;
            # a session/date rollover during the request must leave evidence only.
            nowbasis=self.calendar.authorize(date,self.clock())
            if nowbasis["calendar_sha256"]!=basis["calendar_sha256"] or not nowbasis["new_fetch_allowed"]:raise ValueError("basis changed")
            sample=sample_doc(symbol,date,name,rows,raw,rec["fetched_at"])
            cache=canon(sample);immutable_new(work/"cache.json",cache)
            rec.update(state="VERIFIED_OBSERVATION",rows=COUNT,cache_sha256=sha(cache))
        except urllib.error.HTTPError as exc:
            rec.update(state="HTTP_ERROR_NO_RETRY",status=exc.code)
            exc.close()
            if exc.code in (401,403,409,429) or 300<=exc.code<400:block=exc.code
            rec["failure_code"]="HTTP_ACCESS_OR_RATE_BLOCKED" if block is not None else "HTTP_ERROR"
        except Exception as exc:
            detail=str(exc)
            known={"partial source, expected exactly 300 rows":"PARTIAL_SOURCE",
                   "source latest date mismatch":"SOURCE_LATEST_DATE_MISMATCH",
                   "date sequence":"SOURCE_DATE_OUTSIDE_BASIS",
                   "source conflicts with verified calendar span":"SOURCE_CALENDAR_GAP",
                   "source identity":"SOURCE_IDENTITY_MISMATCH","OHLCV":"INVALID_OHLCV",
                   "unsafe XML":"UNSAFE_XML","body cap":"BODY_SIZE_LIMIT",
                   "basis changed":"BASIS_CHANGED_DURING_REQUEST",
                   "requested date is not latest completed verified KRX date":"BASIS_CHANGED_DURING_REQUEST"}
            rec.update(error=type(exc).__name__,detail=detail[:160],failure_code=known.get(detail,"SOURCE_OR_LOCAL_VERIFICATION_ERROR"))
            status=rec.get("status")
            if isinstance(status,int) and (status in (401,403,409,429) or 300<=status<400):block=status
        rec["finished_at"]=self.clock().astimezone(KST).isoformat()
        immutable_new(work/"receipt.json",canon(rec))
        if block is not None:
            immutable_new(work.parent/"PROVIDER_BLOCK.json",canon(dict(state="ACCESS_OR_RATE_BLOCKED",response=block,at=rec["finished_at"],source=p["url"])))
        return rec
    def process(self,req):
        if not isinstance(req,dict) or set(req)!={"symbol","date","user_click"} or req["user_click"] is not True or not code_ok(req["symbol"]):
            return 400,dict(state="INVALID_EXPLICIT_SCOPE",provider_calls=0)
        code,date=req["symbol"],req["date"]
        try:day=date_exact(date)
        except Exception:return 400,dict(state="INVALID_REQUESTED_DATE",provider_calls=0)
        try:basis=self.calendar.basis(self.clock())
        except Exception:return 400,dict(state="UNVERIFIED_OR_NONCURRENT_BASIS",reason="VERIFIED_CALENDAR_UNAVAILABLE",provider_calls=0)
        if date!=basis["date"]:
            reason=("REQUESTED_CLOSED_OR_UNVERIFIED_DATE" if date not in basis["verified_dates"] else
                    "REQUESTED_HISTORICAL_CUTOFF" if date<basis["date"] else "REQUESTED_FUTURE_OR_NOT_COMPLETED")
            return 400,dict(state="UNVERIFIED_OR_NONCURRENT_BASIS",reason=reason,expected_basis=basis["date"],provider_calls=0)
        if not self.lock.acquire(blocking=False):return 409,dict(state="COLLECT_BUSY",provider_calls=0)
        lock_path=None;lock_id=None;called=0
        try:
            for reader in (self.published,self.seeded):
                got=reader(code,date,basis)
                if got:return 200,got
            day=safe_path(self.source/date);work=safe_path(day/code)
            # Cache reuse and absent new-fetch permission never require provider.
            if not day.exists() and (not self.enable_public_fetch or not basis["new_fetch_allowed"]):
                return 403,dict(state="PUBLIC_FETCH_NOT_ENABLED_OR_PENDING_SESSION",provider_calls=0)
            day.mkdir(parents=True,exist_ok=True);safe_path(day)
            lock_candidate=safe_path(day/"COLLECT.lock");candidate_id=uuid.uuid4().hex.encode("ascii")
            try:immutable_new(lock_candidate,candidate_id)
            except FileExistsError:return 409,dict(state="COLLECT_BUSY_OR_UNRESOLVED",provider_calls=0)
            lock_path,lock_id=lock_candidate,candidate_id
            # Count durable claims under the shared cross-process day lock.
            used=self.claims(date)
            # Handling a completed but unpublished cache is allowed with zero new calls.
            claim=safe_path(work/"claim.json")
            if claim.exists():
                if all(safe_path(work/k).is_file() for k in ("receipt.json","cache.json","raw.xml")):
                    got=self.publish(code,date,basis,work);return 200,{**got,"state":"REUSED_VERIFIED_CACHE_PUBLISHED","provider_calls":0}
                return 409,dict(state="EXISTING_CLAIM_NO_RETRY",provider_calls=0)
            if safe_path(day/"PROVIDER_BLOCK.json").exists():
                return 409,dict(state="PROVIDER_BLOCKED_NO_RETRY",provider_calls=0)
            if used>=MAX_CALLS:return 429,dict(state="DAILY_PUBLIC_BUDGET_EXHAUSTED",provider_calls=0)
            if not self.enable_public_fetch or not basis["new_fetch_allowed"]:
                return 403,dict(state="PUBLIC_FETCH_NOT_ENABLED_OR_PENDING_SESSION",provider_calls=0)
            current=self.calendar.authorize(date,self.clock())
            if not current["new_fetch_allowed"]:return 403,dict(state="PENDING_SESSION",provider_calls=0)
            work.mkdir(exist_ok=True);safe_path(work)
            called=None # if interrupted or exception, unknown not a fabricated zero
            rec=self.fetch(code,date,basis,work);called=rec["provider_calls"]
            if rec["state"]!="VERIFIED_OBSERVATION":
                return 409,{k:v for k,v in rec.items() if k in ("state","provider_calls","status","symbol","expected_date","failure_code")}
            basis=self.calendar.authorize(date,self.clock())
            got=self.publish(code,date,basis,work)
            return 200,{**got,"state":"VERIFIED_PUBLISHED_OBSERVATION","provider_calls":called}
        except Exception as e:return 409,dict(state="LOCAL_VERIFICATION_OR_PUBLICATION_BLOCKED",reason=type(e).__name__,provider_calls=called)
        finally:
            try:
                if lock_path:
                    try:
                        if read_limited(lock_path,256)==lock_id:lock_path.unlink()
                    except (OSError,ValueError):pass
            finally:self.lock.release()

"""Verified rolling KR trading calendar, read-only by default; no provider client.

Toss integrated calendar is an operating schedule, not security/venue proof.
Nonstandard sessions require independently verified KRX notice overrides.
Never infer weekdays beyond a verified previous/next business-day interval.
"""
from __future__ import annotations
import datetime as dt
from pathlib import Path
import hashlib,json,re,stat
KST=dt.timezone(dt.timedelta(hours=9))
TOSS_REF="https://openapi.tossinvest.com/openapi-docs/latest/openapi.json"
KRX_2027_OPEN="https://kind.krx.co.kr/external/2026/12/17/000119/20261216003059/99303.htm"
class CalendarUnverified(ValueError):pass

def canonical(value):return json.dumps(value,sort_keys=True,separators=(",",":"),ensure_ascii=False,allow_nan=False).encode("utf-8")
def day(v):
    if not isinstance(v,str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}",v):raise CalendarUnverified("CALENDAR_DATE")
    try:return dt.date.fromisoformat(v)
    except ValueError as e:raise CalendarUnverified("CALENDAR_DATE") from e
def at(v):
    try:
        if not isinstance(v,str):raise ValueError()
        x=dt.datetime.fromisoformat(v)
        if x.utcoffset() is None:raise ValueError()
        return x.astimezone(KST)
    except (ValueError,TypeError) as e:raise CalendarUnverified("CALENDAR_TIME") from e
def stamp(d,h):return dt.datetime.combine(d,h,KST).isoformat()
def unique(pairs):
    x=dict(pairs)
    if len(x)!=len(pairs):raise CalendarUnverified("CALENDAR_DUPLICATE_KEY")
    return x

def _session(row, require_open=False):
    try:
        d=day(row["date"]);integrated=row["integrated"]
        if integrated is None or integrated.get("regularMarket") is None:
            if require_open:raise CalendarUnverified("CALENDAR_ADJACENT_REGULAR_MISSING")
            return d,None
        reg=integrated["regularMarket"]
        start,end=at(reg["startTime"]),at(reg["endTime"])
        if start.date()!=d or end.date()!=d or not start<end:raise CalendarUnverified("CALENDAR_SESSION_ORDER")
        # Official KRX 2026-12-17 year-end notice: KRX normal start 10:00
        # while NXT integrated venue may report 10:00:30. Preserve exact KRX time.
        if d==dt.date(2027,1,4):
            if start.time() not in (dt.time(10),dt.time(10,0,30)) or end.time()!=dt.time(15,30):
                raise CalendarUnverified("SPECIAL_SESSION_CONFLICT")
            start=dt.datetime.combine(d,dt.time(10),KST)
        elif (start.time(),end.time())!=(dt.time(9),dt.time(15,30)):
            raise CalendarUnverified("SPECIAL_SESSION_REQUIRES_KRX_PROOF")
        if d.weekday()>=5:raise CalendarUnverified("WEEKEND_SESSION_CONFLICT")
        return d,{"date":d.isoformat(),"open_at":start.isoformat(),"close_at":end.isoformat()}
    except (KeyError,TypeError,AttributeError) as e:raise CalendarUnverified("CALENDAR_SESSION_SHAPE") from e

def verify_receipt(r,now):
    try:
        if not isinstance(r,dict) or r["schema"]!=1 or r["source"]!="TOSS_KR_MARKET_CALENDAR" or r["apiVersion"]!="1.2.32":
            raise CalendarUnverified("CALENDAR_RECEIPT_SCHEMA")
        requested=day(r["requestedDate"]);fetched=at(r["fetchedAt"])
        if now.utcoffset() is None or fetched.date()!=requested or fetched>now.astimezone(KST):
            raise CalendarUnverified("CALENDAR_RECEIPT_TIME")
        result=r["result"]
        if set(result)!={"today","previousBusinessDay","nextBusinessDay"} or not isinstance(r["resultSha256"],str) or hashlib.sha256(canonical(result)).hexdigest()!=r["resultSha256"].lower():
            raise CalendarUnverified("CALENDAR_RECEIPT_DIGEST")
        prev,cur,nxt=(_session(result["previousBusinessDay"],True),_session(result["today"]),_session(result["nextBusinessDay"],True))
        if not prev[0]<cur[0]<nxt[0] or cur[0]!=requested or (nxt[0]-prev[0]).days>35:raise CalendarUnverified("CALENDAR_RECEIPT_ORDER")
        return (prev,cur,nxt)
    except (KeyError,TypeError,AttributeError,OverflowError) as e:raise CalendarUnverified("CALENDAR_RECEIPT_SHAPE") from e

def _seed(seed):
    try:
        first,last=day(seed["from"]),day(seed["through"])
        sessions={day(x["date"]):dict(x) for x in seed["sessions"]}
        closed={day(x) for x in seed["closed_dates"]}
        if len(sessions)!=len(seed["sessions"]) or len(closed)!=len(seed["closed_dates"]) or set(sessions)&closed or set(sessions)|closed!={first+dt.timedelta(days=i) for i in range((last-first).days+1)}:
            raise CalendarUnverified("CALENDAR_SEED_COVERAGE")
        for d,x in sessions.items():
            if at(x["open_at"]).date()!=d or at(x["close_at"]).date()!=d or not at(x["open_at"])<at(x["close_at"]):
                raise CalendarUnverified("CALENDAR_SEED_SESSION")
        service={day(x) for x in seed["service_days"]}
        if not service<=set(sessions):raise CalendarUnverified("CALENDAR_SEED_SERVICE")
        return first,last,{**{d:None for d in closed},**sessions},service
    except (KeyError,TypeError,AttributeError) as e:raise CalendarUnverified("CALENDAR_SEED_SHAPE") from e

def extend_calendar(seed,receipts,now):
    first,last,known,service=_seed(seed)
    for receipt in sorted(receipts,key=lambda r:r.get("requestedDate","")):
        prev,cur,nxt=verify_receipt(receipt,now)
        # Require a verified predecessor overlap; a disconnected receipt cannot fill unknown history.
        if prev[0] not in known or known[prev[0]]!=prev[1]:raise CalendarUnverified("CALENDAR_NO_PREDECESSOR_PROOF")
        proposed=dict((d,row) for d,row in (prev,cur,nxt))
        for i in range((nxt[0]-prev[0]).days+1):
            d=prev[0]+dt.timedelta(days=i);row=proposed.get(d)
            if d in known and known[d]!=row:raise CalendarUnverified("CALENDAR_CONFLICT")
            known[d]=row
            if row is not None:service.add(d)
        last=max(last,nxt[0])
    result=dict(seed,through=last.isoformat(),
        sessions=[known[d] for d in sorted(known) if known[d] is not None],
        closed_dates=[d.isoformat() for d in sorted(known) if known[d] is None],
        service_days=[d.isoformat() for d in sorted(service)])
    _seed(result)
    return result

def read_receipts(directory,now,*,from_date=None):
    directory=Path(directory)
    if not directory.exists():return []
    if directory.resolve()!=directory or directory.is_symlink():raise CalendarUnverified("CALENDAR_RECEIPT_PATH")
    result=[]
    for p in sorted(directory.glob("????-??-??.json")):
        d=day(p.stem)
        if from_date and d<day(from_date):continue
        if p.with_name(p.name+".conflict").exists():raise CalendarUnverified("CALENDAR_RECEIPT_CONFLICT")
        st=p.lstat()
        if not stat.S_ISREG(st.st_mode) or p.is_symlink() or getattr(st,"st_file_attributes",0)&0x400 or st.st_size>128*1024 or p.resolve()!=p:raise CalendarUnverified("CALENDAR_RECEIPT_PATH")
        try:r=json.loads(p.read_text(encoding="utf-8-sig"),object_pairs_hook=unique)
        except (ValueError,OSError) as e:raise CalendarUnverified("CALENDAR_RECEIPT_READ") from e
        if r.get("requestedDate")!=p.stem:raise CalendarUnverified("CALENDAR_RECEIPT_FILENAME")
        verify_receipt(r,now)
        result.append(r)
    return result

def session_plan(calendar,requested):
    first,last,known,_=_seed(calendar);d=day(requested)
    if d not in known:raise CalendarUnverified("CALENDAR_DAY_UNVERIFIED")
    row=known[d]
    if row is None:return None
    opened,closed=at(row["open_at"]),at(row["close_at"])
    def rel(base,minutes=0,seconds=0):return (base+dt.timedelta(minutes=minutes,seconds=seconds)).isoformat()
    return {"session":requested,"open":opened.isoformat(),"close":closed.isoformat(),
        "watchlist":rel(opened,-20),"ownerPolicy":rel(opened,-1),
        "wsStart":rel(opened,1),"paperStart":rel(opened,1,10),"paperEnd":rel(closed,-10),
        "fscPreopen":[rel(opened,-15,10),rel(opened,-12,30)],"fscDeadline":rel(opened,-10),
        "fscDaily":[stamp(d,dt.time(13,5)),stamp(d,dt.time(13,35)),stamp(d,dt.time(14,5))],
        "fscCycle":[stamp(d,dt.time(13,16)),stamp(d,dt.time(13,46)),stamp(d,dt.time(14,16))]}
def _plain_json(path,limit):
    st=path.lstat()
    if not stat.S_ISREG(st.st_mode) or path.is_symlink() or getattr(st,"st_file_attributes",0)&0x400 or path.resolve()!=path or st.st_size>limit:
        raise CalendarUnverified("CALENDAR_FINAL_PATH")
    raw=path.read_bytes()
    if len(raw)!=st.st_size:raise CalendarUnverified("CALENDAR_FINAL_READ_RACE")
    return json.loads(raw.decode("utf-8-sig"),object_pairs_hook=unique),raw

def read_final_receipts(directory,now,*,from_date=None,skip_dates=()):
    """Borrow the independently archived calendar lane, even if close cohort held.
    No provider calls, no formal proof credit; verify packet SHA from status."""
    directory=Path(directory)
    if not directory.exists():return []
    if directory.resolve()!=directory or directory.is_symlink():raise CalendarUnverified("CALENDAR_FINAL_PATH")
    out=[]
    for dpath in sorted(directory.glob("????-??-??")):
        d=day(dpath.name)
        if (from_date and d<day(from_date)) or d>now.astimezone(KST).date() or dpath.name in skip_dates:continue
        status_path=dpath/"status.json"
        if not status_path.exists():continue
        if dpath.resolve()!=dpath or dpath.is_symlink():raise CalendarUnverified("CALENDAR_FINAL_PATH")
        status,_=_plain_json(status_path,128*1024)
        if status.get("date")!=dpath.name:raise CalendarUnverified("CALENDAR_FINAL_DATE")
        packet,pin=status.get("packet"),status.get("packetSha256")
        if packet is None and pin is None:continue
        if not isinstance(packet,str) or not re.fullmatch(r"attempt-\d{2}\.json",packet) or not isinstance(pin,str) or not re.fullmatch(r"[a-fA-F0-9]{64}",pin):
            raise CalendarUnverified("CALENDAR_FINAL_PIN")
        doc,raw=_plain_json(dpath/packet,8*1024*1024)
        if hashlib.sha256(raw).hexdigest()!=pin.lower() or doc.get("date")!=dpath.name:
            raise CalendarUnverified("CALENDAR_FINAL_PIN")
        calendar=doc.get("responses",{}).get("calendar")
        if calendar is None:continue
        fetched=at(calendar["receivedAt"])
        if fetched>at(status["checkedAt"]):raise CalendarUnverified("CALENDAR_FINAL_CHRONOLOGY")
        result=calendar["result"]
        r={"schema":1,"source":"TOSS_KR_MARKET_CALENDAR","apiVersion":"1.2.32",
           "requestedDate":dpath.name,"fetchedAt":calendar["receivedAt"],"result":result,
           "resultSha256":hashlib.sha256(canonical(result)).hexdigest(),
           "provenance":{"type":"TOSS_FINAL_CAPTURE","packet":dpath.name+"/"+packet,
                         "packetSha256":pin.lower(),"formalProof":False}}
        verify_receipt(r,now)
        out.append(r)
    return out

def merge_receipts(primary,backup):
    """Prefer direct receipt; if same-day sources disagree in actual day/hour
    schedule, halt that calendar lane. Never equate raw HTML/JSON hash changes
    alone with semantic schedule conflict."""
    merged={}
    for r in [*backup,*primary]:
        key=r["requestedDate"]
        old=merged.get(key)
        if old and old["resultSha256"]!=r["resultSha256"]:
            def shape(x):
                return tuple(_session(x["result"][k],k!="today") for k in ("previousBusinessDay","today","nextBusinessDay"))
            if shape(old)!=shape(r):raise CalendarUnverified("CALENDAR_SOURCE_CONFLICT")
        merged[key]=r
    return [merged[d] for d in sorted(merged)]
def load_calendar_receipts(primary,backup,now,*,from_date):
    direct=read_receipts(primary,now,from_date=from_date)
    # Historical direct receipts were verified on ingestion; avoid re-reading
    # years of large close packets. Recent overlapping sources cross-check,
    # and all days missing direct receipts still use verified final fallback.
    recent=now.astimezone(KST).date()-dt.timedelta(days=7)
    skip={r["requestedDate"] for r in direct if day(r["requestedDate"])<recent}
    final=read_final_receipts(backup,now,from_date=from_date,skip_dates=skip) if backup is not None else []
    return merge_receipts(direct,final)

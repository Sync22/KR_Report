"""Offline calendar gating. An operator-reviewed/pinned calendar is the trust root."""
from __future__ import annotations
import datetime as dt,hashlib,json,pathlib,re
KST=dt.timezone(dt.timedelta(hours=9))
MAX_CALENDAR_BYTES=262_144
CLOSE_FLOOR=dt.time(20,5)
def sha(b):return hashlib.sha256(b).hexdigest()
def date_exact(s):
    if not isinstance(s,str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}",s):raise ValueError("date shape")
    v=dt.date.fromisoformat(s)
    if v.isoformat()!=s:raise ValueError("date")
    return v
def safe_path(path):
    p=pathlib.Path(path).absolute()
    if p.resolve()!=p:raise ValueError("redirected path")
    for x in (p,*p.parents):
        if x.exists() or x.is_symlink():
            if x.is_symlink() or getattr(x,"is_junction",lambda:False)():raise ValueError("link/reparse")
    return p
def unique_json(b):
    def pairs(xs):
        d={}
        for k,v in xs:
            if k in d:raise ValueError("duplicate JSON key")
            d[k]=v
        return d
    return json.loads(b.decode("utf8"),object_pairs_hook=pairs,parse_constant=lambda _x:(_ for _ in ()).throw(ValueError("nonfinite JSON")))
def read_limited(path,limit):
    p=safe_path(path)
    if not p.is_file() or p.stat().st_size>limit:raise ValueError("unsafe file")
    b=p.read_bytes()
    if not len(b)<=limit:raise ValueError("oversized")
    return b
def time_for(value,day):
    if not isinstance(value,str) or not re.fullmatch(day.isoformat()+r"T\d{2}:\d{2}:\d{2}\+09:00",value):raise ValueError("calendar timestamp")
    t=dt.datetime.fromisoformat(value)
    if t.utcoffset()!=dt.timedelta(hours=9) or t.date()!=day:raise ValueError("calendar zone")
    return t
class Calendar:
    def __init__(self,path,pin):
        self.path=safe_path(path)
        if not isinstance(pin,str) or not re.fullmatch(r"[0-9a-f]{64}",pin):raise ValueError("operator calendar SHA256 required")
        self.pin=pin
    def load(self):
        raw=read_limited(self.path,MAX_CALENDAR_BYTES)
        if sha(raw)!=self.pin:raise ValueError("calendar hash mismatch")
        d=unique_json(raw)
        if not isinstance(d,dict) or not isinstance(d.get("reference"),str) or not re.search(r"https://(?:kind\.krx\.co\.kr|www\.krx\.co\.kr|global\.krx\.co\.kr)/",d["reference"]):raise ValueError("missing official calendar reference")
        first,last=date_exact(d["from"]),date_exact(d["through"])
        if first>last or (last-first).days>740:raise ValueError("calendar bounds")
        sessions=d.get("sessions");closed=d.get("closed_dates")
        if not isinstance(sessions,list) or not isinstance(closed,list) or not sessions:raise ValueError("calendar shape")
        opens={};prev=None
        for row in sessions:
            if not isinstance(row,dict) or set(row)!={"date","open_at","close_at"}:raise ValueError("calendar session shape")
            day=date_exact(row["date"])
            if day<first or day>last or day.weekday()>=5 or (prev is not None and day<=prev):raise ValueError("calendar date/order")
            start,end=time_for(row["open_at"],day),time_for(row["close_at"],day)
            if not start<end:raise ValueError("calendar open/close")
            opens[day]=(start,end);prev=day
        closed_days=[date_exact(x) for x in closed]
        if len(set(closed_days))!=len(closed_days) or set(closed_days)&set(opens):raise ValueError("calendar conflict")
        all_days={first+dt.timedelta(days=i) for i in range((last-first).days+1)}
        if all_days!=set(opens)|set(closed_days):raise ValueError("calendar day missing")
        return opens,set(closed_days)
    def basis(self,now):
        if not isinstance(now,dt.datetime) or now.utcoffset() is None:raise ValueError("clock must be timezone aware")
        now=now.astimezone(KST);today=now.date();opens,closed=self.load()
        if today not in opens and today not in closed:raise ValueError("calendar today unverified")
        cutoff=lambda d:max(opens[d][1],dt.datetime.combine(d,CLOSE_FLOOR,KST))
        done=[d for d in opens if d<=today and now>=cutoff(d)]
        if not done:raise ValueError("no completed verified trading session")
        chosen=max(done)
        active_pending=today in opens and opens[today][0]<=now<cutoff(today)
        return dict(date=chosen.isoformat(),now=now.isoformat(),cutoff=cutoff(chosen).isoformat(),calendar_sha256=self.pin,
                    today_state="VERIFIED_TRADING_DAY" if today in opens else "VERIFIED_CLOSED_DAY",new_fetch_allowed=not active_pending,
                    verified_dates=frozenset(d.isoformat() for d in opens),calendar_first=min(set(opens)|closed).isoformat(),calendar_last=max(set(opens)|closed).isoformat())
    def authorize(self,date,now):
        d=date_exact(date);basis=self.basis(now)
        if d.isoformat()!=basis["date"]:raise ValueError("requested date is not latest completed verified KRX date")
        return basis
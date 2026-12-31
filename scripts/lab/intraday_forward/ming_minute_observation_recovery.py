import argparse
from datetime import datetime, timedelta
import json
import os
from pathlib import Path
import socket
import sqlite3
import time

from capture import Feed, KST, SCHEMA, SOURCE, SourceStopped, now, parse_minute

BASE=Path(os.environ.get("LOCALAPPDATA",str(Path.home()/"AppData"/"Local")))/"StockMonitor"
PAPER=BASE/"PaperForward-Operator"
RELAY=BASE/"PaperRelay"
DIR=BASE/"KRReport-Intraday-Operator"/"minute-observation-recovery"
SYMBOLS=("005930","000660")
TRIGGER={"PARTIAL_FAILURE","EXISTING_SESSION_UNAVAILABLE","UNAUTHORIZED","FORBIDDEN","RATE_LIMITED","NO_NEW_CANDLES"}
HOLD_CODES={"401","403","429"}

def read(path):
    try:
        x=json.loads(path.read_text(encoding="utf-8-sig"))
        return x if isinstance(x,dict) else {}
    except (OSError, ValueError):
        return {}

def at(raw):
    try:
        d=datetime.fromisoformat(raw)
        return d if d.tzinfo is not None else None
    except (ValueError,TypeError):
        return None

def admission(clock, calendar, watch, primary):
    day=clock.astimezone(KST).date().isoformat()
    rows=[s for s in calendar.get("sessions",[]) if isinstance(s,dict) and s.get("date")==day]
    if len(rows)!=1:
        return "NO_VERIFIED_SESSION"
    lo,hi=(at(rows[0].get(k)) for k in ("open_at","close_at"))
    if not lo or not hi or not lo+timedelta(minutes=1)<=clock<hi-timedelta(minutes=10):
        return "OUTSIDE_MARKET"
    if (watch.get("session")!=day or watch.get("enabled") is not True or
        not set(SYMBOLS).issubset(watch.get("symbols") or [])):
        return "NOT_IN_APPROVED_WATCH"
    current=at(primary.get("checkedAt"))
    bucket=int(clock.timestamp()//300)
    if primary.get("session")!=day or not current or int(current.timestamp()//300)!=bucket:
        return "WAIT_TOSS_BUCKET"
    if primary.get("state") not in TRIGGER or primary.get("saved",0)>0 or primary.get("newBars",0)>0:
        return "TOSS_ALREADY_HANDLING"
    return "NAVER_OBSERVATION_READY"

def run():
    p=argparse.ArgumentParser()
    p.add_argument("--plan",action="store_true")
    opts=p.parse_args()
    if socket.gethostname().upper()!="UNCONFIGURED_OPERATOR":
        return 2
    clock=now()
    business_date=clock.date().isoformat()
    cal=read(PAPER/"paper-calendar.json").get("calendar",{})
    for i in range(11):
        clock=now()
        state=admission(clock,cal,read(RELAY/"shadow-watchlist.json"),read(RELAY/"shadow-minute-status.json"))
        if state!="WAIT_TOSS_BUCKET" or opts.plan:
            break
        if i<10:
            time.sleep(2)
    if opts.plan:
        print(json.dumps({"status":state,"date":business_date,"usableForFill":False}))
        return 0
    if state!="NAVER_OBSERVATION_READY":
        return 0
    DIR.mkdir(parents=True,exist_ok=True)
    if (DIR/f"hold-{business_date}.json").exists():
        return 0
    bucket=clock.strftime("%H") + str((clock.minute//5)*5).zfill(2)
    claim=DIR/f"{business_date}__{bucket}.claimed"
    try:
        with claim.open("x",encoding="utf8") as f:
            f.write(clock.isoformat())
    except FileExistsError:
        return 0
    db=sqlite3.connect(":memory:")
    db.executescript(SCHEMA)
    feed=Feed(db,business_date)
    records=[]
    for i,symbol in enumerate(SYMBOLS):
        if i: time.sleep(1)
        received=now()
        if admission(received,cal,read(RELAY/"shadow-watchlist.json"),read(RELAY/"shadow-minute-status.json"))!="NAVER_OBSERVATION_READY":
            break
        try:
            payload,received,req=feed.get("minute",f"/api/securityService/chart/domestic/item/{symbol}?periodType=day",symbol)
        except SourceStopped as err:
            code=str(err)
            with (DIR/f"hold-{business_date}.json").open("x",encoding="utf8") as f:
                json.dump({"status":"PROVIDER_HOLD","code":code,"checkedAt":received.isoformat()},f)
            records.append({"symbol":symbol,"http":code,"bars":[]})
            break
        status=db.execute("select status from requests where id=?",(req,)).fetchone()[0]
        rows=[]
        for stamp,end,clk,o,h,l,c,v,_ in parse_minute(payload,symbol,received):
            if 0<=(received-end).total_seconds()<=215:
                rows.append({"time":stamp.isoformat(),"end":end.isoformat(),"open":o,"high":h,"low":l,"close":c,"volume":v})
        records.append({"symbol":symbol,"http":status,"checkedAt":received.isoformat(),"bars":rows})
    path=DIR/f"{business_date}__{bucket}.json"
    out={"host":"UNCONFIGURED_OPERATOR","reportDate":business_date,"checkedAt":now().isoformat(),
         "source":SOURCE,"status":"OBSERVATION_SAVED" if any(r["bars"] for r in records) else "NO_FRESH_VALID_ROWS",
         "usableForFill":False,"ordersInvoked":False,"items":records}
    tmp=DIR/f".{path.name}.{os.getpid()}.tmp"
    with tmp.open("x",encoding="utf8") as f:
        json.dump(out,f,ensure_ascii=True)
    os.replace(tmp,path)
    return 0

if __name__=="__main__":
    raise SystemExit(run())

"""Unarmed public fallback observer: pure plan and saved-response normalization only."""
import argparse
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
import json
import os
from pathlib import Path
import re
import socket
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from ab_recurring_projection import configured_projection, observation_window, requires_recurring, read_object

KST = timezone(timedelta(hours=9))
TOTAL_BODY = 128 * 1024
FIELDS=("openPrice","highPrice","lowPrice","closePrice","volume")

def local_day(value):
    try:
        stamp=datetime.fromisoformat(value)
        return stamp.astimezone(KST).date().isoformat() if stamp.tzinfo is not None else None
    except (ValueError,TypeError):
        return None

def rows_from(path):
    try:
        if path.stat().st_size > 512*1024:
            return {}
        data=json.loads(path.read_text(encoding="utf-8-sig"))
        return data if isinstance(data,dict) else {}
    except (OSError,ValueError):
        return {}

def plan(calendar, official, run_day):
    raw=calendar.get("sessions")
    days=sorted({r["date"] for r in raw if isinstance(r,dict) and isinstance(r.get("date"),str)
                 and re.fullmatch(r"\d{4}-\d{2}-\d{2}",r["date"])}) if isinstance(raw,list) else []
    now=run_day.isoformat()
    answer={"host":None,"reportDate":now,"basisDate":None,"executionAllowed":False,"marketOfficialKRX":False}
    if now not in days or days.index(now)==0:
        return {**answer,"state":"NO_VERIFIED_SESSION"}
    prev=days[days.index(now)-1]
    try:
        date.fromisoformat(prev)
    except ValueError:
        return {**answer,"state":"NO_VERIFIED_SESSION"}
    answer["basisDate"]=prev
    day_rows=[r for r in raw if isinstance(r,dict) and r.get("date")==now]
    if len(day_rows)==1 and local_day(day_rows[0].get("open_at"))==now:
        answer["marketOpens"]=day_rows[0]["open_at"]
    adm=official.get("admission")
    if official.get("reportDate")==now and isinstance(adm,dict) and adm.get("basisDate")==prev:
        if set(adm.get("validatedBasisMarkets") or [])=={"KOSPI","KOSDAQ"}:
            return {**answer,"state":"OFFICIAL_KRX_AVAILABLE"}
        proof=adm.get("krxBasisProvider")
        if isinstance(proof,dict):
            answer["primary401Markets"]=[m for m in ("KOSPI","KOSDAQ")
              if isinstance(proof.get(m),dict) and proof[m].get("httpStatus")==401]
    else:
        answer["primaryState"]="OFFICIAL_SAME_DATE_PROOF_NOT_AVAILABLE"
    return {**answer,"state":"TOSS_LEGACY_FORMAL_RUN_REQUIRED"}

def valid(bar, basis):
    if not isinstance(bar,dict) or bar.get("currency")!="KRW" or local_day(bar.get("timestamp"))!=basis:
        return None
    try:
        nums=[Decimal(str(bar[k])) for k in FIELDS]
    except (InvalidOperation,KeyError,ValueError):
        return None
    if not all(n.is_finite() and n<=10**15 for n in nums):
        return None
    o,h,l,c,v=nums
    if min(o,h,l,c)<=0 or v<0 or l>min(o,c) or h<max(o,c):
        return None
    return {k:str(bar[k]) for k in ("timestamp","currency",*FIELDS)}

def normalize(http,payload,basis):
    base={"observationSource":"TOSS_PRIORITY_ADJUSTED_1D","basisDate":basis,
          "officialProxy":False,"executionAllowed":False,"http":http,"observedSymbols":0,"items":[]}
    status=payload.get("upstream_status")
    if status==401 or http==401:
        return {**base,"state":"TOSS_EXISTING_SESSION_REJECTED"}
    if status==429 or http==429:
        return {**base,"state":"TOSS_RATE_LIMITED"}
    if http!=200:
        return {**base,"state":"TOSS_SOURCE_UNAVAILABLE"}
    if payload.get("available") is not True or payload.get("adjusted") is not True:
        return {**base,"state":"TOSS_NO_ELIGIBLE_PRIORITY_CANDLES"}
    items=payload.get("items")
    if not isinstance(items,list):
        return {**base,"state":"TOSS_NO_ELIGIBLE_PRIORITY_CANDLES"}
    seen=set()
    for item in items[:2]:
        if not isinstance(item,dict):
            continue
        s=item.get("symbol")
        if not isinstance(s,str) or not re.fullmatch(r"[0-9]{6}",s) or s in seen:
            continue
        cand=item.get("candles")
        exact=[x for y in cand if (x:=valid(y,basis)) is not None] if isinstance(cand,list) else []
        if len(exact)!=1:
            continue
        seen.add(s)
        base["items"].append({"symbol":s,"bar":exact[0]})
    base["observedSymbols"]=len(seen)
    return {**base,"state":"TOSS_FALLBACK_OBSERVED" if seen else "TOSS_NO_EXACT_VALID_BARS"}

def fetch(basis):
    # This public variant deliberately has no provider transport/build owner.
    # The verified private installed fallback is a different implementation.
    return {"state":"TOSS_PUBLIC_EXECUTOR_UNARMED","executionAllowed":False,"observedSymbols":0}


def public_plan(calendar, official, now, *, projection=None, legacy_last_session=None):
    day = now.astimezone(KST).date().isoformat()
    if requires_recurring(day, legacy_last_session):
        return {"reportDate":day, "state":observation_window(projection, now),
                "executionAllowed":False, "reportOnly":True, "providerCalls":0,
                "paperExecutionInvoked":False}
    result = plan(calendar, official, now.astimezone(KST).date())
    return {**result, "executionAllowed":False, "providerCalls":0,
            "reportOnly":True, "paperExecutionInvoked":False}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--plan", action="store_true")
    parser.parse_args()
    host, status = os.environ.get("KR_AB_OPERATOR_HOST"), os.environ.get("KR_AB_STATUS_ROOT")
    if not host or socket.gethostname().casefold() != host.casefold() or not status:
        return 2
    root = Path(status)
    if not root.is_absolute() or root.resolve() != root or not root.is_dir():
        return 2
    now = datetime.now(KST)
    horizon = os.environ.get("KR_AB_LEGACY_LAST_SESSION")
    recurring = requires_recurring(now.date().isoformat(), horizon)
    calendar = {}
    if not recurring:
        pin = os.environ.get("KR_AB_LEGACY_CALENDAR_SHA256")
        if pin:
            try:
                calendar = read_object(root / "paper-calendar.json", pin).get("calendar", {})
            except (OSError, ValueError, TypeError):
                pass
    try:
        official = read_object(root / "status.json")
    except (OSError, ValueError, TypeError):
        official = {}
    projection = configured_projection(now) if recurring else None
    print(json.dumps(public_plan(calendar, official, now, projection=projection,
                                 legacy_last_session=horizon), ensure_ascii=True))
    return 0


if __name__=="__main__":
    raise SystemExit(main())

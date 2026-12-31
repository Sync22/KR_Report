"""Read/save typed market evidence only; contains no provider, token or execution client."""
from datetime import datetime, timedelta, timezone
from uuid import uuid4
import json
import math
import os

KST = timezone(timedelta(hours=9))
def _time(s):
    try:
        at=datetime.fromisoformat(s)
        return at.astimezone(KST) if at.tzinfo is not None else None
    except (ValueError, TypeError, OverflowError):
        return None
def _num(value):
    if isinstance(value,bool): return None
    try:
        n=float(str(value).replace(",",""))
        return n if math.isfinite(n) else None
    except (ValueError,TypeError): return None
def parse_naver_index(payload,symbol,now):
    if symbol not in ("KOSPI","KOSDAQ") or not isinstance(payload,dict) or payload.get("itemCode")!=symbol: return None
    at=_time(payload.get("localTradedAt"))
    if at is None or at.date()!=now.date() or not timedelta(0)<=now-at<=timedelta(minutes=8):return None
    raw_status=payload.get("marketStatus")
    status={"CLOSE":"CLOSE_INDICATIVE","OPEN":"INTRADAY"}.get(raw_status) if isinstance(raw_status,str) else None
    price,change=_num(payload.get("closePrice")),_num(payload.get("fluctuationsRatio"))
    if not status or price is None or not 0<price<100000 or change is None or not -100<=change<=100:return None
    return {"scope":symbol,"metric":"INDEX_LEVEL","value":price,"changePercent":change,"source":"NAVER_PAY_SECURITIES","sourceAt":at.isoformat(),"checkedAt":now.isoformat(),"status":status}
def parse_naver_flow(payload,now):
    if not isinstance(payload,dict) or payload.get("isSuccess") is not True:return None
    res=payload.get("result")
    day=now.strftime("%Y%m%d")
    if not isinstance(res,dict) or res.get("fromDate")!=day or res.get("toDate")!=day or not isinstance(res.get("items"),list):return None
    foreign=[x for x in res["items"] if isinstance(x,dict) and x.get("investorType")=="foreigner"]
    if len(foreign)!=1:return None
    r=foreign[0]
    a,b=(r.get(k) for k in ("buyAmount","sellAmount"))
    if not all(isinstance(x,str) and x.isascii() and x.isdigit() and len(x)<=16 for x in (a,b)):return None
    net=r.get("netBuyAmount")
    if type(net) is not int or net!=int(a)-int(b):return None
    return {"scope":"KRX_AGGREGATE","metric":"FOREIGN_NET_BUY_KRW","value":net,"source":"NAVER_PAY_SECURITIES","sourceAt":None,"checkedAt":now.isoformat(),"status":"OBSERVED_NOT_FINAL"}
def parse_preliminary(data,now):
    if not isinstance(data,dict) or data.get("version")!=1 or data.get("date")!=now.date().isoformat():return []
    out=[]
    for k,scope,metric in (("kospi","KOSPI","INDEX_CHANGE_PERCENT"),("kosdaq","KOSDAQ","INDEX_CHANGE_PERCENT"),("foreignFlow","KRX_AGGREGATE","FOREIGN_NET_BUY_KRW")):
        row=data.get(k)
        if not isinstance(row,dict):continue
        saved=_time(row.get("capturedAt")); val=_num(row.get("value"))
        if saved is None or not saved.replace(hour=16,minute=5,second=0,microsecond=0)<=saved<=now or saved.date()!=now.date() or val is None:continue
        at=_time(row.get("sourceAt"))
        if "sourceAt" in row and (at is None or at.date()!=now.date() or at>saved):continue
        if k=="foreignFlow":
            if at is None or at.date()!=now.date() or not timedelta(0)<=saved-at<=timedelta(minutes=5):continue
        elif not -100<=val<=100:continue
        out.append({"scope":scope,"metric":metric,"source":"TOSS_SHARED_PRELIMINARY","value":val,"sourceAt":at.isoformat() if at else None,"checkedAt":saved.isoformat(),"status":"PRELIMINARY"})
    return out
def save(directory,now,rows):
    directory.mkdir(parents=True,exist_ok=True)
    p=directory/f"{now:%Y-%m-%d__%H%M%S}-{uuid4().hex[:10]}.json"
    tmp=p.with_suffix(".tmp")
    try:
        with tmp.open("x",encoding="utf-8") as fp:
            json.dump({"schemaVersion":1,"host":"UNCONFIGURED_OPERATOR","session":now.date().isoformat(),"checkedAt":now.isoformat(),"status":"VERIFIED_EVIDENCE" if rows else "NO_VALID_EVIDENCE","rows":rows},fp,allow_nan=False)
        os.replace(tmp,p)
    finally:
        tmp.unlink(missing_ok=True)
    return p

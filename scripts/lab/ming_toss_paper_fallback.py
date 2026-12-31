"""Exact-date, read-only Toss fallback admission for isolated daily A/B research.

Existing Toss DB tables are observation sources, never final attestations. This module has
no code path to call a provider, claim a freeze, or write an A/B ledger.
"""
import argparse
from collections import Counter
from datetime import date, datetime, timedelta, timezone
import json
import os
from math import isfinite
from pathlib import Path
import sqlite3
from typing import Iterable

KST = timezone(timedelta(hours=9))
MARKETS = ("KOSPI", "KOSDAQ")
ARMS = {"A": MARKETS, "B": ("KOSPI",)}
OBSERVABLE_FAILURES = {"KRX_HTTP_401", "KRX_HTTP_429", "KRX_HTTP_5XX", "KRX_TRANSPORT_ERROR", "KRX_OFFICIAL_INPUT_MISSING"}
BARS = ("open_price","high_price","low_price","close_price","volume","turnover")
PREOPEN_START_HOUR = 8
PREOPEN_START_MINUTE = 45

def as_time(x):
    try:
        v=datetime.fromisoformat(x)
        return v.astimezone(KST) if v.utcoffset() is not None else None
    except (TypeError, ValueError): return None

def valid_code(v):
    return isinstance(v,str) and len(v)==6 and v.isascii() and v.isalnum()

def number(v):
    return type(v) in {int,float} and isfinite(v)

def price(v):
    return number(v) and v>0

def full_bar(row):
    p,h,l,c,v,t=(row.get(k) for k in BARS)
    return all(price(x) for x in (p,h,l,c,v,t)) and l<=min(p,c)<=max(p,c)<=h

def common_universe(row):
    return row.get("security_type")=="STOCK" and row.get("is_common_share")==1 and valid_code(row.get("stock_code"))

def select_sessions(calendar, trade_day):
    if not isinstance(calendar,dict) or not isinstance(calendar.get("sessions"),list):
        raise ValueError("bad calendar")
    sessions=calendar["sessions"]
    days=[x.get("date") for x in sessions]
    if len(days)!=len(set(days)) or days!=sorted(days):
        raise ValueError("non-unique/unsorted session calendar")
    for d in days:
        if date.fromisoformat(d).isoformat()!=d: raise ValueError("calendar not exact ISO")
    if trade_day not in days or days.index(trade_day)<1: raise ValueError("no exact trade session or preceding basis")
    i=days.index(trade_day)
    opens=as_time(sessions[i].get("open_at"))
    if not opens or opens.date().isoformat()!=trade_day: raise ValueError("bad opening timestamp")
    return days[i-1], opens, days[max(0,i-21):i]

def configured_evidence_host(expected_host=None):
    """Saved-data provenance only; absent configuration never trusts a host."""
    value = expected_host if expected_host is not None else os.environ.get("KR_AB_OPERATOR_HOST")
    return value if isinstance(value, str) and 0 < len(value) <= 255 else None


def exact_failure(official, basis, trade_day, now, *, expected_host=None):
    host = configured_evidence_host(expected_host)
    if not host or official.get("schemaVersion")!=1 or official.get("host")!=host or official.get("reportDate")!=trade_day:
        return "KRX_STATUS_NOT_VERIFIED"
    if official.get("paperOnly") is not True:
        return "KRX_STATUS_NOT_VERIFIED"
    section=official.get("admission",{})
    if section.get("basisDate")!=basis: return "KRX_STATUS_NOT_VERIFIED"
    if set(section.get("validatedBasisMarkets",[]))==set(MARKETS):
        return "KRX_CANONICAL_AVAILABLE"
    checks=section.get("krxBasisProvider",{})
    for m in MARKETS:
        check=checks.get(m,{})
        t=as_time(check.get("checkedAt"))
        if check.get("status")!="REQUEST_FAILED" or check.get("rowsVerified") is not False or not t or t.date().isoformat()!=trade_day or t>now:
            continue
        status=check.get("httpStatus")
        if status in (401,429): return f"KRX_HTTP_{status}"
        if type(status) is int and 500<=status<=599: return "KRX_HTTP_5XX"
        if status is None: return "KRX_TRANSPORT_ERROR"
    return "KRX_STATUS_NOT_VERIFIED"

def inspect_saved(calendar, official, trade_day, now, universe:Iterable[dict], bars:Iterable[dict], *, expected_host=None):
    now=now.astimezone(KST)
    basis, opens, lane=select_sessions(calendar,trade_day)
    start=opens.replace(hour=PREOPEN_START_HOUR,minute=PREOPEN_START_MINUTE,second=0,microsecond=0)
    preopen=now.date().isoformat()==trade_day and start<=now<opens
    state=exact_failure(official,basis,trade_day,now,expected_host=expected_host)
    market_metrics={}
    urows=list(universe)
    brows=list(bars)
    def exact(r,market):
        t=as_time(r.get("fetched_at"))
        return r.get("market")==market and r.get("source")=="toss_openapi" and r.get("business_date")==basis and t is not None and basis<=t.date().isoformat() and t<=now
    for market in MARKETS:
        u=[r for r in urows if exact(r,market)]
        common={r["stock_code"] for r in u if common_universe(r)}
        days=[r for r in brows if exact(r,market) and valid_code(r.get("stock_code"))]
        matched={r["stock_code"] for r in days if r["stock_code"] in common}
        closed=[r for r in days if r["stock_code"] in common and price(r.get("close_price"))]
        usable={r["stock_code"] for r in days if r["stock_code"] in common and full_bar(r)}
        market_metrics[market]={
            "tossUniverseRows":len(u),"tossCommonStockRoster":len(common),
            "datedDailyRows":len(days),"rosterMatchedRows":len(matched),
            "rosterMatchedClosePrices":len({r["stock_code"] for r in closed}),
            "rosterMatchedCompleteOhlcvTurnover":len(usable),
            "unmatchedCommonStocks":len(common-usable),
            "latestSavedPriceReceiptAt":max((as_time(r["fetched_at"]).isoformat() for r in days),default=None),
            "independentUniverseVerified":False,"providerFinalTimestampVerified":False,
        }
    generic=sum(exact(r,"KR") for r in brows)
    observations=state in OBSERVABLE_FAILURES and any(v["rosterMatchedClosePrices"] for v in market_metrics.values())
    reasons=[]
    symbol_observations=[]
    if observations:
        for market in MARKETS:
            common={r["stock_code"] for r in urows if exact(r,market) and common_universe(r)}
            rows=[r for r in brows if exact(r,market) and valid_code(r.get("stock_code")) and price(r.get("close_price"))]
            for r in sorted(rows,key=lambda row:row["stock_code"]):
                code=r["stock_code"]
                dated={}
                for x in brows:
                    saved=as_time(x.get("fetched_at"))
                    if (x.get("stock_code")==code and x.get("market")==market and x.get("source")=="toss_openapi"
                        and x.get("business_date") in lane and saved is not None and saved<=now):
                        d=x["business_date"]
                        if d not in dated or as_time(dated[d]["fetched_at"])<saved:
                            dated[d]=x
                symbol_observations.append({
                    "market":market,"symbol":code,"basisDate":basis,"provider":"TOSS_OPENAPI",
                    "cohort":"TOSS_FALLBACK_READ_ONLY","commonStockRosterMatch":code in common,
                    "closePriceKrw":r["close_price"],"closeScope":"SAVED_TOSS_VALUE_NOT_VERIFIED_KRX_FINAL",
                    "volume":r.get("volume") if number(r.get("volume")) and r["volume"]>=0 else None,
                    "turnoverKrw":r.get("turnover") if number(r.get("turnover")) and r["turnover"]>=0 else None,
                    "changeAmountKrw":r.get("change_amount") if number(r.get("change_amount")) else None,
                    "missingOhlcFields":[k for k in BARS[:4] if not price(r.get(k))],
                    "savedPriceReceiptAt":as_time(r["fetched_at"]).isoformat(),
                    "exact21SessionTurnoverCount":sum(number(x.get("turnover")) and x["turnover"]>=0 for x in dated.values()),
                    "exact21SessionFullBarCount":sum(full_bar(x) for x in dated.values()),
                    "validForPaperFill":False})
    if state!="KRX_CANONICAL_AVAILABLE":
        if state not in OBSERVABLE_FAILURES: reasons.append("KRX_FAILURE_NOT_PROVEN_FOR_EXACT_BASIS")
        if not preopen: reasons.append("PREOPEN_WINDOW_CLOSED_OR_NOT_OPEN")
        if any(not m["tossCommonStockRoster"] or m["unmatchedCommonStocks"] for m in market_metrics.values()):
            reasons.append("EXACT_DATE_ALL_COMMON_STOCK_OHLCV_TURNOVER_INCOMPLETE")
        reasons.extend(("NO_INDEPENDENT_OFFICIAL_COMMON_STOCK_ROSTER","NO_PER_ROW_FINAL_PROVIDER_TIMESTAMP_OR_SESSION_ATTESTATION",
                        "NO_VERIFIED_FULL_21_SESSION_HISTORY_FROM_SEPARATE_FALLBACK_COHORT",
                        "NO_EXACT_PREOPEN_KRX_KIND_ELIGIBILITY_PROOF"))
    research_sample = None
    if state in OBSERVABLE_FAILURES:
        roster = {(r["market"], r["stock_code"]) for r in urows
                  if r.get("market") in MARKETS and exact(r, r["market"]) and common_universe(r)}
        counts = Counter((r.get("market"), r.get("stock_code")) for r in brows
                         if r.get("market") in MARKETS and exact(r, r["market"])
                         and valid_code(r.get("stock_code")))
        ranked = [obs for obs in symbol_observations
                  if obs["commonStockRosterMatch"] and obs["turnoverKrw"] is not None
                  and counts[obs["market"], obs["symbol"]] == 1]
        ranked.sort(key=lambda obs: (-obs["turnoverKrw"], obs["market"], obs["symbol"]))
        research_sample = {
            "cohort": "TOSS_SAVED_TURNOVER_SAMPLE_NOT_AB",
            "basisDate": basis, "marketWide": False, "eligibleForPaperTrading": False,
            "sampleCount": len(ranked), "rosterCount": len(roster),
            "excludedDuplicateCount": sum(counts[key] > 1 for key in roster),
            "rows": [{"sampleRank": i, **obs} for i, obs in enumerate(ranked[:20], 1)],
        }
    return {"schemaVersion":1,"cohort":"TOSS_FALLBACK_READ_ONLY","tradeDate":trade_day,"basisDate":basis,
        "checkedAt":now.isoformat(),"state":"krx_canonical_preferred" if state=="KRX_CANONICAL_AVAILABLE" else "fallback_data_blocked",
        "canonicalKrxGate":state,"fallbackUsed":False,"fallbackObservationUsed":observations,
        "readOnly":True,"writesCanonicalLedger":False,"writesFallbackLedger":False,"providerCalls":0,"simulatedFills":None,
        "preopenWindowOpen":preopen,"requiredTradingSessions":21,"previousCalendarSessionsInclBasis":len(lane),
        "marketMetrics":market_metrics,"unclassifiedKRDatedRowsExcluded":generic,
        "armAdmitted":{a:False for a in ARMS},"symbolObservations":symbol_observations,
        "researchTurnoverSample":research_sample,"blockerCodes":reasons}

def read_ming_db(path,basis,lane):
    with sqlite3.connect(path.resolve(strict=True).as_uri()+"?mode=ro",uri=True,timeout=4) as db:
        db.execute("PRAGMA query_only=ON")
        db.row_factory=sqlite3.Row
        u=db.execute("SELECT market,stock_code,security_type,is_common_share,business_date,fetched_at,source FROM toss_stock_universe_cache WHERE business_date=? AND source='toss_openapi'",(basis,)).fetchall()
        marks=",".join("?" for _ in lane)
        b=db.execute(f"SELECT market,stock_code,business_date,fetched_at,source,open_price,high_price,low_price,close_price,volume,turnover,change_amount FROM stock_market_daily WHERE business_date IN ({marks}) AND source='toss_openapi'",tuple(lane)).fetchall()
        return [dict(x) for x in u],[dict(x) for x in b]

def parse_adjusted_top2_proof(receipt,basis,trade_day,now, *, expected_host=None):
    host=configured_evidence_host(expected_host)
    checked=as_time(receipt.get("checkedAt"))
    if (not host or receipt.get("host")!=host or receipt.get("purpose")!="TOSS_PRIORITY_ADJUSTED_CANDLES_OBSERVATION_ONLY"
        or receipt.get("marketOfficialKRX") is not False or receipt.get("executionAllowed") is not False
        or receipt.get("adjusted") is not True or receipt.get("available") is not True or receipt.get("http")!=200
        or receipt.get("basisDate")!=basis or not checked or checked.date().isoformat()!=trade_day or checked>now):
        return []
    symbols=receipt.get("symbols")
    if not isinstance(symbols,list) or not 1<=len(symbols)<=2 or receipt.get("symbolCount")!=len(symbols):
        return []
    out=[]
    seen=set()
    for item in symbols:
        if not isinstance(item,dict) or not valid_code(item.get("symbol")) or item["symbol"] in seen: return []
        seen.add(item["symbol"])
        matching=item.get("matching",[])
        if len(matching)!=1 or not isinstance(matching[0],dict): return []
        row=matching[0]
        day=as_time(row.get("timestamp"))
        if not day or day.date().isoformat()!=basis or row.get("currency")!="KRW": return []
        prices={}
        for k in ("openPrice","highPrice","lowPrice","closePrice","volume"):
            v=row.get(k)
            if not isinstance(v,str) or not v.isascii() or not v.isdigit() or not 1<=len(v)<=18 or not int(v)>0: return []
            prices[k]=int(v)
        if not prices["lowPrice"]<=min(prices["openPrice"],prices["closePrice"])<=max(prices["openPrice"],prices["closePrice"])<=prices["highPrice"]: return []
        out.append({"symbol":item["symbol"],"basisDate":basis,"cohort":"TOSS_ADJUSTED_CANDLES_OBSERVATION_ONLY",
                    "adjusted":True,"providerCandleDateMarker":day.isoformat(),"observedAt":checked.isoformat(),
                    **prices,"currency":"KRW","turnoverKrw":None,"verifiedOfficialClose":False,
                    "validForPaperFill":False})
    return out

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument("--calendar",type=Path,required=True)
    ap.add_argument("--official-status",type=Path,required=True)
    ap.add_argument("--db",type=Path,required=True)
    ap.add_argument("--adjusted-observation",type=Path)
    args=ap.parse_args()
    host=configured_evidence_host()
    if not host:
        ap.error("KR_AB_OPERATOR_HOST is required for saved evidence provenance")
    now=datetime.now(KST)
    day=now.date().isoformat()
    calendar=json.loads(args.calendar.read_text(encoding="utf-8-sig"))
    if "calendar" in calendar: calendar=calendar["calendar"]
    official=json.loads(args.official_status.read_text(encoding="utf-8-sig"))
    basis,_,lane=select_sessions(calendar,day)
    try:
        u,b=read_ming_db(args.db,basis,lane)
    except (OSError,sqlite3.Error):
        u,b=[],[]
        source_blocked=True
    else:
        source_blocked=False
    result=inspect_saved(calendar,official,day,now,u,b,expected_host=host)
    if source_blocked and result["state"]=="fallback_data_blocked":
        result["blockerCodes"].append("PERSISTED_TOSS_DB_UNAVAILABLE")
    adjusted_observations=[]
    if args.adjusted_observation and result["canonicalKrxGate"] in OBSERVABLE_FAILURES:
        try:
            adjusted_receipt=json.loads(args.adjusted_observation.read_text(encoding="utf-8-sig"))
            adjusted_observations=parse_adjusted_top2_proof(adjusted_receipt,basis,day,now,expected_host=host)
        except (OSError,ValueError,TypeError,AttributeError):
            pass
    result["adjustedCandleObservations"]=adjusted_observations
    result["fallbackObservationUsed"] = result["fallbackObservationUsed"] or bool(adjusted_observations)
    print(json.dumps(result,ensure_ascii=False,indent=2))

if __name__=="__main__": main()
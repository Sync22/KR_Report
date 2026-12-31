"""Independent saved-data-only receipt for the MING A/B health observer."""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import tempfile
from ming_toss_paper_fallback import KST, as_time, number, valid_code, inspect_saved, parse_adjusted_top2_proof, read_ming_db, select_sessions

ROOT = Path(r"__UNCONFIGURED_PAPER_ROOT__")
DB = Path(r"__UNCONFIGURED_DB__")
OUTPUT = ROOT / "research-receipts"

def read_candle_proof(day):
    path = ROOT / f"toss-top2-safe-observation-{day}.json"
    if path.resolve(strict=True) != path or path.stat().st_size > 256_000:
        raise ValueError("unexpected candle proof")
    return json.loads(path.read_text(encoding="utf-8-sig"))

def collect(status, calendar, admission, now, source_bytes=None):
    from ming_paper_ab_monitor_only import PHASES
    now = now.astimezone(KST)
    day, phase = now.date().isoformat(), status.get("phase")
    at = as_time(status.get("checkedAt"))
    expected_host = os.environ.get("KR_AB_OPERATOR_HOST")
    if not expected_host: return None
    if (status.get("schemaVersion") != 1 or status.get("host") != expected_host
        or status.get("state") != "HOLD_KRX_HTTP_401" or phase not in PHASES or status.get("date") != day
        or not at or at.date().isoformat() != day or at > now or status.get("readOnly") is not True
        or status.get("paperOnly") is not True or status.get("paperExecutionInvoked") is not False):
        return None
    recorded = status.get("knownKrxHttp401Markets")
    if recorded not in (["KOSPI"], ["KOSDAQ"], ["KOSPI", "KOSDAQ"]):
        return None
    if source_bytes is not None:
        try:
            if json.loads(source_bytes.decode("utf-8-sig")) != status:
                return None
        except (UnicodeError, ValueError):
            return None
    gate = admission.get("admission", {})
    if set(recorded).intersection(gate.get("validatedBasisMarkets",[])):
        return None
    checks = gate.get("krxBasisProvider", {})
    confirmed = []
    for market in ("KOSPI","KOSDAQ"):
        proof = checks.get(market,{})
        t = as_time(proof.get("checkedAt"))
        if (proof.get("status")=="REQUEST_FAILED" and proof.get("rowsVerified") is False
            and proof.get("httpStatus")==401 and t and t.date().isoformat()==day and t<=at):
            confirmed.append(market)
    if recorded != confirmed:
        return None
    basis, _, sessions = select_sessions(calendar, day)
    blockers = []
    try:
        if DB.resolve(strict=True) != DB:
            raise OSError("unexpected db location")
        u, bars = read_ming_db(DB, basis, sessions)
    except (OSError, sqlite3.Error):
        u, bars = [], []
        blockers.append("PERSISTED_TOSS_DB_UNAVAILABLE")
    result = inspect_saved(calendar, admission, day, now, u, bars)
    if result["canonicalKrxGate"] != "KRX_HTTP_401":
        return None
    if source_bytes is None:
        source_bytes=(json.dumps(status,ensure_ascii=False)+"\n").encode("utf-8")
    result.update({"sourceReceiptPhase":phase,"sourceCheckedAt":status["checkedAt"],
                   "sourceReceiptFilename":f"{day}__{phase}.json",
                   "sourceReceiptSha256":hashlib.sha256(source_bytes).hexdigest()})
    try:
        adjusted = parse_adjusted_top2_proof(read_candle_proof(day), basis, day, now)
    except (OSError, ValueError, TypeError, AttributeError):
        adjusted = []
    if not adjusted:
        blockers.append("SAVED_ADJUSTED_CANDLE_RECEIPT_MISSING_OR_INVALID")
    result["blockerCodes"].extend(blockers)
    result.update({"phase":phase,"canonicalObserverState":status["state"],
                   "adjustedCandleObservations":adjusted,
                   "fallbackObservationUsed":result["fallbackObservationUsed"] or bool(adjusted)})
    return result

def require_fields(value, fields):
    if not isinstance(value,dict) or set(value)!=set(fields.split()):
        raise ValueError("unknown or missing research receipt fields")

OBS_FIELDS = ("market symbol basisDate provider cohort commonStockRosterMatch closePriceKrw closeScope volume "
              "turnoverKrw changeAmountKrw missingOhlcFields savedPriceReceiptAt exact21SessionTurnoverCount "
              "exact21SessionFullBarCount validForPaperFill")

def research_quality(result):
    require_fields(result, "schemaVersion cohort tradeDate basisDate checkedAt state canonicalKrxGate fallbackUsed "
                   "fallbackObservationUsed readOnly writesCanonicalLedger writesFallbackLedger providerCalls simulatedFills "
                   "preopenWindowOpen requiredTradingSessions previousCalendarSessionsInclBasis marketMetrics "
                   "unclassifiedKRDatedRowsExcluded armAdmitted symbolObservations researchTurnoverSample blockerCodes "
                   "sourceReceiptPhase sourceCheckedAt sourceReceiptFilename sourceReceiptSha256 phase "
                   "canonicalObserverState adjustedCandleObservations")
    require_fields(result["marketMetrics"],"KOSPI KOSDAQ")
    roster_total=0
    for market in ("KOSPI","KOSDAQ"):
        m=result["marketMetrics"][market]
        require_fields(m,"tossUniverseRows tossCommonStockRoster datedDailyRows rosterMatchedRows "
                       "rosterMatchedClosePrices rosterMatchedCompleteOhlcvTurnover unmatchedCommonStocks "
                       "latestSavedPriceReceiptAt independentUniverseVerified providerFinalTimestampVerified")
        u,c,d,matched,cl,full,missing=(m[x] for x in ("tossUniverseRows","tossCommonStockRoster","datedDailyRows",
            "rosterMatchedRows","rosterMatchedClosePrices","rosterMatchedCompleteOhlcvTurnover","unmatchedCommonStocks"))
        if (any(type(x) is not int or x<0 for x in (u,c,d,matched,cl,full,missing))
            or not full<=cl<=matched<=min(c,d) or c>u or missing!=c-full):
            raise ValueError("incoherent market coverage")
        roster_total+=c
    if (result["armAdmitted"] != {"A":False,"B":False} or any(v is not False for v in result["armAdmitted"].values())
        or result["fallbackUsed"] is not False or result["readOnly"] is not True
        or result["writesCanonicalLedger"] is not False or result["writesFallbackLedger"] is not False
        or type(result["providerCalls"]) is not int or result["providerCalls"] != 0
        or result["simulatedFills"] is not None or type(result["fallbackObservationUsed"]) is not bool
        or not isinstance(result["blockerCodes"],list) or not result["blockerCodes"]
        or not all(isinstance(x,str) and x for x in result["blockerCodes"])
        or set(result["marketMetrics"]) != {"KOSPI","KOSDAQ"}):
        raise ValueError("invalid research-only safety fields")
    sample=result["researchTurnoverSample"]
    require_fields(sample,"cohort basisDate marketWide eligibleForPaperTrading sampleCount rosterCount excludedDuplicateCount rows")
    count, roster, excluded = (sample[k] for k in ("sampleCount","rosterCount","excludedDuplicateCount"))
    rows=sample["rows"]
    if (sample["cohort"]!="TOSS_SAVED_TURNOVER_SAMPLE_NOT_AB" or sample["basisDate"]!=result["basisDate"]
        or sample["eligibleForPaperTrading"] is not False or sample["marketWide"] is not False
        or any(type(x) is not int or x<0 for x in (count,roster,excluded)) or count>roster or excluded>roster or roster!=roster_total
        or not isinstance(rows,list) or len(rows)!=min(count,20)
        or (count and result["fallbackObservationUsed"] is not True)):
        raise ValueError("invalid ranked sample")
    keys=set()
    for i,row in enumerate(rows,1):
        require_fields(row,"sampleRank "+OBS_FIELDS)
        key=(row["market"],row["symbol"])
        if (key in keys or key[0] not in {"KOSPI","KOSDAQ"} or not valid_code(key[1])
            or row["basisDate"]!=result["basisDate"] or row["provider"]!="TOSS_OPENAPI"
            or row["cohort"]!="TOSS_FALLBACK_READ_ONLY" or row["validForPaperFill"] is not False
            or row["commonStockRosterMatch"] is not True or row["sampleRank"]!=i
            or not number(row["turnoverKrw"]) or row["turnoverKrw"]<0):
            raise ValueError("invalid ranked row")
        keys.add(key)
    adjusted=result["adjustedCandleObservations"]
    if not isinstance(adjusted,list) or len(adjusted)>2:
        raise ValueError("invalid adjusted observations")
    adjusted_symbols=set()
    for row in adjusted:
        require_fields(row,"symbol basisDate cohort adjusted providerCandleDateMarker observedAt openPrice highPrice lowPrice closePrice volume currency turnoverKrw verifiedOfficialClose validForPaperFill")
        if (row["symbol"] in adjusted_symbols or row["adjusted"] is not True or row["validForPaperFill"] is not False
            or row["verifiedOfficialClose"] is not False or row["turnoverKrw"] is not None
            or row["basisDate"]!=result["basisDate"] or not valid_code(row["symbol"])):
            raise ValueError("unsafe adjusted observation")
        adjusted_symbols.add(row["symbol"])
    if (any(m["independentUniverseVerified"] is not False or m["providerFinalTimestampVerified"] is not False
            for m in result["marketMetrics"].values()) or result["state"]!="fallback_data_blocked"
        or not isinstance(result["symbolObservations"],list)
        or any(x["validForPaperFill"] is not False for x in result["symbolObservations"])):
        raise ValueError("unsafe observation flags")
    for row in result["symbolObservations"]:
        require_fields(row,OBS_FIELDS)
        if not isinstance(row["missingOhlcFields"],list) or any(x not in ("open_price","high_price","low_price","close_price") for x in row["missingOhlcFields"]):
            raise ValueError("invalid missing OHLC")
    return (count,len(adjusted),"PERSISTED_TOSS_DB_UNAVAILABLE" not in result["blockerCodes"])

def publish_once(directory, result):
    quality=research_quality(result)
    directory.mkdir(exist_ok=True)
    stem = f'{result["tradeDate"]}__{result["phase"]}'
    same = ("schemaVersion","cohort","tradeDate","basisDate","phase","canonicalKrxGate","canonicalObserverState",
            "sourceReceiptPhase","sourceCheckedAt","sourceReceiptFilename","sourceReceiptSha256",
            "readOnly","providerCalls","fallbackUsed","writesCanonicalLedger","writesFallbackLedger","simulatedFills")
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=directory, delete=False) as f:
        scratch = Path(f.name)
    try:
        scratch.write_text(json.dumps(result,ensure_ascii=True)+"\n",encoding="utf-8")
        best=None
        for rev in range(100):
            dest=directory / (f"{stem}.json" if rev==0 else f"{stem}__r{rev}.json")
            if not dest.exists() and best is not None and best[0] >= quality:
                return best[1]
            try:
                scratch.rename(dest)  # MING Windows: atomically fails if the destination exists.
                return dest
            except FileExistsError:
                try:
                    earlier=json.loads(dest.read_text(encoding="utf-8-sig"))
                    at=as_time(earlier["checkedAt"])
                    if (all(k in earlier and earlier[k]==result[k] for k in same)
                        and at and as_time(result["sourceCheckedAt"]) <= at
                        and at.date().isoformat()==result["tradeDate"]):
                        old_quality=research_quality(earlier)
                        if best is None or old_quality>best[0]:
                            best=(old_quality,dest)
                except (OSError,ValueError,TypeError,KeyError):
                    pass
        raise OSError("research receipt revision budget exhausted")
    finally:
        scratch.unlink(missing_ok=True)

def saved_inputs(day, phase):
    from ab_recurring_projection import read_object
    settings, pin = os.environ.get("KR_AB_LEGACY_SETTINGS_PATH"), os.environ.get("KR_AB_LEGACY_SETTINGS_SHA256")
    if not settings or not pin or not ROOT.is_absolute() or ROOT.resolve()!=ROOT: raise ValueError("Unconfigured saved research authority")
    receipt_path = ROOT / "monitor" / f"{day}__{phase}.json"
    if receipt_path.resolve(strict=True)!=receipt_path or receipt_path.stat().st_size>256_000: raise ValueError("Invalid saved receipt location")
    raw=receipt_path.read_bytes()
    return (json.loads(raw.decode("utf-8-sig")),read_object(Path(settings),pin).get("calendar",{}),
            read_object(ROOT/"status.json"),raw)

def analyze_saved(phase, now):
    from ming_paper_ab_monitor_only import KST
    from ming_toss_paper_fallback import as_time
    now = now.astimezone(KST)
    day = now.date().isoformat()
    receipt, calendar, admission, raw = saved_inputs(day,phase)
    source_at = as_time(receipt.get("checkedAt"))
    expected_host=os.environ.get("KR_AB_OPERATOR_HOST")
    if not expected_host: raise ValueError("Unconfigured evidence host")
    if (receipt.get("schemaVersion")!=1 or receipt.get("host")!=expected_host or receipt.get("phase")!=phase
        or receipt.get("date")!=day or not source_at or source_at.date().isoformat()!=day or source_at>now
        or receipt.get("paperOnly") is not True or receipt.get("readOnly") is not True
        or receipt.get("paperExecutionInvoked") is not False
        or receipt.get("state")!="HOLD_KRX_HTTP_401"):
        raise ValueError("no valid same-day non-executing KRX 401 observer receipt")
    result = collect(receipt,calendar,admission,now,raw)
    if not result or result["canonicalKrxGate"]!="KRX_HTTP_401":
        raise ValueError("same-day 401 evidence no longer matches current status")
    return result

if __name__=="__main__":
    import argparse
    import socket
    from datetime import datetime
    from ming_paper_ab_monitor_only import KST, PHASES
    parser=argparse.ArgumentParser()
    parser.add_argument("phase", choices=PHASES)
    parser.add_argument("--write",action="store_true")
    args=parser.parse_args()
    host, root, db = (os.environ.get(k) for k in ("KR_AB_OPERATOR_HOST", "KR_AB_STATUS_ROOT", "KR_AB_SAVED_DB_PATH"))
    if not host or not root or not db: raise SystemExit(2)
    ROOT, DB = Path(root), Path(db)
    if not ROOT.is_absolute() or not DB.is_absolute() or ROOT.resolve()!=ROOT or DB.resolve()!=DB or not ROOT.is_dir() or not DB.is_file(): raise SystemExit(2)
    OUTPUT=ROOT/"research-receipts"
    result=analyze_saved(args.phase,datetime.now(KST))
    if args.write:
        saved=publish_once(OUTPUT,result)
        result=json.loads(saved.read_text(encoding="utf-8-sig"))
    print(json.dumps(result,ensure_ascii=True))

"""Connect the existing close owner to the independent read-only inspector.

No network or grant code. An observed price or a repaired projection is never a
canonical commit. Original event, status, authority, packet and live DB stay intact.
"""
from __future__ import annotations

from datetime import datetime, timezone, timedelta
from hashlib import sha256
from pathlib import Path
import json
import os
import re
import tempfile

from stock_monitor import late_close_observation as late

KST=timezone(timedelta(hours=9))
COUNTS=("originalCandidateCount","laterPriceObservations","candidateFlowPostCutoffOriginal",
        "candidateFlowUpdatedLater","postCutoffFlowUnresolved")


def _sha(raw):
    return sha256(raw).hexdigest().upper()


def _atomic(path,raw):
    with tempfile.NamedTemporaryFile(dir=path.parent,prefix=".attest-",delete=False) as stream:
        tmp=Path(stream.name)
        try:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        except BaseException:
            stream.close()
            tmp.unlink(missing_ok=True)
            raise
    try:
        os.replace(tmp,path)
        if late._read(path,65536)!=raw:
            raise ValueError("VERIFIED_STATE_READBACK_FAILED")
    finally:
        tmp.unlink(missing_ok=True)


def _publish(directory, row):
    raw=late._compact(row)
    body=directory/"verified-state.json"
    pin=directory/"verified-state.sha256"
    history=directory/"verified-history"
    if history.resolve()!=history:
        raise ValueError("UNSAFE_HISTORY")
    history.mkdir(mode=0o700,exist_ok=True)
    sha=sha256(raw).hexdigest()
    retained=history/(sha+".json")
    for path in (body,pin,retained):
        if os.path.lexists(path) and (path.is_symlink() or path.resolve()!=path or not path.is_file()):
            raise ValueError("UNSAFE_STATE_PATH")
    if body.exists():
        prior=late._read(body,65536)
        previous=late._parse(prior)
        if not isinstance(previous,dict) or previous.get("schema")!=2 or previous.get("date")!=row["date"]:
            raise ValueError("UNRECOGNIZED_STATE")
        if late._time(previous.get("checkedAt"),row["date"])>late._time(row["checkedAt"],row["date"]):
            raise ValueError("CLOCK_MOVED_BACKWARD")
        prior_hash=sha256(prior).hexdigest()
        if late._read(history/(prior_hash+".json"),65536)!=prior:
            raise ValueError("HISTORY_CONFLICT")
        if not pin.exists() or pin.read_bytes()!=prior_hash.encode("ascii"):
            # Refinish a torn pointer only against its sealed history and recomputed source identity.
            if {k:v for k,v in previous.items() if k!="checkedAt"}!={k:v for k,v in row.items() if k!="checkedAt"}:
                raise ValueError("INTERRUPTED_DIFFERENT_GENERATION")
            _atomic(pin,prior_hash.encode("ascii"))
            return previous
        if prior==raw or (row["state"]=="LATE_OBSERVATION" and previous.get("edition")==row.get("edition") and
                {k:v for k,v in previous.items() if k!="checkedAt"}=={k:v for k,v in row.items() if k!="checkedAt"}):
            return previous
    elif pin.exists():
        raise ValueError("ORPHAN_STATE_PIN")
    if not retained.exists():
        with retained.open("xb") as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
    if late._read(retained,65536)!=raw:
        raise ValueError("HISTORY_CONFLICT")
    _atomic(body,raw)
    _atomic(pin,sha.encode("ascii"))
    return row


def publish_state(data: Path, day: str, now: datetime, *, db_path: Path | None=None,
                  contract="UNKNOWN", followups: dict[str,Path] | None=None) -> dict:
    if not data.is_absolute() or data.resolve(strict=True)!=data or now.utcoffset() is None:
        raise ValueError("UNVERIFIED_ROOT_OR_CLOCK")
    local=now.astimezone(KST)
    if local.date().isoformat()!=day:
        raise ValueError("WRONG_INSPECTION_DAY")
    folder=data/"toss-final-close"/day
    status_path=folder/"status.json"
    raw=late._read(status_path,32768)
    status=late._parse(raw)
    if (not isinstance(status,dict) or status.get("schema")!=1 or status.get("date")!=day or
            not late._safe(status) or late._time(status["checkedAt"],day)>local or
            not re.fullmatch(r"attempt-0[1-3]\.json",str(status.get("packet")))):
        raise ValueError("UNVERIFIED_CLOSE_STATUS")
    path=folder/status["packet"]
    original=late._read(path)
    packet=late._parse(original)
    if not isinstance(packet,dict) or packet.get("date")!=day or _sha(original)!=status.get("packetSha256"):
        raise ValueError("UNVERIFIED_PACKET")
    symbols=packet.get("symbols")
    if not isinstance(symbols,list) or not all(isinstance(k,str) for k in symbols) or len(set(symbols))!=len(symbols):
        raise ValueError("UNVERIFIED_COHORT")
    row={"schema":2,"date":day,"checkedAt":local.isoformat(),"statusSha256":_sha(raw),
         "packetSha256":_sha(original),"ledgerSha256":None,"rosterSha256":None,
         "complete":False,"canonicalStored":False,"formalProof":False,"fillEligible":False,
         "providerCalls":0,"orders":0,"state":"UNVERIFIED","missingDomains":["source_validation"],
         **dict.fromkeys(COUNTS,0)}
    row["originalCandidateCount"]=row["postCutoffFlowUnresolved"]=len(symbols)
    if (status.get("state")=="HOLD" and status.get("terminal") is True and
            status.get("formalProof") is False and status.get("canonicalStored") is False):
        for follow in (followups or {}).values():
            parsed=late._parse(late._read(follow))
            if not isinstance(parsed,dict) or late._time(parsed.get("fetched_at"),day)>local:
                raise ValueError("FUTURE_FOLLOWUP")
        receipt_root=folder/"receipts"
        if receipt_root.resolve()!=receipt_root:
            raise ValueError("UNSAFE_RECEIPT_ROOT")
        paths=sorted(receipt_root.glob("attempt-*/receipt-*.json")) if receipt_root.is_dir() else []
        summary=late.import_late_close_observation(session_date=day,packet_path=path,status_path=status_path,
            receipt_paths=paths,followup_paths=followups,source_contract=contract,output_root=data/late.OUTPUT_NAME)
        if summary["inputs"]["status"]!=row["statusSha256"] or summary["inputs"]["packet"]!=row["packetSha256"]:
            raise ValueError("OBSERVATION_DRIFT")
        row.update(state="LATE_OBSERVATION",edition=summary["edition"],factCount=summary["factCount"],
                   databaseSha256=summary["databaseSha256"],summarySha256=_sha(late._compact(summary)),
                   missingDomains=["formal_proof"],**{k:summary[k] for k in COUNTS})
    elif status.get("formalProof") is True and db_path:
        if db_path.parent!=data or str(db_path).startswith(("\\\\","//")):
            raise ValueError("LOCAL_CANONICAL_DATABASE_ONLY")
        from stock_monitor.final_ledger_recovery import reconcile
        check=reconcile(db_path,local.date())
        coverage=status.get("coverage",{})
        if not isinstance(coverage,dict):
            raise ValueError("INVALID_COVERAGE")
        if (check.get("state") in ("VERIFIED_ORIGINAL","RECOVERED_COPY") and
                check["ledgerSha256"]==coverage.get("ledger_sha256") and
                coverage.get("packet_sha256")==row["packetSha256"] and
                coverage.get("roster_sha256")==status.get("rosterSha256")):
            row.update(ledgerSha256=check["ledgerSha256"],rosterSha256=status["rosterSha256"])
            if check["state"]=="RECOVERED_COPY":
                row.update(state="RECOVERED_COPY",missingDomains=check["restoredDomains"],
                           databaseSha256=check["databaseSha256"])
            elif (status.get("state")=="COMPLETED" and status.get("canonicalStored") is True and
                    coverage.get("complete") is True and coverage.get("formal_proof") is True and
                    not coverage.get("missing_domains") and packet.get("state")=="COLLECTED" and packet.get("errors")=={}):
                row.update(state="VERIFIED_ORIGINAL",canonicalStored=True,formalProof=True,complete=True,
                           candidateFlowPostCutoffOriginal=len(symbols),postCutoffFlowUnresolved=0,missingDomains=[])
    if raw!=late._read(status_path,32768) or original!=late._read(path):
        raise ValueError("CHANGED_DURING_INSPECTION")
    return _publish(folder,row)

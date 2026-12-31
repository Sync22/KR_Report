"""Read-only MING admission checks. Only the private, immutable slot receipt may be written."""
from __future__ import annotations

import argparse
import ctypes
from datetime import datetime, timedelta
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import socket
import sys

from stock_monitor import paper_ming as ming
from stock_monitor.paper_forward_capture import _archive_bytes, _market_endpoint, read_verified_alternate
from stock_monitor.paper_forward_source import MARKETS, _calendar, validate_market_roster
from stock_monitor.paper_ledger import KST, _date, _timestamp

# Same bounded regular sessions as the reviewed December watchlist and policy launcher.
BASIS = {"2026-12-23":"2026-12-22", "2026-12-24":"2026-12-23", "2026-12-28":"2026-12-24",
         "2026-12-29":"2026-12-28", "2026-12-30":"2026-12-29"}
SLOTS = {"08:45": "morning", "08:52": "morning", "09:05": "morning-watchdog"}
FOLDER = "formal-admission-observer"
PROJECT = Path(r"__UNCONFIGURED_PROJECT_ROOT__")
LOCAL = Path(r"__UNCONFIGURED_LOCALAPPDATA__")
SCHEMA = "KR_REPORT_FORMAL_ADMISSION"
REASONS = {"SETTINGS_MISSING", "SETTINGS_PIN_REQUIRED", "SETTINGS_PIN_MISMATCH", "ARCHIVED_POLICY_MISSING",
           "FORMAL_POLICY_UNVERIFIED", "SESSION_UNVERIFIED", "ARCHIVE_GAPS", "ROSTER_UNVERIFIED",
           "KIND_UNVERIFIED", "OWNER_RECHECK_REQUIRED", "PRIOR_INVALID", "PRIOR_MISSING"}
INVALID = (OSError, ValueError, TypeError, KeyError, AttributeError, OverflowError, EOFError, RecursionError)
BASIS_CHECKS = {"OWNER_APPROVAL","APR_PAUSED","DESK_DISABLED","RAW_21_SESSIONS","ORDINARY_ROSTER","KIND_ELIGIBILITY"}
EMPTY_INPUTS = {"policy":"UNVERIFIED","settings_sha256":None,"verified_sessions":None,"basis_source":None,
                "gaps":None,"ordinary_roster":"UNVERIFIED","kind":"UNVERIFIED"}
RECEIPT_KEYS = {"schema","version","mode","host","account","date","basis","phase","slot","start","end",
                "status","reason","session_verified","missing_requirements","inputs","execution_invoked",
                "provider_calls","ledger_writes","real_orders","arms","fills","prior","digest"}


def identity_ok(host, account, local):
    return host.upper() == "UNCONFIGURED_OPERATOR" and account.upper() == "UNCONFIGURED_OPERATOR" and local == LOCAL


def _local_root():
    if (os.name != "nt" or socket.gethostname().upper() != "UNCONFIGURED_OPERATOR" or os.getenv("STOCK_MONITOR_TEST_WORKSPACE")
            or Path(__file__).resolve() != PROJECT/"src"/"stock_monitor"/"paper_admission.py"
            or Path(sys.executable).absolute() != PROJECT/".venv"/"Scripts"/"python.exe"):
        raise ValueError("WRONG_HOST_OR_PATH")
    user, size = ctypes.create_unicode_buffer(257), ctypes.c_ulong(257)
    local = Path(os.environ["LOCALAPPDATA"])
    if (not ctypes.WinDLL("advapi32").GetUserNameW(user, ctypes.byref(size))
            or not identity_ok(socket.gethostname(), user.value, local)):
        raise ValueError("WRONG_ACCOUNT")
    root = local/"StockMonitor"/"PaperForward-Operator"
    if root.resolve(strict=True) != root or not root.is_dir():
        raise ValueError("INVALID_OBSERVER_ROOT")
    return root


def _read(path):
    if path.resolve(strict=True) != path or not path.is_file() or path.stat().st_size > 1024*1024:
        raise ValueError("Invalid evidence path")
    data = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(data, dict):
        raise ValueError("Invalid evidence type")
    return data


def _window(day, slot, at):
    if day not in BASIS or slot not in SLOTS or at.utcoffset() is None:
        return False
    start = _timestamp(f"{day}T{slot}:00+09:00")
    return start <= at < start + timedelta(minutes=1)


def _regular(calendar, day):
    rows = calendar["sessions"]
    dates = [_date(item["date"]).isoformat() for item in rows]
    if dates != sorted(set(dates)) or day not in dates or dates.index(day) == 0:
        return False
    index = dates.index(day)
    closures = calendar.get("closed_dates", [])
    if (not isinstance(closures,list) or day in closures or BASIS[day] in closures or dates[index-1] != BASIS[day]):
        return False
    for entry in rows[index-1:index+1]:
        for name, at in (("open_at","09:00"),("close_at","15:30")):
            if _timestamp(entry[name]) != _timestamp(f'{entry["date"]}T{at}:00+09:00'):
                return False
    return True


def _source(state, settings, session, market, now):
    day = session["date"]
    ref = ming._history_reference(state,settings,session,market)
    if ref is not None and ref[2] != "ALTERNATE_ARCHIVED":
        source, pin, origin = ref
        raw = ming._pinned(source,pin)
    else:
        pin = settings.get("alternates",{}).get(day,{}).get(market)
        if not pin:
            raise ValueError("No approved daily source")
        path = state/"inputs"/day/market/"manifest.json"
        if path.resolve(strict=True) != path:
            raise ValueError("Redirected alternate")
        _, raw = read_verified_alternate(path,pin,market=market,session=session,now=now)
        if ref is not None and ming._pinned(ref[0], ref[1]) != raw:
            raise ValueError("Alternate archive changed")
        origin = "APPROVED_KRX_ALTERNATE"
    data = _archive_bytes(raw, _market_endpoint(market), market, _date(day))
    if not _timestamp(session["close_at"]) <= _timestamp(data["requested_at"]) <= _timestamp(data["received_at"]) <= now:
        raise ValueError("Archive clock mismatch")
    return {row["ISU_CD"] for row in data["rows"]}, origin, sha256(raw).hexdigest()


def _kind(state, day, now, hashes):
    proof = _read(state/"evidence"/f"{day}.json")
    earliest, opened = (_timestamp(f"{day}T{v}:00+09:00") for v in ("08:45","09:00"))
    seen = _timestamp(proof["checked_at"])
    notices = proof["notices"]
    lanes = notices["sources"]
    if (proof["date"] != day or proof["basis_day"] != BASIS[day] or proof["basis_hashes"] != hashes
            or proof["generated_from"] != "KRX_DAILY_ARCHIVE" or proof["notice_evidence_version"] != 1
            or not earliest <= seen < opened or seen > now or proof["unresolved"] != {} or proof["market_errors"]
            or set(lanes) != ming.KIND_LANES or set(proof["pools"]) != {"A","B"}):
        return False
    for row in lanes.values():
        if row["status"] != "VERIFIED_COMPLETE" or not earliest <= _timestamp(row["as_of"]) <= seen:
            return False
    codes = set(proof["pools"]["A"]) | set(proof["pools"]["B"])
    return bool(codes) and set(proof["eligibility"]) == codes and all(
        row["status"] in {"CLEAR","BLOCKED"} and isinstance(row["reference"], str) and row["reference"].strip()
        for row in proof["eligibility"].values()
    )


def _review(root, day, now, pin, inputs, missing):
    state = root/"formal"
    path = state/"settings.json"
    if not path.is_file():
        missing.update(("SETTINGS_FILE","APPROVED_SETTINGS_PIN","ARCHIVED_POLICY"))
        return "SETTINGS_MISSING"
    if not pin:
        missing.add("APPROVED_SETTINGS_PIN")
        return "SETTINGS_PIN_REQUIRED"
    try:
        raw = ming._pinned(path,pin)
    except INVALID:
        missing.add("APPROVED_SETTINGS_PIN")
        return "SETTINGS_PIN_MISMATCH"
    policy = state/"policies"/(pin.lower()+".json")
    if not policy.is_file():
        missing.add("ARCHIVED_POLICY")
        return "ARCHIVED_POLICY_MISSING"
    try:
        if ming._pinned(policy,pin) != raw:
            raise ValueError("Policy differs")
        actual, settings = ming._settings(pin)
        if actual != state or day not in settings["approved_dates"] or not _regular(settings["calendar"],day):
            raise ValueError("Policy scope mismatch")
        _, sessions, index = _calendar(settings["calendar"], day)
    except INVALID:
        missing.add("PINNED_MING_POLICY")
        return "FORMAL_POLICY_UNVERIFIED"

    inputs["policy"] = "PINNED_DECLARATION_ONLY"
    inputs["settings_sha256"] = pin.lower()
    # No task/APR introspection here. A settings declaration cannot prove a live handover.
    inputs["gaps"] = {market:[] for market in MARKETS}
    inputs["basis_source"] = dict.fromkeys(MARKETS)
    basis_codes, hashes = {}, {}
    for market in MARKETS:
        previous = set()
        for session in sessions[index-21:index]:
            try:
                codes, origin, digest = _source(state,settings,session,market,now)
                validate_market_roster(previous,codes)
            except INVALID:
                inputs["gaps"][market].append(session["date"])
                continue
            previous = codes
            if session["date"] == BASIS[day]:
                basis_codes[market], hashes[market] = codes, digest
                inputs["basis_source"][market] = origin
    inputs["verified_sessions"] = {k:21-len(v) for k,v in inputs["gaps"].items()}
    if len(basis_codes) == 2:
        try:
            ming._ordinary(state,settings,sessions[index-1],now,verified_codes=basis_codes)
            inputs["ordinary_roster"] = "VERIFIED"
            missing.remove("ORDINARY_ROSTER")
        except INVALID:
            pass
    if any(inputs["gaps"].values()):
        return "ARCHIVE_GAPS"
    missing.remove("RAW_21_SESSIONS")
    if "ORDINARY_ROSTER" in missing:
        return "ROSTER_UNVERIFIED"
    try:
        if _kind(state,day,now,hashes):
            inputs["kind"] = "PRIOR_RECORD_CHECKED"
            missing.remove("KIND_ELIGIBILITY")
            return "OWNER_RECHECK_REQUIRED"
    except INVALID:
        pass
    return "KIND_UNVERIFIED"


def checksum(data):
    return sha256(ming._json({k:v for k,v in data.items() if k!="digest"})).hexdigest()


def _path(root, day, slot):
    return root/FOLDER/f"{day}__{slot.replace(':','')}.json"


def _evidence_matches(data):
    info, reason = data["inputs"], data["reason"]
    requirements = data["missing_requirements"]
    if set(info)!=set(EMPTY_INPUTS) or requirements!=sorted(set(requirements)):
        return False
    missing = set(requirements)
    if not {"OWNER_APPROVAL","DESK_DISABLED","APR_PAUSED"} <= missing:
        return False
    prior = data["prior"]
    if prior:
        failures = {s:v["state"] for s,v in prior.items() if v["state"]!="RECORDED_HOLD"}
        expected = {"PRIOR_"+s.replace(":","")+"_"+state for s,state in failures.items()}
        if expected != {s for s in missing if s.startswith("PRIOR_")}:
            return False
        if failures:
            if reason != ("PRIOR_INVALID" if "INVALID" in failures.values() else "PRIOR_MISSING"):
                return False
            reason = None
    if info["policy"]=="UNVERIFIED":
        blockers = {"SETTINGS_MISSING":{"SETTINGS_FILE","APPROVED_SETTINGS_PIN","ARCHIVED_POLICY"},
                    "SETTINGS_PIN_REQUIRED":{"APPROVED_SETTINGS_PIN"},
                    "SETTINGS_PIN_MISMATCH":{"APPROVED_SETTINGS_PIN"},
                    "ARCHIVED_POLICY_MISSING":{"ARCHIVED_POLICY"},
                    "FORMAL_POLICY_UNVERIFIED":{"PINNED_MING_POLICY"},"SESSION_UNVERIFIED":{"SESSION_CALENDAR"}}
        actual = {s for s in missing if not s.startswith("PRIOR_")}
        return (info==EMPTY_INPUTS and (reason is None or
                reason in blockers and actual==BASIS_CHECKS|blockers[reason])
                and data["session_verified"]==("SESSION_CALENDAR" not in missing))
    if (info["policy"]!="PINNED_DECLARATION_ONLY" or not data["session_verified"]
            or not re.fullmatch("[a-f0-9]{64}",info["settings_sha256"])
            or info["ordinary_roster"] not in {"VERIFIED","UNVERIFIED"}
            or info["kind"] not in {"PRIOR_RECORD_CHECKED","UNVERIFIED"}
            or any(set(info[key])!=set(MARKETS) for key in ("gaps","verified_sessions","basis_source"))):
        return False
    for market in MARKETS:
        gaps, count = info["gaps"][market], info["verified_sessions"][market]
        if (type(count) is not int or not 0<=count<=21 or gaps!=sorted(set(gaps)) or len(gaps)+count!=21
                or any(_date(s)>_date(data["basis"]) for s in gaps)
                or info["basis_source"][market] not in (None,"PINNED_KRX_HISTORY","CAPTURED","APPROVED_KRX_ALTERNATE")
                or (info["basis_source"][market] is None)!=(data["basis"] in gaps)):
            return False
    gaps = any(info["gaps"].values())
    roster = info["ordinary_roster"]=="VERIFIED"
    kind = info["kind"]=="PRIOR_RECORD_CHECKED"
    expected = ("ARCHIVE_GAPS" if gaps else "ROSTER_UNVERIFIED" if not roster
                else "KIND_UNVERIFIED" if not kind else "OWNER_RECHECK_REQUIRED")
    return (reason in (None,expected) and (not kind or roster and not gaps)
            and gaps==("RAW_21_SESSIONS" in missing)
            and roster==("ORDINARY_ROSTER" not in missing) and kind==("KIND_ELIGIBILITY" not in missing))


def _validate(root, data, day, slot):
    if set(data)!=RECEIPT_KEYS:
        raise ValueError("Invalid receipt fields")
    start, end = _timestamp(data["start"]), _timestamp(data["end"])
    if (data.get("schema") != SCHEMA or type(data["version"]) is not int or data["version"] != 1
            or data["mode"] != "AdmissionOnly" or data["host"] != "UNCONFIGURED_OPERATOR" or data["account"] != "UNCONFIGURED_OPERATOR"
            or data["date"] != day or data["basis"] != BASIS[day] or data["slot"] != slot
            or data["phase"] != SLOTS[slot] or not _window(day,slot,start) or not _window(day,slot,end) or end < start
            or data["start"] != start.isoformat() or data["end"] != end.isoformat()
            or data["status"] != "HOLD" or data["reason"] not in REASONS
            or data["execution_invoked"] is not False or data["real_orders"] is not False
            or any(type(data[k]) is not int or data[k] != 0 for k in ("provider_calls","ledger_writes"))
            or data["arms"] is not None or data["fills"] is not None or data["digest"] != checksum(data)
            or type(data["session_verified"]) is not bool or not isinstance(data["missing_requirements"],list)
            or not isinstance(data["inputs"],dict) or not isinstance(data["prior"],dict)
            or slot != "09:05" and (data["prior"] or data["reason"].startswith("PRIOR_"))
            or slot == "09:05" and data["prior"] != {s:_prior(root,day,s) for s in ("08:45","08:52")}
            or not _evidence_matches(data)):
        raise ValueError("Invalid admission receipt")
    return data


def _prior(root, day, slot):
    path = _path(root,day,slot)
    try:
        value = _validate(root,_read(path),day,slot)
        return {"state":"RECORDED_HOLD", "reason":value["reason"], "digest":value["digest"]}
    except FileNotFoundError:
        return {"state":"MISSING"}
    except INVALID:
        return {"state":"INVALID"}


def observe(phase, slot, pin=None, *, clock=lambda:datetime.now(KST)):
    root = _local_root()
    start = ming._now(clock)
    day = start.date().isoformat()
    if not _window(day,slot,start) or SLOTS[slot] != phase:
        raise ValueError("OUTSIDE_ADMISSION_SLOT")
    output = _path(root,day,slot)
    if output.resolve() != output:
        raise ValueError("Unexpected admission path")
    if output.exists():
        return _validate(root,_read(output),day,slot)
    inputs = EMPTY_INPUTS.copy()
    missing = set(BASIS_CHECKS)
    try:
        session_ok = _regular(_read(root/"paper-calendar.json")["calendar"],day)
    except INVALID:
        session_ok = False
    if not session_ok:
        missing.add("SESSION_CALENDAR")
        reason = "SESSION_UNVERIFIED"
    else:
        reason = _review(root,day,start,pin,inputs,missing)
    prior = {}
    if slot == "09:05":
        prior = {s:_prior(root,day,s) for s in ("08:45","08:52")}
        for key, result in prior.items():
            if result["state"] != "RECORDED_HOLD":
                missing.add("PRIOR_"+key.replace(":","")+"_"+result["state"])
        if any(item["state"]=="INVALID" for item in prior.values()):
            reason = "PRIOR_INVALID"
        elif any(item["state"]=="MISSING" for item in prior.values()):
            reason = "PRIOR_MISSING"
    end = ming._now(clock)
    if not _window(day,slot,end) or end < start:
        raise ValueError("ADMISSION_WINDOW_EXPIRED")
    record = {"schema":SCHEMA, "version":1, "mode":"AdmissionOnly", "host":"UNCONFIGURED_OPERATOR", "account":"UNCONFIGURED_OPERATOR",
              "date":day, "basis":BASIS[day], "phase":phase, "slot":slot,
              "start":start.isoformat(), "end":end.isoformat(), "status":"HOLD","reason":reason,
              "session_verified":session_ok, "missing_requirements":sorted(missing), "inputs":inputs,
              "execution_invoked":False, "provider_calls":0, "ledger_writes":0, "real_orders":False,
              "arms":None, "fills":None, "prior":prior}
    record["digest"] = checksum(record)
    try:
        ming._publish(output,ming._json(record))
    except (FileExistsError, ValueError):
        if not output.is_file():
            raise
    return _validate(root,_read(output),day,slot)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--phase",choices=set(SLOTS.values()),required=True)
    parser.add_argument("--slot",choices=tuple(SLOTS),required=True)
    parser.add_argument("--settings-sha256")
    args = parser.parse_args()
    try:
        receipt = observe(args.phase,args.slot,args.settings_sha256)
    except INVALID:
        print(json.dumps({"status":"ADMISSION_REJECTED","execution_invoked":False}))
        return 4
    print(json.dumps(receipt,ensure_ascii=True))
    return 3


if __name__ == "__main__":
    raise SystemExit(main())

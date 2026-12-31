"""MING pre-open DATE-only rollover of the exact previously approved KRX watchlist."""
import ctypes
from datetime import datetime, time, timedelta, timezone
import json
import os
from pathlib import Path
import re
import socket
import stat
import sys
from uuid import uuid4
from session_authority import current_plan,at,PROOF_DIR,verified

KST = timezone(timedelta(hours=9))
# Exact ordinary KRX sessions in the validated December calendar, never inferred by weekday:
# https://kind.krx.co.kr/external/2026/12/17/000119/20261216003059/99303.htm
SESSIONS = ("2026-12-18", "2026-12-21", "2026-12-22", "2026-12-23",
            "2026-12-24", "2026-12-28", "2026-12-29", "2026-12-30")
ACTIVATE = frozenset(SESSIONS[3:])
START, END = time(8, 35), time(8, 45)
SYMBOLS = []  # No public operational watchlist.
WATCH = "shadow-watchlist.json"
SLOT = "shadow-ws-slot.json"
STATUS = "shadow-ws-status.json"
HOLD = "shadow-ws-unverified-close.hold"
ACTIVE = "shadow-ws-attempt.active"
DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")
QUIET = frozenset({"out_of_window", "outside_window", "watchlist_required", "awaiting_account_inventory",
                   "inactive_window_or_watchlist"})

def protected_path(path):
    st = path.lstat()
    if path.is_symlink() or getattr(st, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise ValueError("REPARSE_POINT")
    return st

def unique(pairs):
    result = {}
    for k, v in pairs:
        if k in result:
            raise ValueError("DUPLICATE_PROPERTY")
        result[k] = v
    return result

def load(path):
    s = protected_path(path)
    if not stat.S_ISREG(s.st_mode) or s.st_size > 8192:
        raise ValueError("INVALID_EVIDENCE_FILE")
    raw = path.read_bytes()
    if len(raw) > 8192:
        raise ValueError("INVALID_EVIDENCE_FILE")
    data = json.loads(raw.decode("utf-8-sig"), object_pairs_hook=unique)
    if not isinstance(data, dict):
        raise ValueError("INVALID_EVIDENCE_FILE")
    return raw, data

def conflict(root, today):
    if os.path.lexists(root / ACTIVE):
        return "LOCAL_ATTEMPT_ACTIVE"
    if os.path.lexists(root / ("shadow-ws-owner-" + today + ".json")):
        return "CURRENT_OWNER"
    try:
        _, slot = load(root / SLOT)
    except FileNotFoundError:
        slot = None
    if slot is not None:
        day = slot.get("session")
        if not isinstance(day, str) or not DAY.fullmatch(day):
            return "INVALID_SLOT"
        if day >= today:
            return "CURRENT_OR_FUTURE_SLOT"
    if os.path.lexists(root / HOLD):
        return "WS_ACTIVE_OR_CONFLICT"
    try:
        _, status = load(root / STATUS)
    except FileNotFoundError:
        return None
    day = status.get("session")
    subscriptions = status.get("subscriptions")
    gen = status.get("generation")
    if not isinstance(day, str) or not DAY.fullmatch(day) or type(subscriptions) is not int:
        return "INVALID_WS_STATUS"
    if day > today or subscriptions != 0 or gen is not None:
        return "WS_ACTIVE_OR_CONFLICT"
    if day == today and (status.get("reason") not in QUIET or status.get("lastPublishedAt") is not None):
        return "WS_ACTIVE_OR_CONFLICT"
    return None

def stamp(value):
    at=datetime.fromisoformat(value)
    if at.utcoffset() is None:
        raise ValueError("MISSING_OFFSET")
    return at.astimezone(KST)

def local_end(root, now, expected_old=None):
    """Only permits rolling a date. Retain the WS lock and the original 1006."""
    today=now.date().isoformat()
    try:
        hold, marker=load(root/HOLD)
        old, attempt, pid=marker["session"],marker["attemptId"],marker["pid"]
        if (not isinstance(old,str) or not DAY.fullmatch(old) or old>=today or (expected_old is not None and old!=expected_old) or type(pid) is not int or pid<=0 or
                not re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}",attempt)):
            return False
        owner=root/("shadow-ws-owner-"+old+".json")
        if load(owner)[0]!=hold or not os.path.samefile(root/HOLD,owner):
            return False
        _, terminal=load(root/("shadow-ws-terminal-"+attempt+".json"))
        opened,closed=stamp(marker["startedAt"]),stamp(terminal["checkedAt"])
        if not (opened.date().isoformat()==old==closed.date().isoformat() and opened<=closed<now and
                terminal["stage"]=="close" and terminal["session"]==old and terminal["ownerPid"]==pid and
                terminal["generation"]==terminal["attemptId"]==attempt and terminal["closeCode"]==1006 and
                terminal["opened"] is True and terminal["verifiedClose"] is False and terminal["refused"] is False and
                terminal["localSocketClosed"] is True and terminal["ownerMatched"] is True):
            return False
        _, p=load(root/"shadow-ws-owner-policy.json")
        if not (p["session"] in (old,today) and p["enabled"] is True and p["owner"]==p["host"]=="UNCONFIGURED_OPERATOR" and
                p["authority"]=="operator-ming-exclusive" and p["operatorStop"] is False and p["knownConflict"] is False):
            return False
        _, live=load(root/STATUS)
        return (live["session"]==today and live["reason"]=="unverified_socket_close_hold" and
                type(live["pid"]) is int and live["pid"]==pid and type(live["subscriptions"]) is int and
                re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}",terminal["ownerRun"]) and
                live["ownerRun"]==terminal["ownerRun"] and
                live["subscriptions"]==0 and live["generation"] is None and live["lastPublishedAt"] is None and
                timedelta(0)<=now-stamp(live["checkedAt"])<=timedelta(seconds=40) and
                not os.path.lexists(root/ACTIVE) and not os.path.lexists(root/("shadow-ws-owner-"+today+".json")))
    except (OSError,TypeError,ValueError,KeyError,OverflowError):
        return False

def date_conflict(root,now,old):
    reason=conflict(root,now.date().isoformat())
    if reason=="WS_ACTIVE_OR_CONFLICT" and local_end(root,now,old):
        return None
    return reason

def replace_win(dst, source, backup):
    f = ctypes.WinDLL("kernel32", use_last_error=True).ReplaceFileW
    f.argtypes = [ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_wchar_p,
                  ctypes.c_uint32, ctypes.c_void_p, ctypes.c_void_p]
    f.restype = ctypes.c_int
    # Protect existing destination attributes/ACL rather than ignoring merging failures.
    if not f(str(dst), str(source), str(backup), 0, None, None):
        raise ctypes.WinError(ctypes.get_last_error())

def apply(root, now, replace=replace_win, *, proof=None):
    now = now.astimezone(KST)
    today = now.date().isoformat()
    if proof is None:
        if today not in ACTIVATE or now.weekday() >= 5:
            return "NOT_APPROVED_SESSION", None
        inside=START <= now.time() <= END
    else:
        if proof.get("session")!=today or proof.get("state")!="VERIFIED_TRADING_DAY":
            return "NOT_APPROVED_SESSION",None
        opened=at(proof["openAt"])
        inside=opened-timedelta(minutes=25)<=now<=opened-timedelta(minutes=15)
    if not inside:
        return "OUTSIDE_PREOPEN_WINDOW",None
    protected_path(root)
    watch = root / WATCH
    raw, approved = load(watch)
    old = approved.get("session")
    known=old in SESSIONS or old==today
    if proof and isinstance(old,str) and DAY.fullmatch(old) and old<today:
        known=known or old==proof["previousTradingDay"]
        if not known:
            try:known=verified(PROOF_DIR/(old+".json"),old)["state"]=="VERIFIED_TRADING_DAY"
            except (OSError,ValueError):known=False
    if (not known or old > today or approved.get("enabled") is not True
            or set(approved) != {"enabled", "session", "symbols"}
            or approved.get("symbols") != SYMBOLS):
        return "MANUAL_OR_INVALID_WATCHLIST_PRESERVED", None
    if old == today:
        return "CURRENT_DAY_ENTRY_PRESERVED", None
    stop = date_conflict(root,now,old)
    if stop:
        return stop, None
    # Replace the sole literal JSON value, retaining every other original byte/order.
    pattern = re.compile(rb'("session"\s*:\s*")' + old.encode("ascii") + rb'(")')
    fresh, n = pattern.subn(lambda m: m[1] + today.encode("ascii") + m[2], raw)
    if n != 1 or json.loads(fresh.decode("utf-8-sig")) != dict(approved, session=today):
        return "UNSAFE_REWRITE_SKIPPED", None
    ident = uuid4().hex
    tmp = root / (".watchdate-" + ident + ".tmp")
    backup = root / (f"shadow-watchlist.before-date-rollover-{today}-{ident}.backup")
    try:
        with tmp.open("xb") as out:
            out.write(fresh)
            out.flush()
            os.fsync(out.fileno())
        stop = date_conflict(root,now,old)
        if stop:
            return stop, None
        if load(watch)[0] != raw:
            return "WATCHLIST_CHANGED_DURING_ROLLOVER", None
        replace(watch, tmp, backup)
        if load(watch)[0] != fresh or load(backup)[0] != raw:
            raise RuntimeError("ROLLOVER_VERIFICATION_FAILED")
        return "DATE_ROLLED", backup.name
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass

def publish(receipt, result):
    tmp = receipt.with_suffix("." + uuid4().hex + ".tmp")
    try:
        with tmp.open("x", encoding="utf-8") as out:
            json.dump(result, out, separators=(",", ":"))
            out.flush()
            os.fsync(out.fileno())
        if os.path.lexists(receipt):
            protected_path(receipt)
            replace_win(receipt, tmp, tmp.with_suffix(".attempt"))
        else:
            tmp.rename(receipt)
    finally:
        tmp.unlink(missing_ok=True)

def run(root, now, receipt, *, proof=None):
    try:
        state, backup = apply(root, now, proof=proof)
    except (OSError, ValueError, RuntimeError) as exc:
        state, backup = "ROLLOVER_BLOCKED_" + type(exc).__name__.upper(), None
    result = {"host":"UNCONFIGURED_OPERATOR","checkedAt":now.isoformat(),"state":state,
              "session":now.date().isoformat(),"backup":backup,"symbolsEdited":False,
              "tokenIssued":False,"ordersInvoked":False,"wsOpenAuthorized":False}
    if os.path.lexists(root/HOLD):
        result["wsCloseVerified"]=False
        result["wsDisposition"]=("LOCAL_CLOSE_ONLY_HOLD_RETAINED" if state=="DATE_ROLLED" and local_end(root,now)
                                  else "PRIOR_DISPOSAL_UNVERIFIED")
    if receipt is not None:
        publish(receipt, result)
    if sys.stdout is not None:
        print(json.dumps(result,separators=(",", ":")))
    return 0 if state in {"DATE_ROLLED", "CURRENT_DAY_ENTRY_PRESERVED"} else 3

def main():
    if not SYMBOLS: raise ValueError("PUBLIC_UNARMED_WATCHLIST")
    if socket.gethostname().upper() != "UNCONFIGURED_OPERATOR" or os.name != "nt" or len(sys.argv) != 1:
        return 4
    root = Path(os.environ["LOCALAPPDATA"]) / "StockMonitor" / "PaperRelay"
    now = datetime.now(KST)
    day = now.date().isoformat()
    try:proof=current_plan(now)
    except (OSError,ValueError):return 3
    if proof is None:return 0
    opened=at(proof["openAt"])
    if not opened-timedelta(minutes=25)<=now<=opened-timedelta(minutes=15):return 0
    receipt = root / ("watchlist-date-rollover-" + day + ".json")
    try:
        protected_path(root)
        # Serialize the scheduled and GUI attempts through receipt publication.
        lock = os.open(receipt.with_suffix(".lock"), os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_TEMPORARY)
        try:
            return run(root, now, receipt, proof=proof)
        finally:
            os.close(lock)
    except (OSError, ValueError):
        return 3

if __name__ == "__main__":
    raise SystemExit(main())

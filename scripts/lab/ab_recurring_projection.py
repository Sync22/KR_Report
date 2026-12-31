"""Unarmed, read-only recurring calendar projection for legacy A/B monitor.
Operator authority and hashes are required local configuration, never public defaults.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import types

KST = dt.timezone(dt.timedelta(hours=9))
_HEX = re.compile(r"[a-fA-F0-9]{64}")


def exact_day(value):
    if not isinstance(value, str):
        return None
    try:
        day = dt.date.fromisoformat(value)
        return day if day.isoformat() == value else None
    except ValueError:
        return None


def requires_recurring(day, legacy_last_session=None):
    """No configured historical boundary means every date requires fresh proof."""
    current, bound = exact_day(day), exact_day(legacy_last_session)
    return current is None or bound is None or current > bound


def raw_file(path, max_size=262144):
    p = Path(path)
    if not p.is_absolute():
        raise ValueError("absolute local input required")
    st = p.lstat()
    if (not p.is_file() or p.is_symlink() or p.resolve() != p
            or getattr(st, "st_file_attributes", 0) & 0x400 or st.st_size > max_size):
        raise ValueError("unsafe input")
    raw = p.read_bytes()
    if len(raw) != st.st_size:
        raise ValueError("size drift")
    return raw


def _unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON key")
        result[key] = value
    return result


def read_object(path, expected_sha=None, max_size=524288):
    raw = raw_file(path, max_size)
    if expected_sha is not None:
        if not isinstance(expected_sha, str) or not _HEX.fullmatch(expected_sha):
            raise ValueError("invalid local SHA pin")
        if hashlib.sha256(raw).hexdigest() != expected_sha.lower():
            raise ValueError("local SHA mismatch")
    obj = json.loads(raw.decode("utf-8-sig"), object_pairs_hook=_unique)
    if not isinstance(obj, dict):
        raise ValueError("expected object")
    return obj


def stamp(value):
    if not isinstance(value, str):
        raise ValueError("timestamp")
    t = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    if t.utcoffset() is None:
        raise ValueError("timezone required")
    return t.astimezone(KST)


def valid_projection(value, day):
    if not isinstance(value, dict) or value.get("source") != "KR_TRADING_CALENDAR_V2":
        return False
    current, basis = exact_day(value.get("date")), exact_day(value.get("basisDate"))
    if current is None or basis is None or current.isoformat() != day or basis >= current:
        return False
    try:
        opened, closed = stamp(value["marketOpens"]), stamp(value["marketCloses"])
    except (ValueError, TypeError, KeyError):
        return False
    digest = value.get("proofSha256")
    return (opened.date() == closed.date() == current and opened < closed
            and isinstance(digest, str) and bool(_HEX.fullmatch(digest)))


def recurring_plan(now, project, authority, pins):
    """Load the existing exact pinned verifier; never create a proof."""
    if not isinstance(now, dt.datetime) or now.utcoffset() is None:
        return None
    saved = {name: sys.modules.get(name) for name in ("calendar_core", "session_authority")}
    try:
        if not isinstance(pins, dict) or set(pins) != {"calendar_core.py", "session_authority.py"}:
            return None
        root, directory = Path(project), Path(authority)
        if not root.is_absolute() or not directory.is_absolute():
            return None
        for name in ("calendar_core", "session_authority"):
            path = directory / (name + ".py")
            raw = raw_file(path)
            pin = pins[path.name]
            if not isinstance(pin, str) or not _HEX.fullmatch(pin) or hashlib.sha256(raw).hexdigest() != pin.lower():
                return None
            mod = types.ModuleType(name)
            mod.__file__ = str(path)
            sys.modules[name] = mod
            exec(compile(raw, str(path), "exec"), mod.__dict__)
        proof = sys.modules["session_authority"].current_plan(
            now, root / "data" / "toss-calendar" / "verified-KRX")
        if not isinstance(proof, dict):
            return None
        result = {"date": proof["session"], "basisDate": proof["previousTradingDay"],
                  "marketOpens": stamp(proof["openAt"]).isoformat(),
                  "marketCloses": stamp(proof["closeAt"]).isoformat(),
                  "proofSha256": proof["proofSha256"], "source": "KR_TRADING_CALENDAR_V2"}
        day = now.astimezone(KST).date().isoformat()
        return result if valid_projection(result, day) else None
    except (OSError, ValueError, TypeError, KeyError, RuntimeError, ImportError):
        return None
    finally:
        for name, module in saved.items():
            if module is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = module


def configured_projection(now, env=None):
    env = os.environ if env is None else env
    keys = ("KR_AB_PROJECT_ROOT", "KR_AB_CALENDAR_AUTHORITY_DIR",
            "KR_AB_CALENDAR_CORE_SHA256", "KR_AB_SESSION_AUTHORITY_SHA256")
    if any(not env.get(key) for key in keys):
        return None
    return recurring_plan(now, env[keys[0]], env[keys[1]],
                          {"calendar_core.py": env[keys[2]], "session_authority.py": env[keys[3]]})


def observation_window(projection, now):
    if not valid_projection(projection, now.astimezone(KST).date().isoformat()):
        return "NO_VERIFIED_SESSION"
    opened = stamp(projection["marketOpens"])
    if now < opened - dt.timedelta(hours=1):
        return "TOSS_PREGRANT_OBSERVATION_ONLY"
    if now >= opened:
        return "TOSS_OBSERVATION_EXPIRED_NO_RETROACTIVE"
    return "TOSS_RECURRING_FORMAL_RUN_MISSING"

"""Unarmed legacy daily paper monitor: verified dates, read-only evidence."""
import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import socket
from ab_recurring_projection import (
    KST, configured_projection, read_object, requires_recurring, valid_projection,
)

PHASES = ("morning", "morning-watchdog", "after-close", "close-watchdog")


def build(phase, now, calendar, basis, *, projection=None,
          expected_host=None, legacy_last_session=None):
    day = now.astimezone(KST).date().isoformat()
    calendar = calendar if isinstance(calendar, dict) else {}
    basis = basis if isinstance(basis, dict) else {}
    recurring = requires_recurring(day, legacy_last_session)
    recognized = (valid_projection(projection, day) if recurring else
                  any(isinstance(x, dict) and x.get("date") == day
                      for x in calendar.get("sessions", [])))
    current = (bool(expected_host) and basis.get("schemaVersion") == 1
               and basis.get("reportDate") == day and basis.get("host") == expected_host
               and basis.get("paperOnly") is True and isinstance(basis.get("admission"), dict))
    if recurring:
        current = bool(recognized and current and
                       basis["admission"].get("basisDate") == projection["basisDate"])
    baseline = basis["admission"] if current else {}
    proof = baseline.get("krxBasisProvider")
    proof = proof if isinstance(proof, dict) else {}
    blocked_401 = [m for m in ("KOSPI", "KOSDAQ") if isinstance(proof.get(m), dict)
                   and proof[m].get("httpStatus") == 401 and proof[m].get("rowsVerified") is False]
    markets = baseline.get("validatedBasisMarkets")
    if not recognized:
        state = "HOLD_NO_VERIFIED_SESSION"
    elif not current:
        state = "HOLD_NO_SAME_DATE_MING_ADMISSION_EVIDENCE"
    elif blocked_401:
        state = "HOLD_KRX_HTTP_401"
    elif baseline.get("aprKrxOwnership") != "PAUSED":
        state = "HOLD_APR_OWNER_UNVERIFIED"
    elif not isinstance(markets, list) or set(markets) != {"KOSPI", "KOSDAQ"}:
        state = "HOLD_EXACT_BASIS_UNVERIFIED"
    else:
        state = "READ_ONLY_MONITOR_NO_PAPER_ACTIVATION"
    extra = ({"calendarSource": "KR_TRADING_CALENDAR_V2",
              "calendarProofSha256": projection["proofSha256"], "basisDate": projection["basisDate"]}
             if recurring and recognized else {})
    return {**extra, "schemaVersion": 1, "date": day,
            "checkedAt": now.astimezone(KST).isoformat(), "host": expected_host,
            "phase": phase, "state": state, "readOnly": True, "paperOnly": True,
            "usedSameDateStatus": bool(current), "knownKrxHttp401Markets": blocked_401,
            "providerCalls": 0, "paperExecutionInvoked": False, "telegramSent": False,
            "fillsVerified": None}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("phase", choices=PHASES)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--research-dry-run", action="store_true")
    args = parser.parse_args()
    host = os.environ.get("KR_AB_OPERATOR_HOST")
    status_root = os.environ.get("KR_AB_STATUS_ROOT")
    if not host or socket.gethostname().casefold() != host.casefold() or not status_root:
        return 2
    root = Path(status_root)
    if not root.is_absolute() or root.resolve() != root or not root.is_dir():
        return 2
    now = datetime.now(KST)
    day = now.date().isoformat()
    horizon = os.environ.get("KR_AB_LEGACY_LAST_SESSION")
    recurring = requires_recurring(day, horizon)
    calendar = {}
    if not recurring:
        settings, pin = os.environ.get("KR_AB_LEGACY_SETTINGS_PATH"), os.environ.get("KR_AB_LEGACY_SETTINGS_SHA256")
        if settings and pin:
            try:
                calendar = read_object(Path(settings), pin).get("calendar", {})
            except (OSError, ValueError, TypeError):
                pass
    try:
        basis = read_object(root / "status.json")
    except (OSError, ValueError, TypeError):
        basis = {}
    projection = configured_projection(now) if recurring else None
    doc = build(args.phase, now, calendar, basis, projection=projection,
                expected_host=host, legacy_last_session=horizon)
    if args.research_dry_run:
        print(json.dumps({"observer": doc, "research": None,
                          "reason": "PUBLIC_RESEARCH_EXECUTOR_UNARMED"}, ensure_ascii=True))
        return 0
    raw = json.dumps(doc, ensure_ascii=True) + "\n"
    if args.dry_run or os.environ.get("KR_AB_MONITOR_WRITE_RECEIPT") != "1":
        print(raw, end="")
        return 0
    directory = root / "monitor"
    if directory.exists() and (directory.resolve() != directory or not directory.is_dir()):
        return 2
    directory.mkdir(exist_ok=True)
    path = directory / f'{doc["date"]}__{args.phase}.json'
    temp = directory / f'.{os.getpid()}__{args.phase}.tmp'
    with temp.open("xb") as f:
        f.write(raw.encode("utf-8"))
        f.flush()
        os.fsync(f.fileno())
    os.replace(temp, path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

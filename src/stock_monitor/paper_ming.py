"""MING-only December paper execution. No broker, Telegram or runtime SQLite writers."""
from __future__ import annotations

import argparse
from datetime import date, datetime, time
from hashlib import sha256
import json
import os
from pathlib import Path
import socket
from tempfile import TemporaryDirectory

from stock_monitor.config import require_test_workspace_path
from stock_monitor.fetch.krx_api import KRX_OPENAPI_RETIRED
from stock_monitor.file_lock import exclusive_file_lock
from stock_monitor.paper_forward_ab import _load_book, run_forward
from stock_monitor.paper_forward_capture import capture_previous_market
from stock_monitor.paper_forward_cycle import (
    CAPTURE_START, _approved_markets, _archive_eligibility, _archive_file, _krx_credentials,
    _ledger_days, _manifest, _now, _read_object,
)
from stock_monitor.paper_forward_notices import collect_candidate_notices
from stock_monitor.paper_forward_source import MARKETS, _calendar, archived_market_codes, load_forward_input
from stock_monitor.paper_ledger import KST, PAPER_END, PAPER_START, _date, _timestamp

ENVIRONMENT = "MING_LOCAL_FORWARD"
FINAL_DAY = date(2026, 12, 30)
PHASES = ("morning", "after-close", "final-settle")
SUCCESS = {"FROZEN", "ALREADY_FROZEN", "SETTLED", "ALREADY_SETTLED", "FINAL_SETTLEMENT_CHECKED"}
KIND_LANES = {"active_halts", "market_notices", "changed_listings"}


def _pinned(path: Path, expected: str) -> bytes:
    if not path.is_absolute() or path.resolve(strict=True) != path:
        raise ValueError("Unverified evidence path")
    raw = path.read_bytes()
    if not isinstance(expected, str) or sha256(raw).hexdigest() != expected.lower():
        raise ValueError("Evidence digest mismatch")
    return raw


def _publish(path: Path, raw: bytes, *, replace: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.resolve() != path:
        raise ValueError("Unexpected paper artifact path")
    with TemporaryDirectory(dir=path.parent) as td:
        draft = Path(td) / path.name
        with draft.open("xb") as output:
            output.write(raw)
            output.flush()
            os.fsync(output.fileno())
        if replace:
            os.replace(draft, path)
        elif path.exists():
            if path.read_bytes() != raw:
                raise ValueError("Immutable paper artifact conflict")
        else:
            os.link(draft, path)


def _json(value: dict) -> bytes:
    return (json.dumps(value, ensure_ascii=True, sort_keys=True, allow_nan=False) + "\n").encode()


def _settings(pin: str) -> tuple[Path, dict]:
    if socket.gethostname().upper() != "UNCONFIGURED_OPERATOR":
        raise ValueError("Formal execution is restricted to MING")
    state = require_test_workspace_path(Path(os.environ["LOCALAPPDATA"]) / "StockMonitor" / "PaperForward-Operator" / "formal")
    settings = json.loads(_pinned(state / "settings.json", pin))
    allowed = {"schema_version", "environment", "owner", "paper_only", "real_orders", "apr_status",
               "desk_execution_disabled", "ownership_reference", "state_dir", "approved_dates", "calendar",
               "market_approvals", "history_archive", "history_sha256", "ordinary_rosters", "alternates",
               "research_inputs"}
    if (not isinstance(settings, dict) or set(settings) - allowed or settings.get("schema_version") != 1
            or settings.get("environment") != ENVIRONMENT
            or settings.get("owner") != "UNCONFIGURED_OPERATOR" or settings.get("paper_only") is not True
            or settings.get("real_orders") is not False or settings.get("apr_status") != "PAUSED"
            or settings.get("desk_execution_disabled") is not True or not settings.get("ownership_reference", "").strip()
            or not isinstance(settings.get("approved_dates"), list)
            or not isinstance(settings.get("history_sha256"), dict)
            or not isinstance(settings.get("ordinary_rosters"), dict)
            or not isinstance(settings.get("alternates", {}), dict) or not isinstance(settings.get("research_inputs", {}), dict)
            or Path(settings["state_dir"]) != state or set(_approved_markets(settings)) != set(MARKETS)):
        raise ValueError("MING ownership or market approval missing")
    history = Path(settings["history_archive"])
    if (not history.is_absolute() or history.resolve(strict=True) != history or not history.is_dir()
            or history == state or history in state.parents or state in history.parents):
        raise ValueError("Official KRX history must be an independent archive directory")
    for path in (state.parent / "runs", *(state / name for name in (
        "archive", "attempts", "inputs", "evidence", "verified", "proofs", "policies",
        "attempt-history", "research", "forward.json", "cycle.lock"
    ))):
        if path.resolve() != path:
            raise ValueError("Linked formal state is not allowed")
    return state, settings


def _history_reference(state, settings, session, market):
    """Resolve a previously approved source without copying it into the formal state."""
    target = _archive_file(state / "archive", market, session["date"])
    pin = settings["history_sha256"].get(target.name)
    if pin:
        source = target if target.exists() else Path(settings["history_archive"]) / target.name
        return source, pin, "PINNED_KRX_HISTORY"
    if not target.exists():
        return None
    seal = _read_object(state / "verified" / (target.name + ".json"))
    if (seal["date"] != session["date"] or seal["market"] != market
            or seal["origin"] not in {"CAPTURED", "ALTERNATE_ARCHIVED"}):
        raise ValueError("Archive seal scope mismatch")
    run_day = _date(seal["run_day"]).isoformat()
    proof = (state / "attempts" / f'{run_day}__{session["date"]}__{market.lower()}.receipt.json'
             if seal["origin"] == "CAPTURED" else target.with_name(target.name + ".approved.json"))
    origin = _read_object(proof)
    if (origin["status"] != seal["origin"] or origin["market"] != market
            or origin["business_date"] != session["date"] or origin["archive_sha256"] != seal["archive_sha256"]
            or origin.get("manifest_sha256") != seal.get("manifest_sha256")):
        raise ValueError("Archived source receipt mismatch")
    return target, seal["archive_sha256"], seal["origin"]


def _stage_history(state, settings, sessions, *, check_at=None):
    counts = {market: 0 for market in MARKETS}
    for session in sessions:
        for market in MARKETS:
            reference = _history_reference(state, settings, session, market)
            if reference is None:
                continue
            source, pin, _ = reference
            raw = _pinned(source, pin)
            target = _archive_file(state / "archive", market, session["date"])
            if check_at is None and source != target:
                _publish(target, raw)
            if check_at is not None:
                archived_market_codes(source.parent, market, session, check_at, strict_archive=True)
            counts[market] += 1
    return counts


def preflight(settings_sha256, *, clock=lambda: datetime.now(KST)):
    state, settings = _settings(settings_sha256)
    now = _now(clock)
    day = now.date().isoformat()
    if day not in settings["approved_dates"]:
        return {"date": day, "status": "BLOCKED_CALENDAR"}
    _, sessions, index = _calendar(settings["calendar"], day)
    basis = sessions[index - 1]["date"]
    prior = _stage_history(state, settings, sessions[index - 21:index - 1], check_at=now)
    latest = _stage_history(state, settings, sessions[index - 1:index], check_at=now)
    counts = {market: prior[market] + latest[market] for market in MARKETS}
    if (state / "forward.json").exists():
        _load_book(state / "forward.json", test=False, environment=ENVIRONMENT)
    pin = settings["ordinary_rosters"].get(basis)
    if pin:
        _pinned(state / "inputs" / basis / "ordinary.json", pin)
    ready = all(n == 21 for n in counts.values()) and bool(pin)
    return {
        "date": day, "basis_day": basis, "status": "PREFLIGHT_ONLY" if ready else "PREFLIGHT_BLOCKED",
        "verified_archives": counts, "missing_basis": [key for key in MARKETS if not latest[key]],
        "roster_pin_present": bool(pin), "orders_invoked": False, "provider_calls": 0,
    }


def _obtain(state, settings, sessions, index, *, preopen, clock, capture, load_credentials):
    official = sessions[index - 1 if preopen else index]
    day = official["date"]
    archive = state / "archive"
    attempts = state / "attempts"
    issues = []
    credentials = None
    for market in MARKETS:
        path = _archive_file(archive, market, day)
        if path.exists():
            continue
        acquired = None
        if preopen and _now(clock) < _timestamp(sessions[index]["open_at"]):
            try:
                if credentials is None:
                    credentials = load_credentials(settings)
                origin, key, timeout = credentials
                result = capture(
                    market=market, run_day=_date(sessions[index]["date"]), basis_day=_date(day),
                    opens_at=_timestamp(sessions[index]["open_at"]), previous_day=_date(sessions[index-2]["date"]),
                    archive_dir=archive, attempts_dir=attempts, auth_key=key, base_url=origin,
                    timeout_seconds=timeout, clock=clock,
                )
                if result.get("status") == "CAPTURED":
                    acquired = result
                else:
                    http = result.get("previous_http_status", result.get("http_status"))
                    code = "HTTP_401" if http == 401 else result.get("previous_status", result["status"])
                    issues.append(f"KRX_{market}_{code}")
            except (OSError, ValueError, RuntimeError):
                issues.append(f"KRX_{market}_ACQUISITION_BLOCKED")
        pin = settings.get("alternates", {}).get(day, {}).get(market)
        if acquired is None and pin:
            from stock_monitor.paper_forward_capture import use_verified_alternate

            acquired = use_verified_alternate(
                state / "inputs" / day / market / "manifest.json", pin,
                market=market, session=official, archive_dir=archive, now=_now(clock),
            )
            issues.append(f"KRX_{market}_ALTERNATE_ARCHIVED")
        if acquired is not None:
            digest = acquired["archive_sha256"]
            _pinned(path, digest)
            archived_market_codes(archive, market, official, _now(clock))
            _publish(state / "verified" / (path.name + ".json"), _json({
                "market": market, "date": day, "archive_sha256": digest,
                "origin": acquired["status"], "run_day": sessions[index]["date"],
                "manifest_sha256": acquired.get("manifest_sha256"),
            }))
    return issues


def _ordinary(state, settings, session, now, *, verified_codes=None):
    day = session["date"]
    pin = settings["ordinary_rosters"][day]
    roster = json.loads(_pinned(state / "inputs" / day / "ordinary.json", pin))
    if (roster["basis_day"] != day or roster["source"] != "KRX" or roster["coverage"] != "market_wide"
            or not roster["reference"].strip() or set(roster["markets"]) != set(MARKETS)
            or not _timestamp(session["close_at"]) <= _timestamp(roster["received_at"]) <= now):
        raise ValueError("Unverified ordinary stock classification")
    codes = {}
    for market in MARKETS:
        item = roster["markets"][market]
        actual = (verified_codes[market] if verified_codes is not None
                  else archived_market_codes(state / "archive", market, session, now, strict_archive=True))
        if (not isinstance(item["listed"], list) or len(item["listed"]) != len(actual)
                or set(item["listed"]) != actual or not isinstance(item["ordinary"], list)
                or not item["ordinary"] or len(set(item["ordinary"])) != len(item["ordinary"])
                or not set(item["ordinary"]) <= actual):
            raise ValueError("Ordinary listing membership mismatch")
        codes[market] = sorted(item["ordinary"])
    return {"ordinary_codes": codes, "ordinary_reference": f'{roster["reference"]} sha256:{pin}',
            "ordinary_basis_day": day,
            "ordinary_sha256": sha256(json.dumps(codes, sort_keys=True, separators=(",", ":")).encode()).hexdigest()}


def _execute(state, settings, sessions, index, phase, clock, collect_notices):
    day = sessions[index]["date"]
    previous = sessions[index - 1]
    manifest = _manifest(settings, state, day, previous["date"], phase)
    manifest["environment"] = ENVIRONMENT
    if set(manifest["markets"]) != set(MARKETS):
        return "INPUT_MISSING" if phase == "freeze" else "PENDING_OFFICIAL_PRICES"
    with TemporaryDirectory(dir=state) as temp:
        path = Path(temp) / "manifest.json"
        if phase == "freeze":
            opens = _timestamp(sessions[index]["open_at"])
            if _now(clock) >= opens:
                return "PREOPEN_WINDOW_MISSED"
            if previous["date"] not in settings["ordinary_rosters"]:
                return "ORDINARY_ROSTER_MISSING"
            manifest.update(_ordinary(state, settings, previous, _now(clock)))
            path.write_bytes(_json(manifest))
            source = load_forward_input(path, state / "archive", phase=phase, now=_now(clock), environment=ENVIRONMENT)
            if set(source["entry_ready_markets"]) != set(MARKETS):
                return "INPUT_MISSING"
            if _now(clock) >= opens:
                return "PREOPEN_WINDOW_MISSED"
            evidence = _archive_eligibility(source, manifest, clock, collect_notices)
            if _now(clock) >= opens:
                return "PREOPEN_WINDOW_MISSED"
            _publish(state / "evidence" / f"{day}.json", _json(evidence), replace=True)
            checks = evidence["notices"]["sources"]
            if (evidence["unresolved"] or set(checks) != KIND_LANES or any(
                check.get("status") != "VERIFIED_COMPLETE"
                or not (datetime.combine(_date(day), CAPTURE_START, KST) <= _timestamp(check["as_of"]) <= _now(clock) < opens)
                for check in checks.values()
            )):
                return "INPUT_MISSING"
            manifest["eligibility"] = evidence["eligibility"]
        path.write_bytes(_json(manifest))
        return run_forward(phase=phase, input_path=path, archive_dir=state / "archive",
                           ledger_path=state / "forward.json", clock=clock, environment=ENVIRONMENT)["status"]


def _phase(state, settings, sessions, index, phase, clock, capture, load_credentials, notices, receipt):
    session, prior = sessions[index], sessions[index - 1]
    day = session["date"]
    ledger = state / "forward.json"
    days = _load_book(ledger, test=False, environment=ENVIRONMENT)["days"] if ledger.exists() else []
    today = [item for item in days if item["date"] == day]
    if phase == "after-close":
        if not today:
            return "NO_FROZEN_DAY"
        if len(today) == 2 and all(row["reconciliation"]["status"] == "RECONCILED" for row in today):
            return "ALREADY_SETTLED"
        _stage_history(state, settings, [prior, session])
        receipt["capture_issues"] = _obtain(state, settings, sessions, index, preopen=False, clock=clock,
                                            capture=capture, load_credentials=load_credentials)
        if any(not _archive_file(state / "archive", market, day).exists() for market in MARKETS):
            return "PENDING_OFFICIAL_PRICES"
        receipt["paper_execution_invoked"] = True
        return _execute(state, settings, sessions, index, "settle", clock, notices)

    if today:
        if len(today) != 2 or any(row["entry_review"] == "INPUT_MISSING" for row in today):
            return "FROZEN_PARTIAL"
        return "ALREADY_FROZEN"
    unsettled = sorted({row["date"] for row in days if row["date"] < day
                        and row["reconciliation"]["status"] != "RECONCILED"})
    if phase == "final-settle":
        if {row["strategy"] for row in days if row["date"] == prior["date"]} != {"A", "B"}:
            return "NO_FROZEN_DAY"
        if prior["date"] not in unsettled:
            unsettled.append(prior["date"])
    counts = _stage_history(state, settings, sessions[index - 21:index - 1])
    _stage_history(state, settings, [prior])
    issues = _obtain(state, settings, sessions, index, preopen=True, clock=clock,
                     capture=capture, load_credentials=load_credentials)
    receipt["capture_issues"] = issues
    for pending in unsettled:
        old = next(i for i, item in enumerate(sessions) if item["date"] == pending)
        _stage_history(state, settings, sessions[old - 1:old + 1])
        if all(_archive_file(state / "archive", market, pending).exists() for market in MARKETS):
            receipt["paper_execution_invoked"] = True
            status = _execute(state, settings, sessions, old, "settle", clock, notices)
        else:
            status = "PENDING_OFFICIAL_PRICES"
        receipt["settlements"].append({"date": pending, "status": status})
        if status not in {"SETTLED", "ALREADY_SETTLED"}:
            return "HOLD_KRX_HTTP_401" if any(key.endswith("HTTP_401") for key in issues) else "RECONCILIATION_PENDING"
    if phase == "final-settle":
        return "FINAL_SETTLEMENT_CHECKED"
    if any(not _archive_file(state / "archive", market, prior["date"]).exists() for market in MARKETS):
        return "HOLD_KRX_HTTP_401" if any(key.endswith("HTTP_401") for key in issues) else "INPUT_MISSING"
    if any(count != 20 for count in counts.values()):
        issues.extend(f"KRX_{market}_INPUT_MISSING" for market in MARKETS if counts[market] != 20)
        return "INPUT_MISSING"
    status = _execute(state, settings, sessions, index, "freeze", clock, notices)
    if status in {"FROZEN", "ALREADY_FROZEN", "FROZEN_PARTIAL"}:
        receipt["paper_execution_invoked"] = True
    return status


def _proof(state, receipt):
    ledger = state / "forward.json"
    if not ledger.is_file():
        return
    raw = ledger.read_bytes()
    days = _ledger_days(state, ENVIRONMENT)
    ledger_day = receipt["basis_day"] if receipt["phase"] == "final-settle" else receipt["date"]
    today = [row for row in days if row["date"] == ledger_day]
    if not today and not receipt["settlements"]:
        return
    digest = sha256(raw).hexdigest()
    _publish(state / "proofs" / (digest + ".json"), raw)
    receipt["ledger_sha256"] = digest
    for row in today:
        arm = row["strategy"]
        if "INPUT_MISSING" in (row["entry_review"], row["holdings_review"]):
            receipt["arms"][arm] = "INPUT_MISSING"
            continue
        receipt["orders"][arm] = len(row["frozen_orders"])
        if receipt["phase"] == "morning":
            if row["entry_review"] == "NOT_SCHEDULED":
                label = "NOT_SCHEDULED"
            elif not row["candidate_evidence"] and not any(order["side"] == "ENTRY" for order in row["frozen_orders"]):
                label = "NO_SIGNAL"
            else:
                label = "FROZEN"
        elif row["reconciliation"]["status"] == "RECONCILED":
            label = "RECONCILED"
            receipt["fills"][arm] = sum(order["status"] == "FILLED" for order in row["trades"])
        else:
            label = "PENDING"
        receipt["arms"][arm] = label


def _observe(state, settings, basis, cutoff):
    from stock_monitor.paper_research_input import read_research_observation

    item = settings.get("research_inputs", {}).get(basis)
    if not item:
        return {"state": "NO_PINNED_RESEARCH_COPY"}
    try:
        db = Path(item["path"])
        if not db.is_absolute() or db.is_relative_to(state) or db.name.lower() == "stock_monitor.db":
            raise ValueError("Use a dedicated research copy")
        result = read_research_observation(db, item["sha256"], _date(basis), cutoff)
        result["researchInputSha256"] = item["sha256"].lower()
        summary = {key: result[key] for key in ("state", "basisDate", "sampleCount", "rosterCount", "missingDomains")
                   if key in result}
        if result.get("officialKrx") is False and result.get("armAdmitted") == {"A": False, "B": False}:
            raw = _json(result)
            digest = sha256(raw).hexdigest()
            _publish(state / "research" / f"{basis}-{digest}.json", raw)
            summary["observation_sha256"] = digest
        return summary
    except (KeyError, OSError, TypeError, ValueError, RuntimeError):
        return {"state": "RESEARCH_COPY_UNVERIFIED"}


def run_ming(phase, settings_sha256, *, clock=lambda: datetime.now(KST), capture=capture_previous_market,
             load_credentials=_krx_credentials, collect_notices=collect_candidate_notices):
    if phase not in PHASES:
        raise ValueError("Unknown formal phase")
    return {
        "date": _now(clock).date().isoformat(),
        "phase": phase,
        "status": KRX_OPENAPI_RETIRED,
        "paper_execution_invoked": False,
        "real_orders": False,
    }

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=(*PHASES, "preflight"))
    parser.add_argument("--settings-sha256", required=True)
    parser.add_argument("--execute", action="store_true")
    args = parser.parse_args()
    if args.execute == (args.phase == "preflight"):
        parser.error("Execution phases require --execute. Preflight must omit it.")
    try:
        result = (run_ming(args.phase, args.settings_sha256) if args.execute
                  else preflight(args.settings_sha256))
    except (ValueError, OSError, KeyError, TypeError, RuntimeError) as error:
        print(json.dumps({"status": "STARTUP_BLOCKED", "reason": type(error).__name__}))
        return 4
    print(json.dumps(result, ensure_ascii=True))
    return 0 if result["status"] in SUCCESS | {"SKIPPED_HOLIDAY", "PREFLIGHT_ONLY"} else 3


if __name__ == "__main__":
    raise SystemExit(main())

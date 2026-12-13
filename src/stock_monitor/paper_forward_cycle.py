"""Run the existing DESK freeze/settle engine in next-session order."""

from __future__ import annotations

from datetime import date, datetime, time, timedelta
from hashlib import sha256
import json
import os
from pathlib import Path
import socket
from tempfile import TemporaryDirectory
import tomllib

from stock_monitor.config import RuntimeConfig
from stock_monitor.file_lock import exclusive_file_lock
from stock_monitor.paper_forward_ab import run_forward
from stock_monitor.paper_forward_capture import capture_previous_market
from stock_monitor.paper_forward_notices import collect_candidate_notices
from stock_monitor.paper_forward_source import (
    MARKETS, _calendar, archived_market_codes, eligibility_pool, load_forward_input, validate_market_roster,
)
from stock_monitor.paper_ledger import FIRST_BASIS_DATE, KST, PAPER_END, PAPER_START, _date, _timestamp


CAPTURE_START = time(8, 45)
CAPTURE_ISSUES = {
    "BLOCKED_APR_ATTEMPT_HISTORY", "BLOCKED_KOSPI_REQUEST_OWNERSHIP", "APR_KOSPI_ALREADY_ATTEMPTED",
    "BLOCKED_MARKET_APPROVAL", "INVALID_MARKET_ROWS", "INCOMPLETE_MARKET_ROWS",
    "INVALID_JSON", "INVALID_RESPONSE_SHAPE", "NO_ROWS", "HTTP_ERROR", "TRANSPORT_ERROR",
    "RESPONSE_TOO_LARGE", "INCOMPLETE_ATTEMPT",
}
APR_TASK_ID = "kr-report-krx-morning-capture-08-45-kst-desk-pc"
KRX_ENV_KEYS = (
    "STOCK_MONITOR_KRX_AUTH_KEY", "STOCK_MONITOR_KRX_BASE_URL", "STOCK_MONITOR_KRX_TIMEOUT_SECONDS",
)


def _read_object(path: Path) -> dict:
    data = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(data, dict):
        raise ValueError(f"expected a JSON object in {path.name}")
    return data


def _now(clock) -> datetime:
    now = clock()
    if now.utcoffset() is None:
        raise ValueError("the local execution clock must have a UTC offset")
    return now.astimezone(KST)


def _archive_file(folder: Path, market: str, day: str) -> Path:
    return folder / f"stock-{market.lower()}-daily_{day}.json.gz"


def _evidence(state: Path, day: str) -> dict:
    path = state / "evidence" / f"{day}.json"
    return _read_object(path) if path.is_file() else {}


def _apr_status(settings: dict) -> str:
    try:
        automation = tomllib.loads(Path(settings["apr_automation"]).read_text(encoding="utf-8-sig"))
    except (OSError, KeyError, TypeError, ValueError):
        return "UNVERIFIED"
    if automation.get("id") != APR_TASK_ID or automation.get("execution_environment") != "local":
        return "UNVERIFIED"
    return automation.get("status", "UNVERIFIED")


def _apr_attempt(settings: dict, run_day: str, basis: str) -> str | None:
    folder = Path(settings.get("apr_attempt_archive", ""))
    if not settings.get("apr_attempt_archive") or not folder.is_dir():
        return "BLOCKED_APR_ATTEMPT_HISTORY"
    paths = list(folder.glob(f"{basis}*-attempt.json"))
    for retry in folder.glob(f"{basis}-retry-*"):
        paths.extend(retry.glob("*-attempt.json"))
    try:
        for path in paths:
            attempt = _read_object(path)
            at = attempt.get("reserved_at") or attempt["requested_at"]
            if attempt["business_date"] == basis and _timestamp(at).date().isoformat() == run_day:
                return "APR_KOSPI_ALREADY_ATTEMPTED"
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return "BLOCKED_APR_ATTEMPT_HISTORY"
    return None


def _krx_credentials(settings: dict) -> tuple[str, str, float]:
    if socket.gethostname().upper() != "DESK":
        raise ValueError("Paper market capture is limited to DESK")
    if any(key in os.environ for key in KRX_ENV_KEYS):
        raise ValueError("process-level KRX overrides would shadow the existing Paper .env")
    root = Path(settings["krx_config_root"]).resolve()
    if not (root / ".env").is_file():
        raise ValueError("the existing approved Paper .env was not found")
    config = RuntimeConfig.from_env(root)
    if not config.krx_auth_key or config.krx_base_url != "https://data-dbg.krx.co.kr":
        raise ValueError("the existing approved KRX host and key are required")
    return config.krx_base_url, config.krx_auth_key, config.krx_timeout_seconds


def _approved_markets(settings: dict) -> dict[str, str]:
    return {
        market: reference.strip()
        for market, reference in settings.get("market_approvals", {}).items()
        if market in MARKETS and isinstance(reference, str) and reference.strip()
    }


def _ledger_days(state: Path) -> list[dict]:
    path = state / "forward.json"
    if not path.is_file():
        return []
    data = _read_object(path)
    if data.get("mode") != "FORWARD_PAPER" or data.get("_paper_forward_ab", {}).get("environment") != "DESK_LOCAL_FORWARD":
        raise ValueError("cycle state requires the dedicated DESK forward ledger")
    return data["days"]


def _status(settings: dict, state: Path, probe_day: str) -> dict:
    _, sessions, target = _calendar(settings["calendar"], probe_day)
    previous = sessions[target - 1]["date"]
    history = Path(settings["history_archive"])
    approvals = _approved_markets(settings)
    archive = state / "archive"
    evidence = _evidence(state, probe_day)
    return {
        "status": "STATUS_ONLY", "trade_day": probe_day, "basis_day": previous,
        "open_at": sessions[target]["open_at"], "close_at": sessions[target]["close_at"],
        "capture_from_kst": "08:45", "apr_kospi_task": _apr_status(settings),
        "approved_markets": sorted(approvals), "ledger": str(state / "forward.json"),
        "ledger_exists": (state / "forward.json").is_file(),
        "archived_basis_markets": [market for market in MARKETS if _archive_file(archive, market, previous).is_file()],
        "local_prior_bars_by_market": {
            market: sum(
                _archive_file(archive, market, session["date"]).is_file()
                or _archive_file(history, market, session["date"]).is_file()
                for session in sessions[target - 21:target - 1]
            ) for market in MARKETS
        },
        "eligibility_file_exists": "eligibility" in evidence,
        "eligibility_unresolved_count": len(evidence.get("unresolved", {})),
    }


def _seed_prior_archive(settings: dict, state: Path, sessions: list[dict], target: int) -> None:
    """Copy only the exact prior-session window, without changing its research source."""
    history = Path(settings["history_archive"])
    destination = state / "archive"
    destination.mkdir(parents=True, exist_ok=True)
    for session in sessions[target - 21:target]:
        for market in MARKETS:
            original = _archive_file(history, market, session["date"])
            target_file = destination / original.name
            if not target_file.exists() and original.is_file():
                contents = original.read_bytes()
                try:
                    with target_file.open("xb") as stream:
                        stream.write(contents)
                except FileExistsError:
                    continue


def _manifest(settings: dict, state: Path, day: str, basis: str, phase: str) -> dict:
    official_date = basis if phase == "freeze" else day
    markets = {}
    for market, reference in _approved_markets(settings).items():
        archive = _archive_file(state / "archive", market, official_date)
        if archive.is_file():
            markets[market] = {
                "reference": reference, "archive_sha256": sha256(archive.read_bytes()).hexdigest(),
                "basis": "raw_krx", "session": "krx_regular", "coverage": "market_wide", "final": True,
            }
    return {
        "schema_version": 1, "mode": "FORWARD_PAPER", "date": day, "calendar": settings["calendar"],
        "markets": markets,
    }


def _archive_eligibility(source: dict, manifest: dict, clock, collect_notices) -> dict:
    scheduled = {"A": set(MARKETS)}
    if source["session"]["first_session_of_week"]:
        scheduled["B"] = {"KOSPI"}
    pools = {}
    for strategy, markets in scheduled.items():
        if markets <= source["entry_ready_markets"]:
            pools[strategy] = eligibility_pool(strategy, source["market_rows"])

    eligibility, unresolved = {}, {}
    candidates = {row["stock_code"]: row for pool in pools.values() for row in pool}
    first_bar = [session["date"] for session in source["sessions"] if session["date"] < source["date"]][-21]
    cutoff = _timestamp(source["session"]["open_at"])
    notices = collect_notices(
        {code: row for code, row in candidates.items() if code not in source["history_breaks"]},
        first_bar, source["date"], cutoff, clock,
    )
    for code, row in candidates.items():
        market = row["market"]
        notice = notices["candidates"].get(code, {})
        if break_day := source["history_breaks"].get(code):
            endpoint = f"stock-{market.lower()}-daily_{date.fromisoformat(break_day)}.json.gz"
            reference = next(ref for ref in source["market_refs"][market] if ref.startswith(endpoint + " "))
            eligibility[code] = {
                "status": "BLOCKED",
                "reference": f"{reference} · KRX 21봉 기준가격 또는 상장주식수 불연속",
            }
        elif notice.get("status") == "BLOCKED":
            eligibility[code] = {"status": "BLOCKED", "reference": notice["reference"]}
        elif code not in source["histories"]:
            unresolved[code] = "HISTORY_21_BARS_UNVERIFIED"
        elif notice.get("status") == "CLEAR":
            eligibility[code] = {"status": "CLEAR", "reference": notice["reference"]}
        else:
            unresolved[code] = notice.get("reason", "KIND_COVERAGE_UNVERIFIED")
    return {
        "generated_from": "KRX_DAILY_ARCHIVE", "notice_evidence_version": 1,
        "date": source["date"], "basis_day": source["previous_date"],
        "checked_at": _now(clock).isoformat(), "eligibility": eligibility, "notices": notices,
        "basis_hashes": {market: proof["archive_sha256"] for market, proof in manifest["markets"].items()},
        "pools": {arm: [row["stock_code"] for row in pool] for arm, pool in pools.items()},
        "unresolved": unresolved, "market_errors": source["market_errors"],
    }


def _save_eligibility(path: Path, evidence: dict, *, previous: dict | None, before_publish) -> bool:
    path.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".paper-eligibility-", dir=path.parent) as temporary:
        draft = Path(temporary) / path.name
        draft.write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        if not before_publish():
            return False
        if previous is not None and path.is_file() and _read_object(path) == previous:
            os.replace(draft, path)
        else:
            try:
                os.link(draft, path)
            except FileExistsError:
                # A dated operator proof may have been saved during the archive check.
                pass
    return True


def _matching_evidence(evidence: dict, day: str, basis: str, opens: datetime, now: datetime) -> bool:
    try:
        checked_at = _timestamp(evidence["checked_at"])
        return (
            evidence["date"] == day and evidence["basis_day"] == basis
            and checked_at.date().isoformat() == day
            and checked_at.time() >= CAPTURE_START and checked_at < opens and checked_at <= now
        )
    except (KeyError, TypeError, ValueError, AttributeError):
        return False


def _forward_phase(settings: dict, state: Path, day: str, basis: str, phase: str, clock, writer,
                   *, generate_eligibility: bool = False, collect_notices=collect_candidate_notices) -> dict:
    with TemporaryDirectory(prefix="paper-evidence-", dir=state) as temporary:
        path = Path(temporary) / "dated-evidence.json"
        try:
            manifest = _manifest(settings, state, day, basis, phase)
            if not manifest["markets"]:
                return {"status": "PENDING_OFFICIAL_PRICES" if phase == "settle" else "INPUT_MISSING", "date": day}
            dated_path = state / "evidence" / f"{day}.json"
            evidence = _evidence(state, day)
            automatic = evidence.get("generated_from") == "KRX_DAILY_ARCHIVE"
            market_hashes = {market: proof["archive_sha256"] for market, proof in manifest["markets"].items()}
            if phase == "freeze":
                session = next(row for row in settings["calendar"]["sessions"] if row["date"] == day)
                opens = _timestamp(session["open_at"])
                current = _matching_evidence(evidence, day, basis, opens, _now(clock))
                stale = automatic and (
                    not current or evidence.get("basis_hashes") != market_hashes
                    or evidence.get("notice_evidence_version") != 1
                )
                if generate_eligibility and (stale or not dated_path.exists()):
                    path.write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
                    source = load_forward_input(path, state / "archive", phase="freeze", now=_now(clock))
                    if _now(clock) >= opens:
                        return {"status": "PREOPEN_WINDOW_MISSED", "date": day}
                    generated = _archive_eligibility(source, manifest, clock, collect_notices)
                    if _now(clock) >= opens or not _save_eligibility(
                        dated_path, generated, previous=evidence if stale else None,
                        before_publish=lambda: _now(clock) < opens,
                    ):
                        return {"status": "PREOPEN_WINDOW_MISSED", "date": day}
                    evidence = _evidence(state, day)
                    current = _matching_evidence(evidence, day, basis, opens, _now(clock))
                    if evidence.get("generated_from") == "KRX_DAILY_ARCHIVE":
                        current = current and evidence.get("basis_hashes") == market_hashes
                elif stale:
                    current = False
                if evidence and not current:
                    return {"status": "INPUT_MISSING", "date": day, "reason": "DATED_ELIGIBILITY_INVALID"}
            manifest["eligibility"] = evidence.get("eligibility", {}) if phase == "freeze" else {}
            manifest["halts"] = evidence.get("halts", {})
            if phase == "freeze" and not _ledger_days(state):
                if evidence.get("generated_from") == "KRX_DAILY_ARCHIVE":
                    pools = evidence["pools"]
                    proof_codes = manifest["eligibility"].keys()
                    if not any(proof_codes >= set(pool) for pool in pools.values()):
                        return {"status": "INPUT_MISSING", "date": day,
                                "reason": "pre-open candidate eligibility is incomplete",
                                "evidence": dated_path.name, "unresolved": evidence["unresolved"],
                                "market_errors": evidence["market_errors"]}
                elif not manifest["eligibility"]:
                    return {"status": "INPUT_MISSING", "date": day, "reason": "first-session candidate evidence is absent"}
            path.write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
            return writer(phase=phase, input_path=path, archive_dir=state / "archive",
                          ledger_path=state / "forward.json", clock=clock)
        except (OSError, ValueError, RuntimeError) as exc:
            return {"status": "PHASE_BLOCKED", "date": day, "reason": str(exc)}


def _settle_saved(settings: dict, state: Path, before: str, clock, writer) -> list[dict]:
    unsettled = sorted({
        day["date"] for day in _ledger_days(state)
        if day["date"] < before and day["reconciliation"]["status"] != "RECONCILED"
    })
    return [_forward_phase(settings, state, day, day, "settle", clock, writer) for day in unsettled]


def _collect(settings: dict, state: Path, session: dict, basis: str, clock, capture, load_credentials,
             *, recover_basis: bool = False) -> list[dict]:
    archive = state / "archive"
    needed = [market for market in MARKETS if not _archive_file(archive, market, basis).is_file()]
    if not needed:
        return []
    if "KOSPI" in needed:
        apr_status = _apr_status(settings)
        blocker = "BLOCKED_KOSPI_REQUEST_OWNERSHIP" if apr_status != "PAUSED" else _apr_attempt(settings, session["date"], basis)
        if blocker:
            return [{"status": blocker, "requests": 0, "apr_task": apr_status, "basis_day": basis}]
    approvals = _approved_markets(settings)
    missing = [market for market in needed if market not in approvals]
    results = [{"status": "BLOCKED_MARKET_APPROVAL", "requests": 0, "market": market, "basis_day": basis}
               for market in missing]
    needed = [market for market in needed if market in approvals]
    if not needed:
        return results
    base_url, auth_key, timeout = load_credentials(settings)
    previous_day = max(_date(item["date"]) for item in settings["calendar"]["sessions"] if item["date"] < basis)
    for market in needed:
        result = capture(
            market=market, run_day=_date(session["date"]), basis_day=_date(basis),
            opens_at=None if recover_basis else _timestamp(session["open_at"]),
            previous_day=previous_day, recover_basis=recover_basis,
            archive_dir=archive, attempts_dir=state / "attempts",
            auth_key=auth_key, base_url=base_url, timeout_seconds=timeout, clock=clock,
        )
        # The full provider response stays in its private, immutable receipt.
        results.append({key: value for key, value in result.items()
                        if key not in {"response_body_evidence", "response_metadata"}})
    return results


def run_cycle(phase: str, settings_path: Path, *, collect: bool = False,
              clock=lambda: datetime.now(KST), capture=capture_previous_market,
              writer=run_forward, load_credentials=_krx_credentials, collect_notices=collect_candidate_notices) -> dict:
    """Coordinate T+1 settlement, then today's freeze, without repricing a missed day."""
    settings = _read_object(settings_path)
    if settings.get("schema_version") != 1:
        raise ValueError("expected Paper morning settings schema_version 1")
    if collect and phase not in {"morning", "final-settle", "recover-basis"}:
        raise ValueError("provider capture is allowed only in the verified morning window")
    state = Path(settings["state_dir"]).resolve()
    history = Path(settings["history_archive"]).resolve()
    if state == history or state in history.parents or history in state.parents:
        raise ValueError("Paper cycle state must be separate from the historical market archive")
    now = _now(clock)
    if phase == "recover-basis":
        if not collect:
            raise ValueError("archive-only recovery requires --collect")
        if now.date() <= FIRST_BASIS_DATE or now.date() == PAPER_START:
            return {"status": "OUTSIDE_BASIS_RECOVERY_WINDOW", "date": now.date().isoformat()}
        _, sessions, target = _calendar(settings["calendar"], PAPER_START.isoformat())
        basis = FIRST_BASIS_DATE.isoformat()
        with exclusive_file_lock(state / "cycle.lock"):
            _seed_prior_archive(settings, state, sessions, target)
            captures = _collect(settings, state, {"date": now.date().isoformat()}, basis, clock,
                                capture, load_credentials, recover_basis=True)
            missing, invalid = [], []
            for market in MARKETS:
                archive = state / "archive"
                if not _archive_file(archive, market, basis).is_file():
                    missing.append(market)
                    continue
                try:
                    codes = archived_market_codes(archive, market, sessions[target - 1], _now(clock))
                    previous = sessions[target - 2]
                    if _archive_file(archive, market, previous["date"]).is_file():
                        validate_market_roster(archived_market_codes(archive, market, previous, _now(clock)), codes)
                except (KeyError, OSError, TypeError, ValueError, EOFError):
                    invalid.append(market)
            return {"date": now.date().isoformat(), "basis_day": basis, "captures": captures,
                    "missing_markets": missing, "invalid_markets": invalid,
                    "status": "INPUT_MISSING" if missing or invalid else "BASIS_ARCHIVED"}
    if phase == "status":
        december = [row["date"] for row in settings["calendar"]["sessions"]
                    if PAPER_START <= _date(row["date"]) <= date(2026, 12, 30)]
        if not december:
            return {"status": "BLOCKED_CALENDAR", "date": now.date().isoformat()}
        probe = next((day for day in december if _date(day) >= now.date()), december[-1])
        return _status(settings, state, probe)
    if phase not in {"morning", "after-close", "final-settle"}:
        raise ValueError("unknown Paper cycle phase")

    day = now.date().isoformat()
    sessions = settings["calendar"]["sessions"]
    if not any(session["date"] == day for session in sessions):
        if day in settings["calendar"]["closed_dates"]:
            return {"status": "SKIPPED_HOLIDAY", "date": day}
        return {"status": "BLOCKED_CALENDAR", "date": day}
    _, sessions, target = _calendar(settings["calendar"], day)
    session = sessions[target]
    basis = sessions[target - 1]["date"]
    final_only = phase == "final-settle"
    if final_only:
        if now.date() <= PAPER_END or basis != "2026-12-30":
            return {"status": "OUTSIDE_FINAL_SETTLEMENT_SESSION", "date": day, "basis_day": basis}
    elif not PAPER_START <= now.date() <= date(2026, 12, 30):
        return {"status": "OUTSIDE_DECEMBER_OBSERVATION", "date": day}
    opens = _timestamp(session["open_at"])
    if phase == "after-close" and now < _timestamp(session["close_at"]):
        return {"status": "BEFORE_SESSION_CLOSE", "date": day}
    if phase == "morning" or collect:
        if now.time() < CAPTURE_START or now >= opens:
            return {"status": "OUTSIDE_PREOPEN_WINDOW", "date": day, "opens_at": opens.isoformat()}

    with exclusive_file_lock(state / "cycle.lock"):
        if phase == "after-close":
            if not any(row["date"] == day for row in _ledger_days(state)):
                return {"status": "NO_FROZEN_DAY", "date": day}
            result = _forward_phase(settings, state, day, day, "settle", clock, writer)
            path = state / "observations" / f"{day}.json"
            path.parent.mkdir(parents=True, exist_ok=True)
            try:
                with path.open("x", encoding="utf-8") as stream:
                    json.dump({"observed_at": _now(clock).isoformat(), **result}, stream, ensure_ascii=False)
            except FileExistsError:
                pass
            return result

        if phase == "morning":
            _seed_prior_archive(settings, state, sessions, target)
        has_final_day = not final_only or any(
            row["date"] == basis and row["reconciliation"]["status"] != "RECONCILED"
            for row in _ledger_days(state)
        )
        captures = _collect(settings, state, session, basis, clock, capture, load_credentials) if collect and has_final_day else []
        settlements = _settle_saved(settings, state, day, clock, writer)
        if final_only:
            unresolved = any(row["reconciliation"]["status"] != "RECONCILED" for row in _ledger_days(state))
            status = "FINAL_SETTLEMENT_PENDING" if unresolved else "FINAL_SETTLEMENT_CHECKED"
            return {"status": status, "date": day, "basis_day": basis,
                    "captures": captures, "settlements": settlements}
        if _now(clock) >= opens:
            freeze = {"status": "PREOPEN_WINDOW_MISSED", "date": day}
        else:
            freeze = _forward_phase(settings, state, day, basis, "freeze", clock, writer,
                                    generate_eligibility=collect, collect_notices=collect_notices)
        return {"status": freeze["status"], "date": day, "basis_day": basis,
                "captures": captures, "settlements": settlements, "freeze": freeze}


def record_phase(settings_path: Path, phase: str, result: dict, started_at: datetime, finished_at: datetime) -> None:
    """Record the exact-day scheduler outcome separately from orders and the ledger."""
    if phase not in {"morning", "after-close"}:
        return
    day = started_at.astimezone(KST).date().isoformat()
    settings = _read_object(settings_path)
    if not (PAPER_START <= _date(day) <= PAPER_END
            and any(session["date"] == day for session in settings["calendar"]["sessions"])):
        return
    state = Path(settings["state_dir"]).resolve()
    if state != settings_path.resolve().parent:
        raise ValueError("phase receipt must remain beside the DESK settings")
    path = state / "runs" / f"{day}__{phase}.json"
    with exclusive_file_lock(state / "cycle.lock"):
        rows = {row["strategy"]: row for row in _ledger_days(state) if row["date"] == day}
        arms = {}
        for arm in ("A", "B"):
            row = rows.get(arm)
            if row is None:
                arms[arm] = "MISSING"
            elif "INPUT_MISSING" in (row.get("entry_review"), row.get("holdings_review")):
                arms[arm] = "INPUT_MISSING"
            elif phase == "morning":
                arms[arm] = "NOT_SCHEDULED" if row.get("entry_review") == "NOT_SCHEDULED" else "FROZEN"
            else:
                arms[arm] = "RECONCILED" if row.get("reconciliation", {}).get("status") == "RECONCILED" else "PENDING"
        status = result["status"] if result.get("date") == day else "PHASE_RESULT_INVALID"
        capture_issues = set()
        for capture in result.get("captures", []):
            code = capture.get("previous_status", capture.get("status"))
            if code in CAPTURE_ISSUES:
                market = capture.get("market")
                prefix = f"KRX_{market}_" if market in MARKETS else "KRX_"
                capture_issues.add(prefix + code)
        good = {"FROZEN", "ALREADY_FROZEN", "PENDING_OFFICIAL_PRICES", "SETTLED", "ALREADY_SETTLED"}
        if path.is_file():
            previous = _read_object(path)
            if previous.get("date") == day and previous.get("phase") == phase and previous.get("status") in good:
                if status not in good or previous.get("arms") == arms:
                    return
        record = {
            "schema_version": 1, "date": day, "phase": phase, "status": status, "arms": arms,
            "started_at": started_at.isoformat(), "finished_at": finished_at.isoformat(),
            "capture_issues": sorted(capture_issues),
        }
        path.parent.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(prefix=".paper-phase-", dir=path.parent) as temporary:
            draft = Path(temporary) / path.name
            draft.write_text(json.dumps(record, ensure_ascii=True) + "\n", encoding="utf-8")
            os.replace(draft, path)

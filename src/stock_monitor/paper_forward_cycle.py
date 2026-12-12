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
from stock_monitor.paper_forward_source import MARKETS, _calendar
from stock_monitor.paper_ledger import KST, PAPER_END, PAPER_START, _date, _timestamp


CAPTURE_START = time(8, 45)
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
        "eligibility_file_exists": "eligibility" in _evidence(state, probe_day),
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
    evidence = _evidence(state, day)
    return {
        "schema_version": 1, "mode": "FORWARD_PAPER", "date": day, "calendar": settings["calendar"],
        "markets": markets, "eligibility": evidence.get("eligibility", {}), "halts": evidence.get("halts", {}),
    }


def _forward_phase(settings: dict, state: Path, day: str, basis: str, phase: str, clock, writer) -> dict:
    manifest = _manifest(settings, state, day, basis, phase)
    if not manifest["markets"]:
        return {"status": "PENDING_OFFICIAL_PRICES" if phase == "settle" else "INPUT_MISSING", "date": day}
    if phase == "freeze" and not manifest["eligibility"] and not _ledger_days(state):
        return {"status": "INPUT_MISSING", "date": day, "reason": "first-session candidate evidence is absent"}
    with TemporaryDirectory(prefix="paper-evidence-", dir=state) as temporary:
        path = Path(temporary) / "dated-evidence.json"
        path.write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
        try:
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


def _collect(settings: dict, state: Path, session: dict, basis: str, clock, capture, load_credentials) -> list[dict]:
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
    for market in needed:
        result = capture(
            market=market, run_day=_date(session["date"]), basis_day=_date(basis),
            opens_at=_timestamp(session["open_at"]), archive_dir=archive, attempts_dir=state / "attempts",
            auth_key=auth_key, base_url=base_url, timeout_seconds=timeout, clock=clock,
        )
        results.append(result)
    return results


def run_cycle(phase: str, settings_path: Path, *, collect: bool = False,
              clock=lambda: datetime.now(KST), capture=capture_previous_market,
              writer=run_forward, load_credentials=_krx_credentials) -> dict:
    """Coordinate T+1 settlement, then today's freeze, without repricing a missed day."""
    settings = _read_object(settings_path)
    if settings.get("schema_version") != 1:
        raise ValueError("expected Paper morning settings schema_version 1")
    if collect and phase not in {"morning", "final-settle"}:
        raise ValueError("provider capture is allowed only in the verified morning window")
    state = Path(settings["state_dir"]).resolve()
    history = Path(settings["history_archive"]).resolve()
    if state == history or state in history.parents or history in state.parents:
        raise ValueError("Paper cycle state must be separate from the historical market archive")
    now = _now(clock)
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
            freeze = _forward_phase(settings, state, day, basis, "freeze", clock, writer)
        return {"status": freeze["status"], "date": day, "basis_day": basis,
                "captures": captures, "settlements": settlements, "freeze": freeze}

"""Supervisor for the isolated signed-book paper research worker."""
import argparse
from contextlib import closing
from datetime import datetime, timedelta
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time

from capture import KST, MING_SYMBOLS, now
from session_clocks import ROLLING, PLAN, REGULAR_OPEN, REGULAR_CLOSE
from assessment import checked_result
from ming_admission import score
from minute_signal_observer import observe_saved, run_provisional_observer
from attempt_evidence import write_attempt_event

HOME = Path(r"__UNCONFIGURED_STOCKMONITOR_ROOT__")
ROOT = HOME / "KRReport-Intraday-Forward"
CALENDAR = HOME / "PaperForward-202612" / "settings.json"
DIR = Path(__file__).resolve().parent
POLL = 10
START_GRACE = 150
PAPER_PAUSE_GRACE = 45
MAX_RESTARTS = 2
MAX_ROLE_STARTS = MAX_RESTARTS + 1
START_ROLES = ("CAPTURE", "PAPER")
APPROVED_SESSIONS = frozenset()  # No private legacy approval in public release.
FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)
APPROVAL_REF_SHA256 = ""  # Public release is unarmed.


def stamp(raw):
    try:
        value = datetime.fromisoformat(raw)
        return value if value.utcoffset() is not None else None
    except (TypeError, ValueError):
        return None


def can_start_collector(proof, snapshot, verified_symbols):
    """Allow saved-minute collection to start on one fresh signed book.

    This proves the approved session/generation and subscription, not six-symbol
    quote coverage. A separate six-symbol gate controls starting the paper worker.
    """
    generation = proof.get("generation")
    approved = proof.get("approvedSymbols")
    ack = stamp(proof.get("ackAt"))
    opened = stamp(snapshot.get("openedAt"))
    session = proof.get("session")
    verified = list(verified_symbols)
    return (proof.get("admission") == "LOCAL_SIGNED_QUOTE_VERIFICATION_REQUIRED"
            and isinstance(generation, str)
            and re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", generation)
            and isinstance(session, str) and snapshot.get("session") == session
            and snapshot.get("state") == "active" and snapshot.get("generation") == generation
            and isinstance(approved, list) and approved == list(MING_SYMBOLS)
            and ack is not None and opened is not None and opened <= ack
            and ack.astimezone(KST).date().isoformat() == session
            and bool(verified) and len(verified) == len(set(verified))
            and all(isinstance(symbol, str) and symbol in approved for symbol in verified))


def restart_reason(at, capture_at, runner_at, runner_state, denied, closing):
    if denied:
        return "SOURCE_HOLD"
    if closing:
        return None
    if capture_at is None or at - capture_at > timedelta(seconds=180):
        return "CAPTURE_STALLED"
    if runner_at is None or at - runner_at > timedelta(seconds=45):
        return "RUNNER_STALLED"
    if runner_state == "paused":
        return "RUNNER_PAUSED"
    return None


def paper_pause_expired(at, paused_at):
    return paused_at is not None and at - paused_at >= timedelta(seconds=PAPER_PAUSE_GRACE)


def read_json(path):
    try:
        value = json.loads(path.read_text(encoding="utf-8-sig"))
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def owned_worker_pids(root_pid):
    # The Windows venv executable is a redirector. The Python process it
    # starts writes the heartbeat under its own PID, not the redirector's.
    owned = {root_pid}
    if os.name != "nt":
        return owned
    import ctypes as c
    from ctypes import wintypes as w

    class ProcessEntry(c.Structure):
        _fields_ = [
            ("size", w.DWORD), ("usage", w.DWORD), ("pid", w.DWORD),
            ("heap", c.c_size_t), ("module", w.DWORD), ("threads", w.DWORD),
            ("parent", w.DWORD), ("priority", w.LONG), ("flags", w.DWORD),
            ("name", w.WCHAR * 260),
        ]

    api = c.WinDLL("kernel32", use_last_error=True)
    api.CreateToolhelp32Snapshot.argtypes = [w.DWORD, w.DWORD]
    api.CreateToolhelp32Snapshot.restype = w.HANDLE
    api.CloseHandle.argtypes = [w.HANDLE]
    handle = api.CreateToolhelp32Snapshot(2, 0)
    if not handle or handle == c.c_void_p(-1).value:
        return owned
    parents = {}
    entry = ProcessEntry()
    entry.size = c.sizeof(entry)
    try:
        for name in ("Process32FirstW", "Process32NextW"):
            method = getattr(api, name)
            method.argtypes = [w.HANDLE, c.POINTER(ProcessEntry)]
            method.restype = w.BOOL
        ok = api.Process32FirstW(handle, c.byref(entry))
        while ok:
            if entry.name.casefold() == "python.exe":
                parents[entry.pid] = entry.parent
            ok = api.Process32NextW(handle, c.byref(entry))
    finally:
        api.CloseHandle(handle)
    while new := {pid for pid, parent in parents.items() if parent in owned} - owned:
        owned.update(new)
    return owned


def capture_state(db_file, day, pids, started_after=None):
    if not db_file.is_file():
        return None, None, False
    try:
        with closing(sqlite3.connect(db_file.resolve().as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
            denied = db.execute("SELECT 1 FROM requests WHERE session=? AND status IN ('401','403','429') LIMIT 1",
                                (day,)).fetchone()
            row = db.execute("SELECT pid, heartbeat FROM monitoring WHERE session=?", (day,)).fetchone()
            last_bar = db.execute("SELECT MAX(received) FROM confirmed_bars WHERE session=?", (day,)).fetchone()
            checked = now()
            heartbeat = stamp(row[1]) if row and row[0] in pids else None
            if heartbeat is not None and (heartbeat > checked or
                    (started_after is not None and heartbeat < started_after)):
                heartbeat = None
            received = stamp(last_bar[0]) if last_bar else None
            return (heartbeat if heartbeat and heartbeat <= checked else None,
                    received if received and received <= checked else None, bool(denied))
    except sqlite3.Error:
        return None, None, False


def publish(path, **payload):
    # A Windows reader can deny rename briefly. Retain the last complete status.
    fd, name = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    tmp = Path(name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(json.dumps(payload, ensure_ascii=True) + "\n")
            stream.flush()
            os.fsync(stream.fileno())
        delays = (0.025, 0.05, 0.1, 0.2, 0.4, 0.8)
        for attempt in range(len(delays) + 1):
            try:
                os.replace(tmp, path)
                return
            except OSError as exc:
                if getattr(exc, "winerror", None) not in (5, 32, 33) or attempt == len(delays):
                    raise
                time.sleep(delays[attempt])
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            # Cleanup must not replace the original publication error.
            pass


def _bounded_json(path, limit=262_144):
    try:
        if not path.is_file() or path.stat().st_size > limit:
            return None
        value = json.loads(path.read_text(encoding="utf-8-sig"))
        return value if isinstance(value, dict) else None
    except (OSError, ValueError):
        return None


def approved_receive_only_generation(fixed, generation, day, opened_from, opened_before, at):
    """Bind late signed quotes to the one R4 attempt opened inside its approved window."""
    if (day != "2026-12-28" or not isinstance(generation, str) or not isinstance(at, datetime)
            or at.utcoffset() is None or not isinstance(opened_from, datetime)
            or not isinstance(opened_before, datetime) or opened_from.utcoffset() is None
            or opened_before.utcoffset() is None):
        return False
    at = at.astimezone(KST)
    lower, upper = opened_from.astimezone(KST), opened_before.astimezone(KST)
    if at.date().isoformat() != day or not lower < upper:
        return False
    used_path = fixed / "shadow-ws-recovery-20261228.used"
    decision_path = fixed / "shadow-ws-recovery-20261228.json"
    used, decision = _bounded_json(used_path), _bounded_json(decision_path)
    retained_path = fixed / "shadow-ws-20261228-retained.hold"
    if (not used or not decision or os.path.lexists(fixed / "shadow-ws-unverified-close.hold")
            or not retained_path.is_file()):
        return False
    try:
        decision_sha = hashlib.sha256(decision_path.read_bytes()).hexdigest()
        retained_sha = hashlib.sha256(retained_path.read_bytes()).hexdigest()
    except OSError:
        return False
    pid = used.get("pid")
    decision_ref = decision.get("operatorDecisionRef")
    if (used.get("session") != day or used.get("attemptId") != generation
            or type(pid) is not int or pid <= 0 or used.get("decisionSha256") != decision_sha
            or used.get("priorClose") != "UNVERIFIED" or used.get("brokerConnections") is not None
            or used.get("tokenGrant") is not False
            or decision.get("session") != day or decision.get("priorClose") != "UNVERIFIED"
            or decision.get("brokerConnections") is not None or decision.get("tokenGrant") is not False
            or type(decision.get("maxOpenAttempts")) is not int or decision.get("maxOpenAttempts") != 1
            or decision.get("acceptPossibleEviction") is not True or not isinstance(decision_ref, str)
            or hashlib.sha256(decision_ref.encode("utf-8")).hexdigest() != APPROVAL_REF_SHA256
            or decision.get("holdSha256") != retained_sha):
        return False
    active = _bounded_json(fixed / "shadow-ws-attempt.active")
    owner = _bounded_json(fixed / f"shadow-ws-owner-{day}.json")
    if any(mark is None or mark.get("session") != day or mark.get("pid") != pid
           or mark.get("attemptId") != generation for mark in (active, owner)):
        return False
    journal = fixed / f"shadow-ws-events-{day}.jsonl"
    try:
        raw = journal.read_bytes()
        if len(raw) > 262_144:
            return False
        events = [json.loads(line) for line in raw.decode("utf-8-sig").splitlines() if line.strip()]
    except (OSError, UnicodeError, ValueError):
        return False
    if not events or not all(isinstance(event, dict) for event in events):
        return False
    group = [event for event in events if event.get("attemptId") == generation]
    if not group or events[-1].get("attemptId") != generation:
        return False
    stages = [event.get("stage") for event in group
              if event.get("stage") in {"reserved", "open", "declare", "ack", "pilot", "close"}]
    if stages != ["reserved", "open", "declare", "ack", "pilot", "declare", "ack"]:
        return False
    times = []
    for index, event in enumerate(group):
        checked = stamp(event.get("checkedAt"))
        if (event.get("session") != day or event.get("ownerPid") != pid
                or (index and event.get("generation") != generation)
                or checked is None or checked.astimezone(KST).date().isoformat() != day
                or checked.astimezone(KST) > at):
            return False
        times.append(checked.astimezone(KST))
    if times != sorted(times) or not lower <= times[1] < upper:
        return False
    reserved, opened, first_send, first_ack, pilot, full_send, full_ack = [
        event for event in group if event.get("stage") in {"reserved", "open", "declare", "ack", "pilot"}
    ]
    topics = ["orderbook:kr:" + symbol for symbol in MING_SYMBOLS]
    if (first_send.get("requested") != 1 or first_ack.get("requested") != 1
            or full_send.get("requested") != len(MING_SYMBOLS)
            or full_ack.get("requested") != len(MING_SYMBOLS)
            or first_send.get("id") != first_ack.get("id")
            or full_send.get("id") != full_ack.get("id")
            or first_send.get("id") == full_send.get("id")
            or first_ack.get("subscribed") != topics[:1] or first_ack.get("rejected") != []
            or sorted(full_ack.get("subscribed", [])) != sorted(topics)
            or full_ack.get("rejected") != [] or pilot.get("symbol") != MING_SYMBOLS[0]):
        return False
    first_ack_at, source_at, pilot_at = (stamp(first_ack.get("checkedAt")), stamp(pilot.get("sourceAt")),
                                         stamp(pilot.get("checkedAt")))
    pilot_ack_at = stamp(pilot.get("ackAt"))
    return bool(first_ack_at and source_at and pilot_at and pilot_ack_at
                and times[2] <= pilot_ack_at.astimezone(KST) <= times[3]
                and pilot_ack_at < source_at <= pilot_at
                and (pilot_at - source_at).total_seconds() <= 4)


def persist_signal_observation(lane, observation):
    folder = lane / "observation-only"
    folder.mkdir(parents=True, exist_ok=True)
    latest_path = folder / "latest.json"
    previous = read_json(latest_path)
    at = stamp(observation.get("checkedAt"))
    previous_recorded = stamp(previous.get("historyRecordedAt"))
    transition = previous.get("overallState") != observation.get("overallState")
    due = transition or previous_recorded is None or at is None or at - previous_recorded >= timedelta(seconds=60)
    payload = dict(observation)
    if due:
        payload["historyRecordedAt"] = at.isoformat(timespec="milliseconds") if at else None
    elif previous_recorded:
        payload["historyRecordedAt"] = previous_recorded.isoformat(timespec="milliseconds")
    publish(latest_path, **payload)
    if due:
        summary = {key: observation.get(key) for key in (
            "kind", "session", "checkedAt", "overallState", "reason", "signalCount",
            "eligibleSymbols", "expectedSymbols", "timing", "providerCalls", "persistentPaperOrders",
            "simulatedFills", "formalABEligible", "fillEligible")}
        summary["symbolStates"] = {symbol: row.get("state") for symbol, row in
                                   observation.get("bySymbol", {}).items() if isinstance(row, dict)}
        encoded = (json.dumps(summary, ensure_ascii=True, allow_nan=False) + "\n").encode("utf-8")
        with (folder / "history.jsonl").open("ab") as stream:
            stream.write(encoded)
            stream.flush()
            os.fsync(stream.fileno())
    return {"state": observation.get("overallState"), "reason": observation.get("reason"),
            "checkedAt": observation.get("checkedAt"), "path": str(latest_path)}


def listening(port):
    with socket.socket() as probe:
        probe.settimeout(0.3)
        return probe.connect_ex(("127.0.0.1", port)) == 0


def launch(path, *args, log):
    with log.open("ab") as stream:
        # Use the base interpreter directly so Popen.pid is the actual worker.
        return subprocess.Popen([sys._base_executable, "-I", "-B", "-c",
                                 "import sys,runpy;sys.path.insert(0,sys.argv.pop(1));"
                                 "sys.argv=sys.argv[1:];runpy.run_path(sys.argv[0],run_name='__main__')",
                                 str(DIR), str(DIR / path), *map(str, args)],
                                stdin=subprocess.DEVNULL, stdout=stream, stderr=stream, creationflags=FLAGS)


def pause_details(row):
    phase=row.get("pausePhase")
    safe_phase=phase if phase in {"live-status.json","assessment.json","close.json","clock","relay","strategy","startup"} else None
    cause=row.get("pauseReason")
    safe_cause=cause if isinstance(cause,str) and re.fullmatch(r"[A-Za-z0-9_.-]{1,64}",cause) else None
    detail=row.get("pauseDetail")
    operation=detail.split(":",1)[0] if isinstance(detail,str) else None
    return {"firstPauseClass":safe_cause,"firstPausePhase":safe_phase,
            "firstPauseOperation":operation if operation in ("replace","write_or_flush") else None,
            "firstPauseErrno":row.get("pauseErrno") if type(row.get("pauseErrno")) is int else None,
            "firstPauseWinerror":row.get("nativeError") if type(row.get("nativeError")) is int else None}


def stop_many(processes):
    for process in reversed(processes):
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(5)


def record_owner_repair(lane, previous, day):
    # A single manually requested restart after deploying the PID fix.
    # Preserve the old receipt and the consumed automatic restart budget.
    if (previous.get("session"), previous.get("state"), previous.get("reason"), previous.get("restarts")) != (
            day, "RESTART_LIMIT", "CAPTURE_STALLED", MAX_RESTARTS):
        return False
    try:
        with (lane / "owner-repair-resume.json").open("x", encoding="utf-8") as file:
            json.dump({"session": day, "at": now().isoformat(), "prior": previous}, file)
    except FileExistsError:
        return False
    return True


def load_role_attempts(lane, previous, day):
    prior_restarts = previous.get("restarts", 0)
    if type(prior_restarts) is not int or not 0 <= prior_restarts <= MAX_RESTARTS:
        return None
    saved = previous.get("roleAttempts", {})
    if (not isinstance(saved, dict) or any(key not in START_ROLES for key in saved)
            or any(type(value) is not int or not 0 <= value <= MAX_ROLE_STARTS for value in saved.values())):
        return None
    counts = {role: int(saved.get(role, 0)) for role in START_ROLES}
    legacy_count = 0
    for attempt in range(1, MAX_ROLE_STARTS + 1):
        path = lane / ("launch-%d.claim" % attempt)
        if not os.path.lexists(path):
            continue
        try:
            info = path.lstat()
            if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode) or info.st_size > 4096:
                legacy_count = MAX_ROLE_STARTS
                continue
            claim = read_json(path)
            if (claim.get("session") != day or claim.get("attempt") != attempt
                    or claim.get("role") not in START_ROLES):
                legacy_count = MAX_ROLE_STARTS
            else:
                # R5 used one shared claim for a paired capture/worker start.
                # Count it against both roles to avoid refunding the old budget.
                legacy_count = max(legacy_count, attempt)
        except OSError:
            legacy_count = MAX_ROLE_STARTS
    for role in START_ROLES:
        attempts = []
        for attempt in range(1, MAX_ROLE_STARTS + 1):
            path = lane / ("launch-%s-%d.claim" % (role, attempt))
            if not os.path.lexists(path):
                continue
            try:
                info = path.lstat()
                if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode) or info.st_size > 4096:
                    attempts.append(MAX_ROLE_STARTS)
                    continue
                claim = read_json(path)
                if (claim.get("session") != day or claim.get("role") != role
                        or claim.get("attempt") != attempt or claim.get("stage") != "RESERVED_BEFORE_DISPATCH"):
                    attempts.append(MAX_ROLE_STARTS)
                else:
                    attempts.append(attempt)
            except OSError:
                attempts.append(MAX_ROLE_STARTS)
        if attempts:
            count = max(attempts)
            if sorted(attempts) != list(range(1, count + 1)):
                count = MAX_ROLE_STARTS
            counts[role] = max(counts[role], count)
        counts[role] = max(counts[role], legacy_count)
    if not saved and not legacy_count and previous.get("state") in {
        "STARTING", "RUNNING_NO_VERIFIED_RELAY", "RESTARTING_PAPER_WORKER", "RESTART_LIMIT",
    }:
        fallback = min(MAX_ROLE_STARTS, prior_restarts + 1)
        for role in START_ROLES:
            counts[role] = max(counts[role], fallback)
    return counts


def run(session, *, resume_owner_repair=False, proof_gate=None, paper_proof_gate=None,
        proof_root=None, proof_open_from=None, proof_open_before=None):
    started = now()
    day = started.date().isoformat()
    opens, closes = stamp(session.get("open_at")), stamp(session.get("close_at"))
    if not opens or not closes or session.get("date", day) != day:
        return "UNSUPPORTED_SESSION"
    opens, closes = opens.astimezone(KST), closes.astimezone(KST)
    if (opens.date() != started.date() or closes.date() != started.date()
            or opens.strftime("%H%M%S") != REGULAR_OPEN or closes.strftime("%H%M%S") != REGULAR_CLOSE):
        return "UNSUPPORTED_SESSION"
    cutoff = closes - timedelta(minutes=10)
    if not opens <= started < cutoff:
        return "OUTSIDE_SESSION"

    lane = ROOT / ("supervised-" + day)
    lane.mkdir(parents=True, exist_ok=True)
    feed, output = lane / "forward.sqlite3", lane / "research"
    status = lane / "supervisor.json"
    previous = read_json(status) if status.exists() else {}
    if status.exists() and previous.get("session") != day:
        return "INVALID_SUPERVISOR_STATE"
    role_attempts = load_role_attempts(lane, previous, day)
    if role_attempts is None:
        return "INVALID_SUPERVISOR_STATE"
    restarts = max(previous.get("restarts", 0), max(0, max(role_attempts.values()) - 1))
    worker_pid = None
    worker_started = None
    capture_process = None
    capture_started = None
    capture_dispatched_at = None
    observation_root = lane / "observation-only"
    first_proof_at = None
    capture_disabled = previous.get("captureDisabled") is True or role_attempts["CAPTURE"] >= MAX_ROLE_STARTS
    paper_disabled = previous.get("paperDisabled") is True or role_attempts["PAPER"] >= MAX_ROLE_STARTS
    paper_dispatched_at = None
    terminal = previous.get("terminalHold") or previous.get("state")
    if terminal not in {"SOURCE_HOLD","RESTART_LIMIT"} or (terminal=="RESTART_LIMIT" and resume_owner_repair):
        terminal=None

    def record(state, reason=None, observation=None):
        nonlocal terminal
        at = now()
        if state in ("SOURCE_HOLD", "RESTART_LIMIT"):
            terminal = state
        window = None
        if proof_open_from is not None and proof_open_before is not None:
            window = {"openFrom": proof_open_from.isoformat(),
                      "openBefore": proof_open_before.isoformat(),
                      "supervisorStartedAt": started.isoformat(),
                      "workerStartedAt": worker_started.isoformat() if worker_started else None,
                      "elapsedSeconds": max(0, (at - started).total_seconds()),
                      "firstFreshProofAt": first_proof_at.isoformat() if first_proof_at else None,
                      "phase": "OPEN_WINDOW" if at < proof_open_before else "RECEIVE_ONLY_AFTER_WINDOW"}
        try:
            publish(status, session=day, updated_at=at.isoformat(), restarts=restarts,
                    terminalHold=terminal,
                    roleAttempts=dict(role_attempts), captureDisabled=capture_disabled, paperDisabled=paper_disabled,
                    state=state, reason=reason, workerPid=worker_pid,
                    observation=observation, firstProofWindow=window)
        except OSError as exc:
            try:
                write_attempt_event(lane,"PAPER" if role_attempts["PAPER"] else "CAPTURE",
                    max(1,role_attempts["PAPER"] or role_attempts["CAPTURE"]),"STATUS_FAILED",
                    session=day,operation="supervisor_publish",failureType=type(exc).__name__,
                    errno=exc.errno,nativeError=getattr(exc,"winerror",None))
            except OSError:
                pass
            return False
        return True

    def finish_capture_attempt(process, reason, supervisor_terminated):
        if process is None:
            return
        before = process.poll()
        ended = now()
        heartbeat, progress, _ = capture_state(
            feed, day, owned_worker_pids(process.pid), capture_dispatched_at)
        try:
            write_attempt_event(lane, "CAPTURE", role_attempts["CAPTURE"], "DECIDED",
                session=day, firstFailureReason=reason, redirectorPid=process.pid,
                exitedBeforePoll=before is not None, observedExitCode=process.returncode,
                lastHeartbeatAt=heartbeat.isoformat() if heartbeat else None,
                heartbeatAgeSeconds=max(0, (ended-heartbeat).total_seconds()) if heartbeat else None,
                durableProgressAt=progress.isoformat() if progress else None,
                supervisorWillTerminate=bool(supervisor_terminated and before is None))
        except OSError:
            # A receipt collision must never prevent required child shutdown.
            pass
        if supervisor_terminated and before is None:
            stop_many([process])
        try:
            write_attempt_event(lane, "CAPTURE", role_attempts["CAPTURE"], "FINISHED",
                session=day, firstFailureReason=reason, redirectorPid=process.pid,
                exitedBeforePoll=before is not None, exitCode=process.returncode,
                lastHeartbeatAt=heartbeat.isoformat() if heartbeat else None,
                heartbeatAgeSeconds=max(0, (ended-heartbeat).total_seconds()) if heartbeat else None,
                durableProgressAt=progress.isoformat() if progress else None,
                supervisorTerminated=bool(supervisor_terminated and before is None),
                supervisorError=None)
        except OSError:
            record("CAPTURE_ATTEMPT_EVIDENCE_FAILED", "IMMUTABLE_RECEIPT_COLLISION")

    def admissible(generation):
        if not generation:
            return False
        if day != "2026-12-28":
            return True
        if proof_open_from is None or proof_open_before is None:
            return False
        return approved_receive_only_generation(
            proof_root or HOME / "PaperRelay", generation, day,
            proof_open_from, proof_open_before, now(),
        )

    def observe_only(reason):
        at = now()
        try:
            observation = observe_saved(feed, session, at)
            summary = persist_signal_observation(lane, observation)
        except Exception as exc:
            observation = {"kind": "R9_SAVED_MINUTE_BREAKOUT_OBSERVATION", "session": day,
                           "checkedAt": at.isoformat(timespec="milliseconds"),
                           "overallState": "ANALYSIS_ERROR", "reason": "READ_OR_PUBLISH_FAILED",
                           "errorType": type(exc).__name__, "providerCalls": 0,
                           "persistentPaperOrders": 0, "simulatedFills": None,
                           "formalABEligible": False, "fillEligible": False}
            summary = {"state": observation["overallState"], "reason": observation["reason"],
                       "checkedAt": observation["checkedAt"], "path": str(observation_root / "latest.json")}
        record("OBSERVATION_ONLY", reason, summary)
        suggested = observation.get("timing", {}).get("recommendedRecheckMs", 5000)
        if type(suggested) not in (int, float) or not 1000 <= suggested <= 10_000:
            suggested = 5000
        if proof_open_before and at<proof_open_before and first_proof_at is None and not terminal:
            return 1
        return min(POLL, suggested / 1000.0)

    def retry(reason):
        record("RESTARTING_PAPER_WORKER", reason)
        time.sleep(5)
        return True

    # Reserve before dispatch. A supervisor loss between Popen and the next
    # heartbeat must not replenish that role's daily budget.
    def reserve_start(role):
        nonlocal restarts
        if role not in START_ROLES:
            return False
        attempt = role_attempts[role] + 1
        if attempt > MAX_ROLE_STARTS:
            return False
        marker = lane / ("launch-%s-%d.claim" % (role, attempt))
        try:
            with marker.open("xb") as stream:
                payload=dict(session=day,parentPid=os.getpid(),attempt=attempt,
                         role=role,stage="RESERVED_BEFORE_DISPATCH",at=now().isoformat())
                stream.write((json.dumps(payload,separators=(",",":"))+"\n").encode())
                stream.flush()
                os.fsync(stream.fileno())
        except (FileExistsError, OSError):
            role_attempts[role] = MAX_ROLE_STARTS
            restarts = max(0, max(role_attempts.values()) - 1)
            return False
        role_attempts[role] = attempt
        restarts = max(0, max(role_attempts.values()) - 1)
        try:
            write_attempt_event(lane, role, attempt, "RESERVED", session=day,
                                initialDecision="START_RESERVED", firstFailureReason=None,
                                supervisorPid=os.getpid())
        except OSError:
            # The launch claim stays consumed. Do not dispatch without evidence.
            return False
        return record("START_RESERVED",role)

    if resume_owner_repair and not record_owner_repair(lane, previous, day):
        return "OWNER_REPAIR_NOT_ELIGIBLE"
    try:
        while now() < cutoff:
            if terminal:
                if proof_gate:
                    time.sleep(observe_only("PRIOR_" + terminal))
                    continue
                return terminal
            if capture_disabled:
                record("RESTART_LIMIT", "CAPTURE_ROLE_ATTEMPTS_EXHAUSTED")
                if proof_gate:
                    time.sleep(observe_only("CAPTURE_ROLE_ATTEMPTS_EXHAUSTED"))
                    continue
                return "RESTART_LIMIT"
            if paper_disabled and capture_process is not None:
                # Continue ownership and source monitoring even after PAPER is terminal.
                current_at=now()
                heart,bar,source_denied=capture_state(feed,day,owned_worker_pids(capture_process.pid),capture_dispatched_at)
                cap_reason=None
                if source_denied:
                    cap_reason="SOURCE_HOLD"
                elif capture_process.poll() is not None:
                    cap_reason="CAPTURE_CHILD_EXITED"
                elif time.monotonic()-capture_started>=START_GRACE:
                    if heart is None or current_at-heart>timedelta(seconds=180):
                        cap_reason="CAPTURE_STALLED"
                    elif current_at-opens>timedelta(minutes=6) and (bar is None or current_at-bar>timedelta(minutes=5)):
                        cap_reason="MINUTE_DATA_STALLED"
                if cap_reason:
                    finish_capture_attempt(capture_process,cap_reason,capture_process.poll() is None)
                    capture_process=None
                    capture_disabled=True
                    record("SOURCE_HOLD" if source_denied else "RESTART_LIMIT",cap_reason)
                    return cap_reason
                record("PAPER_RESTART_LIMIT", "PAPER_ROLE_ATTEMPTS_EXHAUSTED")
                if proof_gate:
                    time.sleep(observe_only("PAPER_ROLE_ATTEMPTS_EXHAUSTED"))
                    continue
                return "RESTART_LIMIT"
            if paper_disabled and capture_process is None and not proof_gate:
                record("PAPER_RESTART_LIMIT", "PAPER_ROLE_ATTEMPTS_EXHAUSTED")
                return "RESTART_LIMIT"
            if capture_process is not None and capture_process.poll() is not None:
                finish_capture_attempt(capture_process,"CAPTURE_CHILD_EXITED",False)
                capture_process = None
                capture_dispatched_at = None
                if not retry("CAPTURE_CHILD_EXITED"):
                    return "RESTART_LIMIT"
            generation = proof_gate(cutoff) if proof_gate else None
            if proof_gate and not admissible(generation) and not ROLLING:
                if day != "2026-12-28":
                    record("SIGNED_QUOTE_HOLD", "NO_CURRENT_SIGNED_GENERATION_BEFORE_CAPTURE")
                    return "SIGNED_QUOTE_HOLD"
                if generation:
                    reason = "R4_GENERATION_NOT_BOUND_TO_APPROVED_ATTEMPT"
                elif proof_open_before is not None and now() >= proof_open_before:
                    reason = "R4_FIRST_PROOF_WINDOW_EXPIRED_RECEIVE_ONLY"
                else:
                    reason = "R4_FIRST_PROOF_WINDOW_PENDING"
                time.sleep(observe_only(reason))
                continue
            if proof_gate and generation and first_proof_at is None:
                first_proof_at = now()

            if listening(9026):
                time.sleep(observe_only("PAPER_WORKER_PORT_IN_USE"))
                continue
            if capture_process is None:
                if feed.is_file() and capture_state(feed, day, set())[2]:
                    record("SOURCE_HOLD", "SAVED_CAPTURE_HAS_401_403_OR_429")
                    return "SOURCE_HOLD"
                if listening(9015):
                    time.sleep(observe_only("CAPTURE_PORT_IN_USE_READ_ONLY"))
                    continue
                if not reserve_start("CAPTURE"):
                    capture_disabled = True
                    paper_disabled = True
                    record("RESTART_LIMIT", "CAPTURE_ROLE_ATTEMPTS_EXHAUSTED")
                    if proof_gate:
                        time.sleep(observe_only("CAPTURE_ROLE_ATTEMPTS_EXHAUSTED"))
                        continue
                    return "RESTART_LIMIT"
                try:
                    capture_dispatched_at = now()
                    capture_process = launch("capture.py", "--session", day, "--db", feed,
                                             log=lane/"capture.log")
                    capture_started=time.monotonic()
                except OSError as exc:
                    capture_dispatched_at = None
                    try:
                        write_attempt_event(lane, "CAPTURE", role_attempts["CAPTURE"], "FINISHED",
                                            session=day, firstFailureReason="CAPTURE_START_FAILED",
                                            pid=None, exitedBeforePoll=None, exitCode=None,
                                            lastHeartbeatAt=None, heartbeatAgeSeconds=None,
                                            durableProgressAt=None, supervisorTerminated=False,
                                            supervisorError=type(exc).__name__)
                    except OSError:
                        pass
                    retry("CAPTURE_START_FAILED_" + type(exc).__name__)
                    continue
                try:
                    write_attempt_event(lane, "CAPTURE", role_attempts["CAPTURE"], "DISPATCHED",
                                        session=day, pid=capture_process.pid, supervisorPid=os.getpid())
                except OSError:
                    finish_capture_attempt(capture_process, "CAPTURE_ATTEMPT_EVIDENCE_FAILED", True)
                    capture_process = None
                    capture_dispatched_at = None
                    retry("CAPTURE_ATTEMPT_EVIDENCE_FAILED")
                    continue
                for _ in range(16):
                    if feed.is_file() or capture_process.poll() is not None or now() >= cutoff:
                        break
                    time.sleep(1)
            if proof_gate:
                current = proof_gate(cutoff)
                if current != generation or not admissible(current):
                    if not ROLLING and day != "2026-12-28":
                        record("SIGNED_QUOTE_HOLD", "GENERATION_CHANGED_OR_FRESH_PROOF_MISSING_AFTER_CAPTURE_WAIT")
                        return "SIGNED_QUOTE_HOLD"
                    time.sleep(observe_only("GENERATION_CHANGED_OR_FRESH_PROOF_MISSING_AFTER_CAPTURE_WAIT"))
                    continue
            if capture_process is None or capture_process.poll() is not None:
                if capture_process is not None:
                    finish_capture_attempt(capture_process, "CAPTURE_CHILD_EXITED", False)
                reason = "CAPTURE_CHILD_EXITED"
                capture_process = None
                capture_dispatched_at = None
                if not retry(reason):
                    return "RESTART_LIMIT"
                time.sleep(observe_only(reason))
                continue
            if paper_proof_gate:
                paper_generation = paper_proof_gate(cutoff)
                if paper_generation != generation:
                    reason = ("PAPER_SIX_SYMBOL_SIGNED_COVERAGE_PENDING" if paper_generation is None
                              else "PAPER_GENERATION_CHANGED_OR_UNAPPROVED")
                    time.sleep(observe_only(reason))
                    continue
            if not feed.is_file():
                if time.monotonic()-capture_started>=START_GRACE:
                    finish_capture_attempt(capture_process, "CAPTURE_FEED_NOT_READY", True)
                    capture_process=None
                    retry("CAPTURE_FEED_NOT_READY")
                    continue
                time.sleep(observe_only("CAPTURE_FEED_NOT_READY"))
                continue
            worker_pid = None
            worker_args = ["--session", day, "--feed", feed, "--output", output]
            if proof_gate:
                worker_args.extend(["--approved-generation", generation])
            if paper_disabled:
                time.sleep(observe_only("PAPER_ROLE_ATTEMPTS_EXHAUSTED"))
                continue
            if not reserve_start("PAPER"):
                paper_disabled = True
                record("PAPER_RESTART_LIMIT", "PAPER_ROLE_ATTEMPTS_EXHAUSTED")
                if proof_gate:
                    time.sleep(observe_only("PAPER_ROLE_ATTEMPTS_EXHAUSTED"))
                    continue
                return "RESTART_LIMIT"
            try:
                paper_dispatched_at = now()
                worker = launch("hypothetical.py", *worker_args, log=lane/"research.log")
                worker_started=now()
            except OSError as exc:
                paper_dispatched_at = None
                try:
                    write_attempt_event(lane, "PAPER", role_attempts["PAPER"], "FINISHED",
                                        session=day, firstFailureReason="PAPER_START_FAILED",
                                        pid=None, exitedBeforePoll=None, exitCode=None,
                                        lastHeartbeatAt=None, heartbeatAgeSeconds=None,
                                        durableProgressAt=None, supervisorTerminated=False,
                                        supervisorError=type(exc).__name__)
                except OSError:
                    pass
                if capture_process.poll() is not None:
                    finish_capture_attempt(capture_process, "CAPTURE_CHILD_EXITED_DURING_PAPER_START", False)
                    capture_process = None
                    capture_dispatched_at = None
                retry("PAPER_WORKER_START_FAILED_" + type(exc).__name__)
                continue
            try:
                write_attempt_event(lane, "PAPER", role_attempts["PAPER"], "DISPATCHED",
                                    session=day, pid=worker.pid, supervisorPid=os.getpid())
            except OSError:
                before = worker.poll()
                stop_many([worker])
                try:
                    write_attempt_event(lane, "PAPER", role_attempts["PAPER"], "FINISHED",
                        session=day, firstFailureReason="PAPER_ATTEMPT_EVIDENCE_FAILED", pid=worker.pid,
                        exitedBeforePoll=before is not None, exitCode=worker.returncode,
                        lastHeartbeatAt=None, heartbeatAgeSeconds=None, durableProgressAt=None,
                        supervisorTerminated=before is None, supervisorError=None)
                except OSError:
                    pass
                paper_dispatched_at = None
                retry("PAPER_ATTEMPT_EVIDENCE_FAILED")
                continue
            warm = time.monotonic() + START_GRACE
            reason = None
            paper_pause_started = None
            paper_pause_reason = None
            result = None
            last_capture_at = None
            last_bar_at = None
            last_runner_at = None
            last_valid_runner_at = None
            last_valid_runner_pid = None
            first_pause_details = {}
            last_valid_capture_at = None
            last_valid_bar_at = None
            last_state = None
            try:
                record("STARTING")
                while now() <= cutoff + timedelta(seconds=45):
                    at = now()
                    capture_at, bar_at, denied = capture_state(
                        feed, day, owned_worker_pids(capture_process.pid), capture_dispatched_at)
                    last_capture_at, last_bar_at = capture_at, bar_at
                    if capture_at is not None:
                        last_valid_capture_at = capture_at
                    if bar_at is not None:
                        last_valid_bar_at = bar_at
                    raw = read_json(output/"live-status.json")
                    runner_at = stamp(raw.get("generated"))
                    same_worker = (raw.get("session") == day and raw.get("pid") in owned_worker_pids(worker.pid)
                                   and runner_at is not None and paper_dispatched_at is not None
                                   and paper_dispatched_at <= runner_at <= at
                                   and runner_at.date().isoformat() == day)
                    if same_worker:
                        worker_pid = raw["pid"]
                    state = raw.get("state") if same_worker else None
                    runner_at = runner_at if same_worker else None
                    last_runner_at, last_state = runner_at, state
                    if runner_at is not None and same_worker:
                        last_valid_runner_at = runner_at
                        last_valid_runner_pid = raw["pid"]
                    relay = raw.get("relay", {}).get("state") if same_worker else None
                    if denied:
                        reason = "SOURCE_HOLD"
                        break
                    if state == "closed" and at >= cutoff and (output/"close.json").is_file():
                        close_snapshot = read_json(output/"close.json")
                        report = read_json(output/"assessment.json")
                        if (not report or close_snapshot.get("session") != day or close_snapshot.get("pid") != worker_pid
                                or close_snapshot.get("state") != "closed" or report != close_snapshot.get("assessment")
                                or report != raw.get("assessment") or report.get("generated") != raw.get("generated")):
                            result = "CLOSED_RELAY_UNVERIFIED"
                        else:
                            result = checked_result(report, day, worker_pid, at, closed=True)
                        record(result, None if result == "CLOSED" else result)
                        return result
                    if at >= cutoff:
                        time.sleep(POLL)
                        continue
                    if capture_process.poll() is not None or worker.poll() is not None:
                        reason = "CHILD_EXITED"
                    elif state == "paused":
                        if paper_pause_started is None:
                            paper_pause_started = at
                            raw_pause = raw.get("pauseReason")
                            if not first_pause_details:
                                first_pause_details = pause_details(raw)
                            paper_pause_reason = raw_pause if isinstance(raw_pause, str) and re.fullmatch(
                                r"[A-Za-z0-9_.-]{1,64}", raw_pause) else "UNCLASSIFIED_PAUSE"
                            record("PAPER_PAUSE_GRACE", "PAPER_ONLY", {
                                "firstPauseReason": paper_pause_reason,
                                "runnerPid": worker_pid,
                                "captureHeartbeatAt": capture_at.isoformat() if capture_at else None,
                                "runnerHeartbeatAt": runner_at.isoformat() if runner_at else None,
                                "durableProgressAt": bar_at.isoformat() if bar_at else None,
                            })
                        if capture_at is None or at - capture_at > timedelta(seconds=180):
                            reason = "CAPTURE_STALLED"
                        elif (at - opens > timedelta(minutes=6) and
                              (bar_at is None or at - bar_at > timedelta(minutes=5))):
                            reason = "MINUTE_DATA_STALLED"
                        elif paper_pause_expired(at, paper_pause_started):
                            reason = "PAPER_PAUSE_TIMEOUT"
                        elif proof_gate:
                            pause_generation = proof_gate(cutoff)
                            if pause_generation != generation or not admissible(pause_generation):
                                reason = "PAPER_PAUSE_PROOF_STALE"
                            elif paper_proof_gate and paper_proof_gate(cutoff) != generation:
                                reason = "PAPER_PAUSE_SIX_SYMBOL_PROOF_STALE"
                        elif paper_proof_gate and paper_proof_gate(cutoff) != generation:
                            reason = "PAPER_PAUSE_SIX_SYMBOL_PROOF_STALE"
                        if not reason:
                            time.sleep(POLL)
                            continue
                    elif paper_pause_started is not None:
                        if (state is None and last_valid_runner_at is not None and
                                at - last_valid_runner_at < timedelta(seconds=45) and
                                capture_at is not None and at - capture_at <= timedelta(seconds=180)):
                            time.sleep(POLL)
                            continue
                        resumed = (state == "running" and runner_at is not None and
                                   at - runner_at <= timedelta(seconds=45) and
                                   capture_at is not None and at - capture_at <= timedelta(seconds=180))
                        if resumed and proof_gate:
                            resumed_generation = proof_gate(cutoff)
                            resumed = resumed_generation == generation and admissible(resumed_generation)
                        if resumed and paper_proof_gate:
                            resumed = paper_proof_gate(cutoff) == generation
                        if not resumed:
                            reason = "PAPER_PAUSE_RESUME_UNVERIFIED"
                        else:
                            record("PAPER_RESUMED_VERIFIED", "PAPER_ONLY", {
                                "priorPauseReason": paper_pause_reason,
                                "runnerPid": worker_pid,
                                "captureHeartbeatAt": capture_at.isoformat(),
                                "runnerHeartbeatAt": runner_at.isoformat(),
                                "durableProgressAt": bar_at.isoformat() if bar_at else None,
                            })
                            paper_pause_started = None
                            paper_pause_reason = None
                    elif time.monotonic() >= warm:
                        reason = restart_reason(at, capture_at, runner_at, state, False, False)
                        if not reason and at - opens > timedelta(minutes=6) and (
                            bar_at is None or at - bar_at > timedelta(minutes=5)
                        ):
                            reason = "MINUTE_DATA_STALLED"
                    if reason:
                        break
                    if capture_at and runner_at and state == "running":
                        result = checked_result(raw.get("assessment"), day, worker_pid, at, closed=False)
                        if not record(result if relay == "active" else "RUNNING_NO_VERIFIED_RELAY", relay):
                            reason="PAPER_STATUS_PUBLISH_FAILED"
                            break
                    time.sleep(POLL)
            except Exception as exc:
                reason = "WORKER_MONITOR_ERROR_" + type(exc).__name__
            finally:
                exit_before_stop = worker.poll()
                ended_at = now()
                try:
                    write_attempt_event(lane, "PAPER", role_attempts["PAPER"], "DECIDED",
                        session=day, firstFailureReason=reason or result or "SUPERVISOR_EXIT",
                        redirectorPid=worker.pid, runnerPid=last_valid_runner_pid, **first_pause_details,
                        paperPauseReason=paper_pause_reason,
                        exitedBeforePoll=exit_before_stop is not None, observedExitCode=worker.returncode,
                        lastRunnerAt=last_valid_runner_at.isoformat() if last_valid_runner_at else None,
                        runnerHeartbeatAgeSeconds=max(0, (ended_at-last_valid_runner_at).total_seconds()) if last_valid_runner_at else None,
                        captureHeartbeatAt=last_valid_capture_at.isoformat() if last_valid_capture_at else None,
                        captureHeartbeatAgeSeconds=max(0, (ended_at-last_valid_capture_at).total_seconds()) if last_valid_capture_at else None,
                        durableProgressAt=last_valid_bar_at.isoformat() if last_valid_bar_at else None,
                        supervisorWillTerminate=exit_before_stop is None)
                except OSError:
                    # Preserve the original safety stop when receipt storage contends.
                    pass
                stop_many([worker])
                try:
                    write_attempt_event(lane, "PAPER", role_attempts["PAPER"], "FINISHED",
                        session=day, firstFailureReason=reason or result or "SUPERVISOR_EXIT",
                        redirectorPid=worker.pid, runnerPid=last_valid_runner_pid, **first_pause_details,
                        lastRunnerAt=last_valid_runner_at.isoformat() if last_valid_runner_at else None,
                        exitedBeforePoll=exit_before_stop is not None,
                        exitCode=worker.returncode,
                        lastHeartbeatAt=last_runner_at.isoformat() if last_runner_at else None,
                        heartbeatAgeSeconds=max(0, (ended_at-last_runner_at).total_seconds()) if last_runner_at else None,
                        durableProgressAt=last_bar_at.isoformat() if last_bar_at else None,
                        captureHeartbeatAt=last_capture_at.isoformat() if last_capture_at else None,
                        supervisorTerminated=exit_before_stop is None,
                        supervisorError=reason if reason and reason.startswith("WORKER_MONITOR_ERROR_") else None)
                except OSError:
                    # Preserve the already-consumed launch claim and fail closed.
                    record("PAPER_ATTEMPT_EVIDENCE_FAILED", "IMMUTABLE_RECEIPT_COLLISION")
            if reason == "SOURCE_HOLD":
                record(reason)
                return reason
            if reason in ("PAPER_STATUS_PUBLISH_FAILED","PAPER_PAUSE_TIMEOUT", "PAPER_PAUSE_PROOF_STALE",
                          "PAPER_PAUSE_SIX_SYMBOL_PROOF_STALE", "PAPER_PAUSE_RESUME_UNVERIFIED"):
                paper_disabled = True
                record("PAPER_PAUSED_LIMIT", reason, {"firstPauseReason": paper_pause_reason,
                                                        "capturePreserved": capture_process is not None})
            if reason in ("CAPTURE_STALLED","MINUTE_DATA_STALLED"):
                finish_capture_attempt(capture_process, reason, True)
                capture_process=None
                capture_dispatched_at = None
            elif capture_process.poll() is not None:
                finish_capture_attempt(capture_process,"CAPTURE_CHILD_EXITED",False)
                capture_process = None
                capture_dispatched_at = None
            if now() >= cutoff:
                record("CLOSE_NOT_VERIFIED")
                return "CLOSE_NOT_VERIFIED"
            retry(reason)
        record("OBSERVATION_ONLY_SESSION_END", "NO_VERIFIED_PAPER_CLOSE")
        return "OBSERVATION_ONLY"
    finally:
        if capture_process is not None:
            finish_capture_attempt(capture_process, "SUPERVISOR_EXIT", True)


def fresh_ming_generation(fixed, cutoff, read_relay, *, initial_wait_until=None, max_attempts=None,
                          require_all_symbols=False):
    # Re-observe signed data and status at every start/restart boundary.
    deadline = min(cutoff, initial_wait_until) if initial_wait_until is not None else None
    attempts = max_attempts if max_attempts is not None else (151 if deadline is not None else 7)
    if type(attempts) is not int or attempts < 1:
        raise ValueError("max_attempts must be a positive integer")
    for attempt in range(attempts):
        at = now()
        if at >= cutoff or (deadline is not None and at >= deadline):
            break
        if os.path.lexists(fixed / "shadow-ws-unverified-close.hold"):
            break
        proof = score(fixed)
        if proof["admission"] == "OWNER_CONFLICT_OR_STOP":
            break
        if proof["admission"] == "LOCAL_SIGNED_QUOTE_VERIFICATION_REQUIRED":
            snapshot = read_relay(0)
            if os.path.lexists(fixed / "shadow-ws-unverified-close.hold") or (deadline is not None and now() >= deadline):
                break
            latest = score(fixed)
            if latest["admission"] == "OWNER_CONFLICT_OR_STOP":
                break
            at = now()
            if at >= cutoff or (deadline is not None and at >= deadline) or os.path.lexists(fixed / "shadow-ws-unverified-close.hold"):
                break
            ack = stamp(latest.get("ackAt"))
            approved = latest.get("approvedSymbols")
            verified = [book.get("symbol") for book in snapshot.get("books", [])
                        if book.get("state") == "fresh_collect_only"
                        and isinstance(approved, list) and book.get("symbol") in approved
                        and (source := stamp(book.get("sourceAt"))) is not None
                        and ack is not None and source > ack
                        and timedelta(0) <= at - source <= timedelta(seconds=4)]
            complete = (len(verified) == len(MING_SYMBOLS) and set(verified) == set(MING_SYMBOLS))
            if (at < cutoff and (not require_all_symbols or complete)
                    and latest.get("generation") == proof["generation"]
                    and latest.get("approvedSymbols") == proof.get("approvedSymbols")
                    and sorted(latest.get("approvedSymbols") or []) == sorted(MING_SYMBOLS)
                    and can_start_collector(latest, snapshot, verified)):
                return latest["generation"]
        if attempt + 1 < attempts:
            if deadline is None:
                time.sleep(1)
            else:
                remaining = (deadline - now()).total_seconds()
                if remaining <= 0:
                    break
                time.sleep(min(1, remaining))
    return None


def main():
    global ROOT, CALENDAR
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--ming-live-paper", action="store_true")
    parser.add_argument("--resume-owner-repair", action="store_true")
    args = parser.parse_args()
    host = socket.gethostname().upper()
    proof_gate = None
    if host == "UNCONFIGURED_OPERATOR":
        base = Path(os.environ.get("LOCALAPPDATA", str(Path.home() / "AppData" / "Local")))
        fixed = base / "StockMonitor" / "PaperRelay"
        if args.check:
            configured = Path(os.environ.get("KR_PAPER_PROOF_DIR", str(fixed)))
            print(json.dumps(score(configured), ensure_ascii=True))
            return 0
        if not args.ming_live_paper or args.resume_owner_repair:
            return 2
        ROOT = base / "StockMonitor" / "KRReport-Intraday-Operator"
        CALENDAR = base / "StockMonitor" / "PaperForward-Operator" / "paper-calendar.json"
        from hypothetical import read_relay
        relay_reader = read_relay
        os.environ["KR_PAPER_MING_WORKER"] = "1"
    elif host != "UNCONFIGURED_DEVELOPMENT" or args.ming_live_paper or not args.check:
        return 2
    elif os.environ.get("KR_PAPER_PROOF_DIR"):
        print(json.dumps(score(Path(os.environ["KR_PAPER_PROOF_DIR"])), ensure_ascii=True))
        return 0
    config = read_json(CALENDAR).get("calendar") if not (host=="UNCONFIGURED_OPERATOR" and ROLLING) else {"sessions":[]}
    calendar = config.get("sessions") if isinstance(config, dict) else None
    if not isinstance(calendar, list):
        print("CALENDAR_UNVERIFIED")
        return 2
    if args.check:
        print(json.dumps({"host": "UNCONFIGURED_DEVELOPMENT", "calendar_sessions": len(calendar),
                          "entrypoints": all((DIR/name).is_file() for name in ("capture.py","hypothetical.py")),
                          "node_available": __import__("shutil").which("node") is not None}))
        return 0 if calendar else 2
    day = now().date().isoformat()
    if host=="UNCONFIGURED_OPERATOR" and ROLLING:
        sessions=[{"date":PLAN["session"],"open_at":PLAN["openAt"],"close_at":PLAN["closeAt"]}] if PLAN and PLAN["session"]==day else []
    else:
        sessions = [s for s in calendar if isinstance(s, dict) and s.get("date") == day]
    if len(sessions) != 1 or (not ROLLING and day not in APPROVED_SESSIONS):
        print("SESSION_NOT_APPROVED")
        return 2
    if host == "UNCONFIGURED_OPERATOR":
        opens = stamp(sessions[0].get("open_at"))
        closes = stamp(sessions[0].get("close_at"))
        if not opens or not closes:
            return 2
        wait_until = min(opens + timedelta(seconds=70 + START_GRACE), closes - timedelta(minutes=10))

        def proof_gate(cutoff):
            return fresh_ming_generation(fixed, cutoff, relay_reader, max_attempts=1)

        def paper_proof_gate(cutoff):
            return fresh_ming_generation(fixed, cutoff, relay_reader, max_attempts=1,
                                         require_all_symbols=True)

    with socket.socket() as lock:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            lock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        lock.bind(("127.0.0.1", 9028))
        lock.listen(1)
        # The existing exclusive supervisor lock owns this independent local
        # observation reader. Do not create another network/capture process.
        observer_stop=threading.Event()
        observer_thread=None
        if ROLLING:
            observation_dir=ROOT / ("supervised-"+day)
            observer_thread=threading.Thread(target=run_provisional_observer,
                args=(observation_dir/"forward.sqlite3",observation_dir/"provisional-e45.sqlite3",
                      day,closes-timedelta(minutes=10),observer_stop),
                name="local-provisional-e45",daemon=True)
            try:
                observer_thread.start()
            except (RuntimeError,OSError) as exc:
                # Diagnostic thread failure cannot stop existing supervision.
                print("PROVISIONAL_E45 THREAD_START_FAILED",type(exc).__name__,flush=True)
                observer_thread=None
        try:
            state = run(sessions[0], resume_owner_repair=args.resume_owner_repair,
                        proof_gate=proof_gate, paper_proof_gate=paper_proof_gate, proof_root=fixed,
                        proof_open_from=opens + timedelta(seconds=60), proof_open_before=wait_until)
        finally:
            observer_stop.set()
            if observer_thread is not None:
                observer_thread.join(timeout=2)
    print(state)
    return 0 if state == "CLOSED" else 1


if __name__ == "__main__":
    raise SystemExit(main())

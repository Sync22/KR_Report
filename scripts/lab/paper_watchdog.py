"""Read the DESK A/B paper evidence and produce one sanitized watchdog result."""
import argparse
from datetime import date, datetime, timedelta, timezone
import getpass
import json
import os
from pathlib import Path
import re
import socket
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))

from stock_monitor.config import _read_dotenv
from stock_monitor.file_lock import FILE_LOCK_MARKER, exclusive_file_lock
from stock_monitor.notify.telegram import send_telegram_message

KST = timezone(timedelta(hours=9))
START, END = "2026-12-14", "2026-12-30"
ARMS = ("A", "B")
ARM_STATES = {
    "morning": {"MISSING", "INPUT_MISSING", "FROZEN", "NOT_SCHEDULED"},
    "after-close": {"MISSING", "INPUT_MISSING", "PENDING", "RECONCILED"},
}
PHASE_OK = {
    "morning": {"FROZEN", "ALREADY_FROZEN"},
    "after-close": {"PENDING_OFFICIAL_PRICES", "SETTLED", "ALREADY_SETTLED"},
}
RECEIPT_STATES = {
    "FROZEN_PARTIAL", "NO_FROZEN_DAY", "INPUT_MISSING", "OUTSIDE_PREOPEN_WINDOW",
    "PREOPEN_WINDOW_MISSED", "BEFORE_SESSION_CLOSE", "PHASE_BLOCKED", "PHASE_EXECUTION_FAILED",
    "PHASE_RESULT_INVALID", "SOURCE_MISSING", "SETTLED_PARTIAL", "RECONCILIATION_PENDING",
    "INVALID_MARKET_ROWS", "INVALID_JSON", "NO_ROWS", "REQUEST_FAILED", "HTTP_ERROR",
    "RECEIPT_MISSING", "BASIS_NOT_RECORDED", "RECEIPT_INVALID", "CAPTURED", "ARCHIVED",
    "CAPTURE_FAILED", "LATE_RESPONSE", "INVALID_RESPONSE", "ATTEMPT_ALREADY_RESERVED",
    "BLOCKED_APR_ATTEMPT_HISTORY", "BLOCKED_KOSPI_REQUEST_OWNERSHIP", "APR_KOSPI_ALREADY_ATTEMPTED",
    "BLOCKED_MARKET_APPROVAL", "INCOMPLETE_MARKET_ROWS", "INVALID_RESPONSE_SHAPE", "TRANSPORT_ERROR",
    "RESPONSE_TOO_LARGE", "INCOMPLETE_ATTEMPT", "ALREADY_ATTEMPTED", "REUSED",
}

STATUS = re.compile(r"[A-Z][A-Z0-9_]{1,63}\Z")

def load(path):
    try:
        value = json.loads(path.read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        return None
    if not isinstance(value, dict):
        raise ValueError("expected JSON object")
    return value

def _dated_at(value, day):
    stamp = datetime.fromisoformat(value)
    if stamp.utcoffset() is None or stamp.astimezone(KST).date().isoformat() != day:
        raise ValueError("timestamp outside the evidence day")
    return stamp.astimezone(KST)


def _phase_receipt(root, phase, day, now, opens, after, issues):
    prefix = "MORNING" if phase == "morning" else "CLOSE"
    try:
        receipt = load(root / "runs" / f"{day}__{phase}.json")
        if receipt is None:
            issues.append(prefix + "_JOB_MISSING")
            return None
        if (receipt["schema_version"], receipt["date"], receipt["phase"]) != (1, day, phase):
            raise ValueError("unexpected phase receipt")
        started = _dated_at(receipt["started_at"], day)
        finished = _dated_at(receipt["finished_at"], day)
        status, arms = receipt["status"], receipt["arms"]
        if not started <= finished <= now or set(arms) != set(ARMS) or any(
            item not in ARM_STATES[phase] for item in arms.values()
        ):
            raise ValueError("invalid phase state")
        if phase == "morning":
            if started < opens.replace(hour=8, minute=45, second=0, microsecond=0) or finished >= opens:
                issues.append("MORNING_JOB_OUTSIDE_WINDOW")
        elif started < after:
            issues.append("CLOSE_JOB_OUTSIDE_WINDOW")
        elif finished > after + timedelta(minutes=10):
            issues.append("CLOSE_JOB_LATE")
        if status not in PHASE_OK[phase]:
            issues.append(prefix + "_JOB_" + (status if status in RECEIPT_STATES else "UNVERIFIED"))
        for code in receipt.get("capture_issues", []):
            if not isinstance(code, str) or not code.startswith("KRX_"):
                raise ValueError("invalid capture issue")
            state = code.removeprefix("KRX_").removeprefix("KOSPI_").removeprefix("KOSDAQ_")
            if state not in RECEIPT_STATES:
                raise ValueError("invalid capture issue")
            issues.append(code)
        return receipt
    except (OSError, KeyError, TypeError, ValueError):
        issues.append(prefix + "_JOB_INVALID")
        return None


def inspect(settings_path, phase, now):
    now = now.astimezone(KST)
    day = now.date().isoformat()
    issues = []
    data = {"date": day, "checked_at": now.isoformat(), "phase": phase, "issues": issues}
    def result(status):
        return dict(data, status=status, issues=list(dict.fromkeys(issues)))
    if not START <= day <= END:
        return result("SKIP")
    config = load(settings_path)
    if config is None:
        issues.append("SETTINGS_MISSING")
        return result("ALERT")
    sessions = config["calendar"]["sessions"]
    dates = [row["date"] for row in sessions]
    if day not in dates:
        if day in config["calendar"].get("closed_dates", []) or now.weekday() >= 5:
            return result("SKIP")
        issues.append("CALENDAR_UNVERIFIED")
        return result("ALERT")
    index = dates.index(day)
    if index == 0 or dates != sorted(set(dates)):
        issues.append("CALENDAR_UNVERIFIED")
        return result("ALERT")
    basis = dates[index - 1]
    data["basis_day"] = basis
    session = sessions[index]
    opened = datetime.fromisoformat(session["open_at"])
    closed = datetime.fromisoformat(session["close_at"])
    after = max(closed, now.replace(hour=15, minute=45, second=0, microsecond=0))
    if now < (opened if phase == "morning" else after):
        return result("TOO_EARLY")
    root = Path(config["state_dir"]).resolve()
    if root != settings_path.resolve().parent:
        raise ValueError("unexpected state folder")
    try:
        book = load(root / "forward.json")
        if book is not None and (
            book.get("mode") != "FORWARD_PAPER"
            or book.get("_paper_forward_ab", {}).get("environment") != "DESK_LOCAL_FORWARD"
            or not isinstance(book.get("days"), list)
        ):
            raise ValueError("unexpected ledger")
    except (OSError, ValueError, AttributeError):
        issues.append("LEDGER_INVALID")
        return result("ALERT")
    receipt = _phase_receipt(root, phase, day, now, opened, after, issues)
    days = (book or {}).get("days", [])
    rows = [row for row in days if row.get("date") == day]
    arms = {row.get("strategy"): row for row in rows}
    if not rows:
        issues.append("FREEZE_MISSING")
    elif set(arms) != set(ARMS) or len(rows) != len(ARMS):
        issues.append("ARM_MISSING")
    arm_states = {}
    starts_week = date.fromisoformat(basis).isocalendar()[:2] != now.date().isocalendar()[:2]
    for arm in ARMS:
        row = arms.get(arm)
        if row is None:
            arm_states[arm] = "MISSING"
            continue
        entry, holdings = row.get("entry_review"), row.get("holdings_review")
        expected = "NOT_SCHEDULED" if arm == "B" and not starts_week else "REVIEWED"
        if "INPUT_MISSING" in (entry, holdings):
            arm_states[arm] = "INPUT_MISSING"
            issues.append("ARM_INPUT_MISSING")
        elif (entry, holdings) != (expected, "REVIEWED"):
            issues.append("ARM_REVIEW_INVALID")
        try:
            stamp = _dated_at(row["frozen_at"], day)
            if not opened.replace(hour=8, minute=45, second=0, microsecond=0) <= stamp < opened:
                issues.append("FREEZE_OUTSIDE_WINDOW")
        except (KeyError, TypeError, ValueError):
            issues.append("FREEZE_TIMESTAMP_MISSING" if not row.get("frozen_at") else "FREEZE_OUTSIDE_WINDOW")
        if (row.get("basis") or {}).get("date") != basis:
            issues.append("ARM_BASIS_INVALID")
        if arm not in arm_states and (entry, holdings) == (expected, "REVIEWED"):
            if phase == "after-close":
                rec = row.get("reconciliation", {}).get("status")
                arm_states[arm] = "RECONCILED" if rec == "RECONCILED" else "PENDING"
            else:
                arm_states[arm] = "NOT_SCHEDULED" if entry == "NOT_SCHEDULED" else "FROZEN"
    if receipt and receipt["arms"] != arm_states:
        issues.append("JOB_ARM_STATE_MISMATCH")
    data["arms"] = arm_states
    issues[:] = list(dict.fromkeys(issues))
    if phase == "morning":
        try:
            proof = load(root / "evidence" / (day + ".json"))
            if proof is None:
                issues.append("ELIGIBILITY_MISSING")
            elif (
                proof.get("date") != day or proof.get("basis_day") != basis
                or not isinstance(proof.get("eligibility"), dict)
                or not opened.replace(hour=8, minute=45, second=0, microsecond=0)
                <= _dated_at(proof["checked_at"], day) < opened
            ):
                issues.append("ELIGIBILITY_INVALID")
            elif proof.get("unresolved"):
                issues.append("ELIGIBILITY_UNRESOLVED")
            elif proof.get("generated_from") == "KRX_DAILY_ARCHIVE" and (
                "A" not in proof.get("pools", {}) or (starts_week and "B" not in proof.get("pools", {}))
                or any(set(pool) - proof["eligibility"].keys() for pool in proof["pools"].values())
            ):
                issues.append("ELIGIBILITY_ARM_INCOMPLETE")
        except (ValueError, OSError, KeyError, TypeError):
            issues.append("ELIGIBILITY_INVALID")
        if issues:
            for market in ("kospi", "kosdaq"):
                receipt = root / "attempts" / f"{day}__{basis}__{market}.receipt.json"
                attempt = root / "attempts" / f"{day}__{basis}__{market}.attempt.json"
                archive = root / "archive" / f"stock-{market}-daily_{basis}.json.gz"
                if archive.is_file():
                    continue
                prefix = "KRX_" + market.upper() + "_"
                try:
                    rec = load(receipt)
                    if rec is None:
                        issues.append(prefix + ("RECEIPT_MISSING" if attempt.is_file() else "BASIS_NOT_RECORDED"))
                    else:
                        state = rec.get("status")
                        receipt_business_date = rec.get("business_date", rec.get("basis_day"))
                        if (
                            rec.get("market") != market.upper() or rec.get("run_day") != day
                            or receipt_business_date != basis
                            or ("business_date" in rec and "basis_day" in rec
                                and rec["business_date"] != rec["basis_day"])
                            or not isinstance(state, str) or state not in RECEIPT_STATES
                        ):
                            raise ValueError("mismatched receipt")
                        issues.append(prefix + state)
                except (OSError, ValueError):
                    issues.append(prefix + "RECEIPT_INVALID")
        if any(r.get("date") == basis and r.get("reconciliation", {}).get("status") != "RECONCILED" for r in days):
            issues.append("PRIOR_RECONCILIATION_PENDING")
        return result("ALERT" if issues else "OK")
    if not rows:
        return result("ALERT")
    try:
        observation = load(root / "observations" / (day + ".json"))
    except (OSError, ValueError):
        issues.append("CLOSE_RECORD_INVALID")
        return result("ALERT")
    if observation is None:
        issues.append("CLOSE_RECORD_MISSING")
    else:
        try:
            if observation["date"] != day or not after <= _dated_at(observation["observed_at"], day) <= now:
                raise ValueError("close observation outside phase")
        except (KeyError, TypeError, ValueError):
            issues.append("CLOSE_RECORD_INVALID")
            return result("ALERT")
        state = observation.get("status")
        if state == "PENDING_OFFICIAL_PRICES":
            return result("ALERT" if issues else "WAIT_OFFICIAL")
        if state not in {"SETTLED", "ALREADY_SETTLED"}:
            issues.append("CLOSE_" + state if state in RECEIPT_STATES else "CLOSE_RECORD_INVALID")
        elif set(arm_states.values()) != {"RECONCILED"}:
            issues.append("CLOSE_ARM_NOT_RECONCILED")
    return result("ALERT" if issues else "OK")

def telegram_text(result):
    """Return a bounded plain-text alert for the existing private delivery adapter."""
    if result.get("status") != "ALERT":
        return None
    day, phase = result["date"], result["phase"]
    if date.fromisoformat(day).isoformat() != day or phase not in PHASE_OK:
        raise ValueError("invalid alert date or phase")
    issues = result.get("issues", [])
    if not 1 <= len(issues) <= 30 or any(not isinstance(i, str) or not STATUS.fullmatch(i) for i in issues):
        raise ValueError("invalid alert issue code")
    arms = result.get("arms", {})
    if any(arm not in ARMS or state not in ARM_STATES[phase] for arm, state in arms.items()):
        raise ValueError("invalid alert arm state")
    lines = [f"KR_Report paper | {day} KST | {phase}", ", ".join(issues)]
    if arms:
        lines.append(" ".join(f"{arm}={arms[arm]}" for arm in ARMS if arm in arms))
    return "\n".join(lines)


def deliver_alert(result, send_plain_text):
    text = telegram_text(result)
    if text is not None:
        send_plain_text(text)
        return True
    return False


def _telegram_credentials(env_path):
    if env_path is None:
        return None, None
    try:
        values = _read_dotenv(env_path) if env_path.exists() else {}
    except OSError:
        return None, None
    keys = ("STOCK_MONITOR_TELEGRAM_BOT_TOKEN", "STOCK_MONITOR_TELEGRAM_CHAT_ID")
    if not any((values.get(key) or "").strip() for key in keys):
        values = os.environ
    token = (values.get(keys[0]) or "").strip()
    chat_id = (values.get(keys[1]) or "").strip()
    return (token, chat_id) if token and chat_id else (None, None)


def _authorized_sender():
    try:
        return socket.gethostname().upper() == "DESK" and getpass.getuser().upper() == "MING"
    except (OSError, AttributeError):
        return False


def _write_delivery_record(path, result, status, error_type=None):
    record = {
        "schema_version": 1, "date": result["date"], "phase": result["phase"],
        "status": status, "issues": result.get("issues", []),
        "updated_at": datetime.now(KST).isoformat(),
    }
    if error_type:
        record["error_type"] = error_type
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    temporary = Path(name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as stream:
            stream.write(json.dumps(record, ensure_ascii=True, separators=(",", ":")) + "\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        try:
            temporary.unlink()
        except FileNotFoundError:
            pass


def _dispatch_alert(result, settings_path, token, chat_id, sender=None):
    text = telegram_text(result)
    if text is None:
        return None
    directory = settings_path.resolve().parent / "paper-watchdog"
    record_path = directory / f"{result['date']}__{result['phase']}.json"
    with exclusive_file_lock(directory / "dispatch.lock", initialize_existing=False) as lock:
        if not lock.read().startswith(FILE_LOCK_MARKER):
            raise ValueError("invalid watchdog dispatch lock")
        previous = None
        if record_path.exists():
            try:
                previous = load(record_path)
            except (OSError, ValueError, UnicodeError):
                return "SEND_AMBIGUOUS"
            if (previous is None or previous.get("date") != result["date"]
                    or previous.get("phase") != result["phase"]):
                return "SEND_AMBIGUOUS"
            state = previous.get("status")
            if state == "sending":
                _write_delivery_record(record_path, result, "ambiguous")
                return "SEND_AMBIGUOUS"
            if state in {"sent", "ambiguous"}:
                return "ALREADY_SENT" if state == "sent" else "SEND_AMBIGUOUS"
            if state not in {"failed", "credentials_missing"}:
                return "SEND_AMBIGUOUS"
        if not token or not chat_id:
            _write_delivery_record(record_path, result, "credentials_missing")
            return "TELEGRAM_CONFIG_MISSING"
        _write_delivery_record(record_path, result, "sending")
        try:
            (sender if sender is not None else send_telegram_message)(
                token, chat_id, text, timeout_seconds=30, max_retries=1, retry_delay_seconds=0,
            )
        except Exception as error:
            ambiguous = getattr(error, "ambiguous", True) is not False
            _write_delivery_record(
                record_path, result, "ambiguous" if ambiguous else "failed", type(error).__name__,
            )
            return "SEND_AMBIGUOUS" if ambiguous else "SEND_FAILED"
        _write_delivery_record(record_path, result, "sent")
        return "SENT"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=("morning", "after-close"))
    parser.add_argument("--settings", type=Path, default=Path(__file__).with_name("settings.json"))
    parser.add_argument("--telegram-env", type=Path)
    parser.add_argument("--send", action="store_true")
    args = parser.parse_args(argv)
    now = datetime.now(KST)
    try:
        result = inspect(args.settings, args.phase, now)
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        result = {"date": now.date().isoformat(), "checked_at": now.isoformat(),
                  "phase": args.phase, "status": "ALERT", "issues": ["WATCHDOG_INPUT_INVALID"]}
    exit_code = 0
    if args.send and result.get("status") == "ALERT":
        if not _authorized_sender():
            result["delivery"] = "SEND_SCOPE_BLOCKED"
            exit_code = 1
        else:
            token, chat_id = _telegram_credentials(args.telegram_env)
            try:
                result["delivery"] = _dispatch_alert(result, args.settings, token, chat_id)
            except (OSError, ValueError, TypeError, KeyError, AttributeError):
                result["delivery"] = "DELIVERY_STATE_FAILED"
                exit_code = 1
            else:
                exit_code = 0 if result["delivery"] in {"SENT", "ALREADY_SENT"} else 1
    output = {key: result[key] for key in (
        "date", "checked_at", "phase", "status", "issues", "basis_day", "arms", "delivery",
    ) if key in result}
    print(json.dumps(output, ensure_ascii=True, separators=(",", ":")))
    return exit_code

if __name__ == "__main__":
    raise SystemExit(main())

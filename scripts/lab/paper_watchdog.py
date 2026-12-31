"""Read isolated MING or legacy DESK A/B evidence without changing either ledger."""
import argparse
from datetime import date, datetime, timedelta, timezone
import getpass
import hashlib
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
    "final-settle": {"MISSING", "PENDING", "RECONCILED"},
}
PHASE_OK = {
    "morning": {"FROZEN", "ALREADY_FROZEN"},
    "after-close": {"PENDING_OFFICIAL_PRICES", "SETTLED", "ALREADY_SETTLED"},
    "final-settle": {"FINAL_SETTLEMENT_CHECKED", "ALREADY_SETTLED"},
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
    "HTTP_401", "HTTP_403", "HTTP_429", "ALTERNATE_ARCHIVED", "ACQUISITION_BLOCKED",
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


def _ming_basis_verified(root, config, basis):
    formal = root / "formal"
    for market in ("kospi", "kosdaq"):
        name = f"stock-{market}-daily_{basis}.json.gz"
        archive = formal / "archive" / name
        if archive.is_file():
            try:
                digest = hashlib.sha256(archive.read_bytes()).hexdigest()
                expected = config.get("history_sha256", {}).get(name)
                if isinstance(expected, str):
                    if re.fullmatch(r"[0-9a-f]{64}", expected) and digest == expected:
                        continue
                    return False
                seal = load(formal / "verified" / (name + ".json"))
                if (not isinstance(seal, dict) or seal.get("market") != market.upper()
                        or seal.get("date") != basis or seal.get("archive_sha256") != digest
                        or seal.get("origin") not in {"CAPTURED", "ALTERNATE_ARCHIVED"}
                        or seal.get("origin") == "ALTERNATE_ARCHIVED"
                        and not isinstance(seal.get("manifest_sha256"), str)):
                    return False
                continue
            except (OSError, ValueError, TypeError):
                return False
        history = Path(config["history_archive"])
        path = history / name
        expected = config["history_sha256"].get(name)
        try:
            if (not isinstance(expected, str) or not re.fullmatch(r"[0-9a-f]{64}", expected)
                    or hashlib.sha256(path.read_bytes()).hexdigest() != expected):
                return False
        except OSError:
            return False
    return True


def _ming_ordinary_roster_verified(root, config, basis):
    pin = config.get("ordinary_rosters", {}).get(basis)
    path = root / "formal" / "inputs" / basis / "ordinary.json"
    try:
        if not isinstance(pin, str) or not re.fullmatch(r"[0-9a-f]{64}", pin):
            return False
        raw = path.read_bytes()
        if hashlib.sha256(raw).hexdigest() != pin:
            return False
        roster = json.loads(raw)
        return (isinstance(roster, dict) and roster.get("basis_day") == basis
                and roster.get("source") == "KRX" and roster.get("coverage") == "market_wide"
                and isinstance(roster.get("markets"), dict)
                and set(roster["markets"]) == {"KOSPI", "KOSDAQ"})
    except (OSError, ValueError, TypeError):
        return False


def _phase_receipt(root, phase, day, basis, now, opens, after, issues, expected_environment="DESK_LOCAL_FORWARD"):
    prefix = "MORNING" if phase == "morning" else "CLOSE"
    try:
        receipt = load(root / "runs" / f"{day}__{phase}.json")
        if receipt is None:
            issues.append(prefix + "_JOB_MISSING")
            return None
        expected_schema = 2 if expected_environment == "MING_LOCAL_FORWARD" else 1
        if (receipt["schema_version"], receipt["date"], receipt["phase"]) != (expected_schema, day, phase):
            raise ValueError("unexpected phase receipt")
        started = _dated_at(receipt["started_at"], day)
        finished = _dated_at(receipt["finished_at"], day)
        status, arms = receipt["status"], receipt["arms"]
        allowed_arm_states = ARM_STATES[phase] | ({"NO_SIGNAL"} if expected_environment == "MING_LOCAL_FORWARD" else set())
        if (not started <= finished <= now or expected_environment == "MING_LOCAL_FORWARD" and receipt.get("basis_day") != basis
                or set(arms) != set(ARMS) or any(item not in allowed_arm_states for item in arms.values())):
            raise ValueError("invalid phase state")
        if phase in {"morning", "final-settle"}:
            if started < opens.replace(hour=8, minute=45, second=0, microsecond=0) or finished >= opens:
                issues.append("MORNING_JOB_OUTSIDE_WINDOW")
        elif started < after:
            issues.append("CLOSE_JOB_OUTSIDE_WINDOW")
        elif finished > after + timedelta(minutes=10):
            issues.append("CLOSE_JOB_LATE")
        if status not in PHASE_OK[phase]:
            issues.append(prefix + "_JOB_" + (status if status in RECEIPT_STATES else "UNVERIFIED"))
        if expected_environment == "MING_LOCAL_FORWARD":
            digest = receipt.get("ledger_sha256")
            if (receipt.get("schema_version") != 2 or receipt.get("host") != "UNCONFIGURED_OPERATOR"
                    or receipt.get("environment") != expected_environment or receipt.get("paper_only") is not True
                    or receipt.get("real_orders") is not False or type(receipt.get("paper_execution_invoked")) is not bool
                    or digest is not None and (not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest))
                    or receipt.get("paper_execution_invoked") is True and digest is None):
                issues.append(prefix + "_LEDGER_EVIDENCE_INVALID")
            elif digest is not None:
                proof = root / "formal" / "proofs" / f"{digest}.json"
                try:
                    proof_bytes = proof.read_bytes()
                    if hashlib.sha256(proof_bytes).hexdigest() != digest:
                        issues.append(prefix + "_LEDGER_PROOF_INVALID")
                    else:
                        snapshot = json.loads(proof_bytes)
                        if (not isinstance(snapshot, dict) or snapshot.get("mode") != "FORWARD_PAPER"
                                or snapshot.get("_paper_forward_ab", {}).get("environment") != expected_environment):
                            issues.append(prefix + "_LEDGER_PROOF_INVALID")
                        else:
                            live_book = load(root / "formal" / "forward.json")
                            ledger_day = basis if phase == "final-settle" else day
                            proof_rows = {row.get("strategy"): row for row in snapshot.get("days", [])
                                          if isinstance(row, dict) and row.get("date") == ledger_day}
                            live_rows = {row.get("strategy"): row for row in live_book.get("days", [])
                                         if isinstance(row, dict) and row.get("date") == ledger_day}
                            fields = ("basis", "frozen_at", "frozen_orders", "opening_balance")
                            if set(proof_rows) != set(ARMS) or set(live_rows) != set(ARMS) or any(
                                proof_rows[arm].get(field) != live_rows[arm].get(field)
                                for arm in ARMS for field in fields
                            ):
                                issues.append(prefix + "_LEDGER_FREEZE_MISMATCH")
                            else:
                                for arm, row in proof_rows.items():
                                    reported = receipt["orders"][arm]
                                    actual = len(row["frozen_orders"]) if row.get("entry_review") != "INPUT_MISSING" else None
                                    if reported != actual:
                                        issues.append(prefix + "_ORDER_COUNT_MISMATCH")
                                    fills = None
                                    if phase != "morning" and row["reconciliation"]["status"] == "RECONCILED":
                                        if not isinstance(row.get("trades"), list) or len(row["trades"]) != actual:
                                            issues.append(prefix + "_TRADE_COUNT_MISMATCH")
                                        else:
                                            fills = sum(t["status"] == "FILLED" for t in row["trades"])
                                    if receipt["fills"][arm] != fills:
                                        issues.append(prefix + "_FILL_COUNT_MISMATCH")
                except FileNotFoundError:
                    issues.append(prefix + "_LEDGER_PROOF_MISSING")
                except (OSError, ValueError, TypeError, AttributeError):
                    issues.append(prefix + "_LEDGER_PROOF_INVALID")
            for name in ("orders", "fills"):
                values = receipt.get(name)
                if (not isinstance(values, dict) or set(values) != set(ARMS) or any(
                    value is not None and (type(value) is not int or value < 0) for value in values.values()
                )):
                    issues.append(prefix + "_EXECUTION_COUNTS_INVALID")
                    break
            pending_t1 = phase in {"after-close", "final-settle"} and receipt.get("status") in {
                "PENDING_OFFICIAL_PRICES", "ALREADY_SETTLED",
            }
            if receipt.get("paper_execution_invoked") is not True and not pending_t1:
                issues.append(prefix + "_EXECUTION_NOT_INVOKED")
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


def inspect(settings_path, phase, now, expected_environment="DESK_LOCAL_FORWARD", profile_root=None):
    now = now.astimezone(KST)
    day = now.date().isoformat()
    issues = []
    data = {"date": day, "checked_at": now.isoformat(), "phase": phase, "issues": issues}
    def result(status):
        return dict(data, status=status, issues=list(dict.fromkeys(issues)))
    if not START <= day <= END and phase != "final-settle":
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
    if phase == "final-settle" and (day <= END or basis != END):
        issues.append("FINAL_SETTLEMENT_SESSION_INVALID")
        return result("ALERT")
    data["basis_day"] = basis
    session = sessions[index]
    opened = datetime.fromisoformat(session["open_at"])
    closed = datetime.fromisoformat(session["close_at"])
    after = max(closed, now.replace(hour=15, minute=45, second=0, microsecond=0))
    if now < (after if phase == "after-close" else opened):
        return result("TOO_EARLY")
    root = Path(config["state_dir"]).resolve()
    if root != settings_path.resolve().parent:
        raise ValueError("unexpected state folder")
    try:
        book = load(root / "forward.json")
        if book is not None and (
            book.get("mode") != "FORWARD_PAPER"
            or book.get("_paper_forward_ab", {}).get("environment") != expected_environment
            or not isinstance(book.get("days"), list)
        ):
            raise ValueError("unexpected ledger")
    except (OSError, ValueError, AttributeError):
        issues.append("LEDGER_INVALID")
        return result("ALERT")
    evidence_root = Path(profile_root).resolve() if profile_root is not None else root
    receipt = _phase_receipt(evidence_root, phase, day, basis, now, opened, after, issues, expected_environment)
    if expected_environment == "MING_LOCAL_FORWARD" and receipt is not None:
        prior_unsettled = {row.get("date") for row in (book or {}).get("days", [])
                           if row.get("date") < day and row.get("reconciliation", {}).get("status") != "RECONCILED"}
        settlements = receipt.get("settlements")
        records = {item.get("date"): item.get("status") for item in settlements if isinstance(item, dict)} \
            if isinstance(settlements, list) else {}
        if phase in {"morning", "final-settle"}:
            reconciled_today = {
                row["date"] for row in (book or {}).get("days", [])
                if row["date"] < day and row["reconciliation"]["status"] == "RECONCILED"
                and str(row["reconciliation"].get("at") or "")[:10] == day
            }
            if phase == "final-settle":
                reconciled_today.add(basis)
            if any(records.get(item) not in {"SETTLED", "ALREADY_SETTLED"} for item in reconciled_today):
                issues.append("T1_SETTLEMENT_EVIDENCE_MISSING_OR_INVALID")
        for prior_day in prior_unsettled:
            allowed = {"SETTLED", "ALREADY_SETTLED"}
            if phase == "after-close" and receipt.get("status") == "PENDING_OFFICIAL_PRICES":
                allowed.add("PENDING_OFFICIAL_PRICES")
            if records.get(prior_day) not in allowed:
                issues.append("T1_SETTLEMENT_EVIDENCE_MISSING_OR_INVALID")
                break
    if expected_environment == "MING_LOCAL_FORWARD" and receipt is not None:
        data["orders"] = receipt.get("orders")
        data["fills"] = receipt.get("fills")
        data["paper_execution_invoked"] = receipt.get("paper_execution_invoked")
    days = (book or {}).get("days", [])
    if expected_environment == "MING_LOCAL_FORWARD" and phase == "final-settle" and any(
        row.get("date", "") > END for row in days
    ):
        issues.append("LEDGER_CONTAINS_POST_DECEMBER_ROWS")
    ledger_day = basis if phase == "final-settle" else day
    ledger_index = dates.index(ledger_day)
    ledger_basis = dates[ledger_index - 1] if ledger_index > 0 else None
    rows = [row for row in days if row.get("date") == ledger_day]
    arms = {row.get("strategy"): row for row in rows}
    if not rows:
        issues.append("FREEZE_MISSING")
    elif set(arms) != set(ARMS) or len(rows) != len(ARMS):
        issues.append("ARM_MISSING")
    arm_states = {}
    starts_week = ledger_basis is not None and date.fromisoformat(ledger_basis).isocalendar()[:2] != date.fromisoformat(ledger_day).isocalendar()[:2]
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
            stamp = _dated_at(row["frozen_at"], ledger_day)
            freeze_open = datetime.fromisoformat(sessions[ledger_index]["open_at"])
            if not freeze_open.replace(hour=8, minute=45, second=0, microsecond=0) <= stamp < freeze_open:
                issues.append("FREEZE_OUTSIDE_WINDOW")
        except (KeyError, TypeError, ValueError):
            issues.append("FREEZE_TIMESTAMP_MISSING" if not row.get("frozen_at") else "FREEZE_OUTSIDE_WINDOW")
        if (row.get("basis") or {}).get("date") != ledger_basis:
            issues.append("ARM_BASIS_INVALID")
        if arm not in arm_states and (entry, holdings) == (expected, "REVIEWED"):
            if phase in {"after-close", "final-settle"}:
                rec = row.get("reconciliation", {}).get("status")
                arm_states[arm] = "RECONCILED" if rec == "RECONCILED" else "PENDING"
            else:
                arm_states[arm] = "NOT_SCHEDULED" if entry == "NOT_SCHEDULED" else "FROZEN"
    if receipt:
        receipt_arms = dict(receipt["arms"])
        if expected_environment == "MING_LOCAL_FORWARD" and phase == "morning":
            for arm, state in receipt_arms.items():
                if state == "NO_SIGNAL" and receipt.get("orders", {}).get(arm) == 0 and arm_states.get(arm) == "FROZEN":
                    arm_states[arm] = "NO_SIGNAL"
        if receipt_arms != arm_states:
            issues.append("JOB_ARM_STATE_MISMATCH")
    data["arms"] = arm_states
    issues[:] = list(dict.fromkeys(issues))
    if phase == "morning" and expected_environment == "MING_LOCAL_FORWARD":
        for state in arm_states.values():
            if state not in {"FROZEN", "NO_SIGNAL", "NOT_SCHEDULED"}:
                issues.append("ARM_EXECUTION_NOT_CONFIRMED")
        return result("ALERT" if issues else "OK")
    elif phase == "morning":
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
    if expected_environment == "MING_LOCAL_FORWARD" and phase in {"after-close", "final-settle"}:
        if receipt is None:
            issues.append("CLOSE_RECORD_MISSING")
        elif receipt["status"] == "PENDING_OFFICIAL_PRICES":
            return result("ALERT" if issues else "WAIT_OFFICIAL")
        elif receipt["status"] not in {"SETTLED", "ALREADY_SETTLED", "FINAL_SETTLEMENT_CHECKED"}:
            issues.append("CLOSE_" + receipt["status"] if receipt["status"] in RECEIPT_STATES else "CLOSE_RECORD_INVALID")
        elif set(arm_states.values()) != {"RECONCILED"}:
            issues.append("CLOSE_ARM_NOT_RECONCILED")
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
    parser.add_argument("phase", choices=("morning", "after-close", "final-settle"))
    parser.add_argument("--settings", type=Path, default=Path(__file__).with_name("settings.json"))
    parser.add_argument("--telegram-env", type=Path)
    parser.add_argument("--ming-root", type=Path, help="Read-only MING A/B operating evidence root.")
    parser.add_argument("--send", action="store_true")
    args = parser.parse_args(argv)
    now = datetime.now(KST)
    try:
        if args.ming_root is not None:
            root = args.ming_root.resolve(strict=True)
            day = now.date().isoformat()
            settings_path = root / "formal" / "settings.json"
            config = load(settings_path)
            if (config is None or config.get("schema_version") != 1
                    or config.get("environment") != "MING_LOCAL_FORWARD" or config.get("owner") != "UNCONFIGURED_OPERATOR"
                    or config.get("paper_only") is not True or config.get("real_orders") is not False
                    or config.get("apr_status") != "PAUSED" or config.get("desk_execution_disabled") is not True
                    or Path(config["state_dir"]).resolve() != (root / "formal").resolve()
                    or day not in config.get("approved_dates", [])
                    or not isinstance(config.get("ordinary_rosters"), dict)
                    or not isinstance(config.get("market_approvals"), dict)
                    or not isinstance(config.get("calendar"), dict)
                    or not isinstance(config.get("history_sha256"), dict)):
                raise ValueError("invalid MING formal state directory")
            result = inspect(settings_path, args.phase, now, "MING_LOCAL_FORWARD", profile_root=root)
            basis = result.get("basis_day")
            if result.get("phase") == "morning" and result.get("status") != "TOO_EARLY":
                if not _ming_basis_verified(root, config, basis):
                    result.setdefault("issues", []).append("BASIS_HISTORY_UNVERIFIED")
                if not _ming_ordinary_roster_verified(root, config, basis):
                    result.setdefault("issues", []).append("ORDINARY_ROSTER_UNVERIFIED")
                if result.get("issues"):
                    result["status"] = "ALERT"
            result.update({"host": "UNCONFIGURED_OPERATOR", "environment": "MING_LOCAL_FORWARD", "paper_only": True, "real_orders": False})
            if args.send:
                result["delivery"] = "SEND_SCOPE_BLOCKED"
                exit_code = 1
            else:
                exit_code = 1 if result.get("status") == "ALERT" else 0
            output = {key: result[key] for key in (
                "host", "environment", "date", "checked_at", "phase", "status", "issues", "basis_day",
                "arms", "orders", "fills", "paper_only", "real_orders", "delivery",
            ) if key in result}
            print(json.dumps(output, ensure_ascii=True, separators=(",", ":")))
            return exit_code
        result = inspect(args.settings, args.phase, now)
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        result = {"date": now.date().isoformat(), "checked_at": now.isoformat(),
                  "phase": args.phase, "status": "ALERT", "issues": ["WATCHDOG_INPUT_INVALID"]}
    exit_code = 1 if args.ming_root is not None and result.get("status") == "ALERT" else 0
    if args.send and args.ming_root is not None:
        result["delivery"] = "SEND_SCOPE_BLOCKED"
        exit_code = 1
    elif args.send and result.get("status") == "ALERT":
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

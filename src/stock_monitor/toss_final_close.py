"""Private stdin bridge from the MING Next owner. No provider, scheduler or message client."""
from __future__ import annotations

from contextlib import closing, nullcontext
from dataclasses import replace
from datetime import date, datetime
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import sys
from zoneinfo import ZoneInfo

from stock_monitor import cli, final_ledger
from stock_monitor.config import RuntimeConfig
from stock_monitor.db.repository import StockMonitorRepository
from stock_monitor.toss_final_packet import FinalCloseProvider, MARKETS

KST = ZoneInfo("Asia/Seoul")
MAX_BYTES = 8 * 1024 * 1024
SAVED_COUNTS = {
    "toss_market_context_snapshots": "saved_count",
    "stock_market_daily": "stock_snapshot_count",
    "etf_daily_snapshots": "etf_snapshot_count",
    "market_index_daily": "market_index_count",
    "market_investor_flow_daily": "market_flow_count",
    "toss_priority_quote_baselines": "priority_baseline_count",
    "stock_investor_flow_daily": "priority_investor_flow_count",
    "toss_stock_universe_cache": "stock_universe_count",
}


class _CaptureConnection(sqlite3.Connection):
    # Repository methods use "with connection". Only the outer capture may commit.
    def __exit__(self, *args):
        return False


class _CaptureRepository(StockMonitorRepository):
    def __init__(self, path, connection, roster):
        super().__init__(path)
        self.connection = connection
        self.roster = roster

    def connect(self):
        return nullcontext(self.connection)

    def record_operation_event(self, event):
        if event.component == "toss-market-context" and event.event_type == "capture" and event.status == "completed":
            self.expected = final_ledger.projection(self.connection, event.business_date, self.planned_rows)
            pin = final_ledger.seal(self.db_path.parent, event.business_date, event, *self.source_identity, self.expected)
            event = replace(event, detail=f"{event.detail}; ledger_sha256={pin}")
        super().record_operation_event(event)


def _read_proof(path: Path) -> bytes:
    if (not path.is_absolute() or path.resolve(strict=True) != path or not path.is_file()
            or path.stat().st_size > MAX_BYTES or path.stat().st_nlink != 1):
        raise ValueError("Invalid receipt path")
    with path.open("rb") as source:
        raw = source.read(MAX_BYTES + 1)
    if not raw or len(raw) > MAX_BYTES:
        raise ValueError("Invalid receipt size")
    return raw


def _unique_object(pairs):
    data = dict(pairs)
    if len(data) != len(pairs):
        raise ValueError("Ambiguous JSON")
    return data


def _authority(data_root: Path, day: date, now: datetime):
    """Trust only the operator's independent KRX extract, never today's Toss response or its cache."""
    pin = os.environ.get("STOCK_MONITOR_FINAL_ROSTER_SHA256", "").upper()
    if not re.fullmatch("[0-9A-F]{64}", pin):
        return None, None, "ROSTER_NOT_APPROVED"
    path = data_root / "toss-final-authority" / f"{day}.json"
    try:
        raw = _read_proof(path)
        if sha256(raw).hexdigest().upper() != pin:
            return None, None, "ROSTER_PIN_MISMATCH"
        doc = json.loads(raw, object_pairs_hook=_unique_object)
        if (type(doc["schema"]) is not int or doc["schema"] != 1 or doc["date"] != day.isoformat()
                or doc["source"] != "KRX" or doc["scope"] != "KR_ALL_LISTED" or doc["complete"] is not True
                or not isinstance(doc["reference"], str) or not doc["reference"].strip()
                or not isinstance(doc["markets"], dict) or set(doc["markets"]) != set(MARKETS)
                or not isinstance(doc["counts"], dict) or set(doc["counts"]) != set(MARKETS)):
            return None, None, "ROSTER_SCOPE_INVALID"
        as_of = datetime.fromisoformat(doc["asOf"])
        received = datetime.fromisoformat(doc["receivedAt"])
        if (as_of.utcoffset() is None or received.utcoffset() is None or as_of.astimezone(KST).date() != day
                or not as_of <= received <= now):
            return None, None, "ROSTER_CLOCK_INVALID"
        result, isins = {}, set()
        for market in MARKETS:
            rows, count = doc["markets"][market], doc["counts"][market]
            if (not isinstance(rows, list) or type(count) is not int or len(rows) != count
                    or not rows and market != "KR_ETC"):
                return None, None, "ROSTER_INCOMPLETE"
            for row in rows:
                symbol, isin = row["symbol"], row["isinCode"]
                kind, common = row["securityType"], row["isCommonShare"]
                if (not isinstance(symbol, str) or not re.fullmatch("[0-9A-Z]{6}", symbol) or symbol in result
                        or not isinstance(isin, str) or not isin.strip() or isin in isins or type(common) is not bool
                        or not isinstance(kind, str) or not kind.strip()):
                    return None, None, "ROSTER_MEMBER_INVALID"
                result[symbol] = (market, isin, kind, common)
                isins.add(isin)
        return result, pin, None
    except FileNotFoundError:
        return None, None, "ROSTER_MISSING"
    except (ValueError, OSError, KeyError, TypeError, OverflowError, RecursionError):
        return None, None, "ROSTER_INVALID"


def check_listing_coverage(repository, rows, issues):
    observed = {row.stock_code: (row.market, row.isin_code, row.security_type, row.is_common_share) for row in rows}
    if not repository.roster or len(observed) != len(rows) or observed != repository.roster:
        issues.append("universe:independent_roster_mismatch")
        return False
    return True


def _hold(reason, coverage=None):
    # The Next owner has already persisted the private packet. Do not publish tentative SQL counts.
    report = dict(coverage or {})
    report.pop("stored", None)
    for name, part in list(report.items()):
        if isinstance(part, dict) and "saved" in part:
            report[name] = {**part, "observed": part["saved"], "saved": 0, "complete": False}
    report.update(complete=False, formal_proof=False)
    return {"state": "HOLD", "reason": reason, "canonicalStored": False, "coverage": report,
            "observed_at": None, "officialKrx": False, "fullMarketPrices": False}


def _packet_digest(data_root, day, name, packet):
    if not isinstance(name, str) or not re.fullmatch(r"attempt-0[1-3]\.json", name):
        return None
    try:
        raw = _read_proof(data_root / "toss-final-close" / day.isoformat() / name)
        saved = json.loads(raw, object_pairs_hook=_unique_object)
        if json.dumps(saved, sort_keys=True, allow_nan=False) != json.dumps(packet, sort_keys=True, allow_nan=False):
            return None
        return sha256(raw).hexdigest().upper()
    except (OSError, TypeError, ValueError, RecursionError):
        return None


def _stored_counts(db, day):
    return {
        field: db.execute(
            f"SELECT count(*) FROM {table} WHERE business_date=? AND source='toss_openapi'", (day.isoformat(),)
        ).fetchone()[0]
        for table, field in SAVED_COUNTS.items()
    }


def handle(request: dict, config: RuntimeConfig, now: datetime, *, clock=None) -> dict:
    if now.tzinfo is None or now.utcoffset() is None:
        raise ValueError("Missing clock offset")
    now = now.astimezone(KST)
    day = now.date()
    action = request.get("action")
    if action == "inspect" and config.timezone == "Asia/Seoul":
        from stock_monitor.verified_close_state import publish_state
        if (set(request) != {"date","action"} or request["date"] != day.isoformat()
                or now.time()<cli.SCHEDULED_TOSS_MARKET_CONTEXT_EARLIEST_TIME):
            return {"state":"UNVERIFIED","reason":"INSPECTION_OUTSIDE_SESSION","canonicalStored":False}
        folder = config.db_path.parent / "toss-final-close" / day.isoformat()
        followups = {}
        if now.time() > cli.SCHEDULED_TOSS_MARKET_CONTEXT_LATEST_TIME:
            for role in ("quotes","market"):
                path = folder / "later" / (role + ".json")
                if path.is_file():
                    followups[role] = path
        return publish_state(config.db_path.parent, day.isoformat(), now, db_path=config.db_path,
                             contract="R2", followups=followups)
    if action == "reconcile" and config.timezone == "Asia/Seoul":
        from stock_monitor.final_ledger_recovery import reconcile
        if set(request) != {"date", "action"} or request["date"] != day.isoformat():
            return {"state": "UNVERIFIED", "reason": "WRONG_RECOVERY_DATE", "canonicalStored": False}
        return reconcile(config.db_path, day)
    if action not in ("plan", "save") or config.timezone != "Asia/Seoul":
        raise ValueError("Invalid close request")
    if request.get("date") != day.isoformat() or not (
        cli.SCHEDULED_TOSS_MARKET_CONTEXT_EARLIEST_TIME <= now.time() <= cli.SCHEDULED_TOSS_MARKET_CONTEXT_LATEST_TIME
    ):
        return {"state": "OUTSIDE_WINDOW"}

    writing = action == "save"
    data_root = config.db_path.parent
    roster, pin, blocked = _authority(data_root, day, now)
    uri = config.db_path.resolve(strict=True).as_uri() + ("?mode=rw" if writing else "?mode=ro")
    with closing(sqlite3.connect(uri, uri=True, timeout=5, factory=_CaptureConnection)) as db:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("BEGIN IMMEDIATE" if writing else "BEGIN")
        repo = _CaptureRepository(config.db_path, db, roster)
        schema = repo.get_schema_migration_status()
        if schema.current_version != schema.target_version or schema.pending_versions:
            return {"state": "FAILED", "reason": "SCHEMA_NOT_CURRENT"}
        guard = cli._explain_run_date(config, repo, day)
        if guard["effective_reason"]:
            if day.year not in cli.DEFAULT_MARKET_HOLIDAY_COVERAGE_YEARS:
                return {"state": "UNSUPPORTED_CALENDAR"}
            return {"state": "PAUSED" if cli.is_business_day(day, config.holiday_overrides) else "HOLIDAY"}
        previous = final_ledger.inspect(db, data_root, day)
        if previous:
            return previous
        if any(_stored_counts(db, day).values()):
            return {"state": "PREVIOUS_PARTIAL", "reason": "UNRECONCILED_EXISTING_ROWS"}

        summaries = repo.list_daily_summaries(day)
        codes = cli._candidate_evidence_stock_codes(summaries)
        symbols = tuple(code for code in codes if re.fullmatch("[0-9]{6}", code))
        roster_reason = blocked
        if not symbols or len(symbols) != len(summaries):
            blocked = "COHORT_INCOMPLETE"
        elif roster and not set(symbols) <= roster.keys():
            blocked = "COHORT_NOT_LISTED"
        if not writing:
            return {"state": "READY", "symbols": list(symbols), "formalProof": not blocked,
                    **({"holdReasons": [blocked, roster_reason]} if roster_reason and blocked != roster_reason else {}),
                    **({"holdReason": blocked} if blocked else {"rosterSha256": pin})}
        packet = request.get("packet")
        if not isinstance(packet, dict) or packet.get("date") != day.isoformat():
            return _hold("PACKET_SCOPE_INVALID")
        if packet.get("symbols") != list(symbols):
            return {"state": "COHORT_CHANGED"}
        if blocked:
            return _hold(blocked)
        if request.get("rosterSha256") != pin:
            return _hold("ROSTER_PLAN_CHANGED")
        if packet.get("state") != "COLLECTED" or packet.get("errors") != {}:
            return _hold("PACKET_INCOMPLETE")
        name = request.get("packetName")
        packet_pin = _packet_digest(data_root, day, name, packet)
        if not packet_pin:
            return _hold("PACKET_NOT_VERIFIED")
        try:
            provider = FinalCloseProvider(packet, day, symbols, now)
        except (TypeError, ValueError, OverflowError):
            return _hold("PACKET_INVALID")
        repo.source_identity = symbols, name, packet_pin, pin
        payload = cli._persist_toss_market_context(
            config, repo, day, provider, {"roster_sha256": pin, "packet_sha256": packet_pin},
            scheduled=True, shared_final=True,
        )
        stored = _stored_counts(db, day)
        if any(stored[key] != payload[key] for key in stored) or not db.execute(
            "SELECT 1 FROM operation_events WHERE business_date=? AND component='toss-market-context' "
            "AND event_type='capture' AND status=? AND detail LIKE '%owner=shared_next;%'",
            (day.isoformat(), payload["capture_status"]),
        ).fetchone():
            raise RuntimeError("Final close storage reconciliation failed")
        if payload["capture_status"] != "completed" or provider.issues or not payload["coverage"].get("complete"):
            db.rollback()
            reason = ("ROSTER_MISMATCH" if "universe:independent_roster_mismatch" in provider.issues
                      else "SOURCE_PROOF_INCOMPLETE")
            return _hold(reason, payload["coverage"])
        invalid = final_ledger.changed_tables(db, day, repo.expected)
        if invalid:
            db.rollback()
            return _hold("LEDGER_VALUE_MISMATCH", {"invalid_tables": invalid})
        # The mutable catalog is shared across dates. Check exactly the fields written by this
        # capture now, while historical readers use the dated names and instrument types.
        for entry in repo.capture_metadata:
            stored_metadata = db.execute(
                "SELECT stock_name,updated_at,source FROM stock_metadata WHERE stock_code=?", (entry.stock_code,),
            ).fetchone()
            if not stored_metadata or tuple(stored_metadata) != (entry.stock_name, entry.updated_at.isoformat(),entry.source):
                db.rollback()
                return _hold("METADATA_WRITE_MISMATCH", {"missing_domains":["security_metadata"]})
        finished = clock() if clock else now
        if (finished.utcoffset() is None or finished < now or not cli._close_received_on(finished, day)):
            db.rollback()
            return _hold("COMMIT_WINDOW_EXPIRED")
        if (_authority(data_root, day, finished.astimezone(KST))[1] != pin
                or _packet_digest(data_root, day, name, packet) != packet_pin):
            db.rollback()
            return _hold("PROOF_CHANGED_BEFORE_COMMIT")
        checked = final_ledger.inspect(db, data_root, day)
        if not checked or not checked.get("canonicalStored"):
            db.rollback()
            return _hold("LEDGER_PROOF_MISMATCH", (checked or {}).get("coverage"))
        db.commit()
        try:
            db.execute("BEGIN")
            after = final_ledger.inspect(db, data_root, day)
        except sqlite3.Error:
            after = None
        if not after or not after.get("canonicalStored"):
            failure = _hold("LEDGER_POSTCOMMIT_UNVERIFIED", (after or {}).get("coverage"))
            # A committed transaction cannot be undone here. Do not hide it behind an unverified status.
            failure["committedButUnverified"] = True
            failure["coverage"]["observedStored"] = stored
            return failure
        return {
            "state": "COMPLETED", "canonicalStored": True,
            "coverage": {**payload["coverage"], **after["coverage"], "stored": stored, "formal_proof": True,
                         "roster_sha256": pin, "packet_sha256": packet_pin},
            "observed_at": payload["observed_at"], "scope": "TOSS_KR_TOP20_AND_DAILY_CANDIDATES",
            "officialKrx": False, "fullMarketPrices": False,
        }


def main() -> int:
    if (socket.gethostname().upper() != "UNCONFIGURED_OPERATOR" or os.environ.get("STOCK_MONITOR_SHARED_FINAL_CLOSE") != "1"
            or os.environ.get("STOCK_MONITOR_SHARED_FINAL_CLOSE_PORT") != "8780"):
        return 4
    try:
        path = Path(os.environ["STOCK_MONITOR_DB_PATH"])
        if not path.is_absolute() or path.resolve(strict=True) != path:
            return 4
        raw = sys.stdin.buffer.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            raise ValueError("Oversized packet")
        request = json.loads(raw, object_pairs_hook=_unique_object)
        if not isinstance(request, dict):
            raise ValueError("Invalid request")
        config = RuntimeConfig.from_env(db_path=path, load_dotenv=False)
        result = handle(request, config, datetime.now(KST), clock=lambda: datetime.now(KST))
    except (KeyError, ValueError, TypeError, OverflowError, OSError, RuntimeError, sqlite3.Error) as exc:
        result = {"state": "FAILED", "reason": type(exc).__name__}
    print(json.dumps(result, ensure_ascii=True, allow_nan=False))
    return 0 if result["state"] != "FAILED" else 3


if __name__ == "__main__":
    raise SystemExit(main())

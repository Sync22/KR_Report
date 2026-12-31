"""Exact source-to-row comparison for the shared MING close, without DB schema changes."""
from __future__ import annotations

from datetime import date, datetime
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import struct
import tempfile
from collections import Counter

SOURCE = "toss_openapi"
SCOPE = "toss_kr_top20_and_daily_candidates"
VERSION = 2
PIN = re.compile("[A-F0-9]{64}")
MAX_BYTES = 8 * 1024 * 1024
DOMAINS = {
    "toss_market_context_snapshots": "top20",
    "stock_market_daily": "top20",
    "etf_daily_snapshots": "top20",
    "market_index_daily": "market_indices",
    "market_investor_flow_daily": "market_flow",
    "toss_priority_quote_baselines": "candidate_close_reassessment",
    "stock_investor_flow_daily": "candidate_close_reassessment",
    "toss_stock_universe_cache": "stock_universe",
}
# Natural identity within one (business_date, source). Comparing the full typed row additionally
# binds rank assignment, timestamps, market, security type, units and all actual values.
KEYS = {
    "toss_market_context_snapshots": ("rank", "stock_code"),
    "stock_market_daily": ("stock_code", "market"),
    "etf_daily_snapshots": ("etf_code",),
    "market_index_daily": ("index_series", "index_name"),
    "market_investor_flow_daily": ("market", "investor_type"),
    "toss_priority_quote_baselines": ("stock_code", "baseline_time"),
    "stock_investor_flow_daily": ("stock_code", "investor_type"),
    "toss_stock_universe_cache": ("market", "stock_code", "isin_code", "security_type"),
}

def encode(value):
    if value is None:
        return None
    if isinstance(value, date):
        value = value.isoformat()
    if isinstance(value, str):
        return "s" + value
    if isinstance(value, int):
        return "i" + str(int(value))
    if isinstance(value, float) and math.isfinite(value):
        return "r" + struct.pack(">d", value if value else 0.0).hex()
    raise ValueError("UNSUPPORTED_LEDGER_VALUE")


def projection(db, day, planned):
    if set(planned) != set(KEYS):
        raise ValueError("INCOMPLETE_PROJECTION")
    result = {}
    for table, key in KEYS.items():
        layout = [(x[1], x[2]) for x in db.execute(f"PRAGMA table_info({table})")]
        columns = [name for name, _ in layout]
        if not set((*key, "business_date", "source")) <= set(columns):
            raise ValueError("INVALID_PROJECTION_SCHEMA")
        rows = []
        identities = set()
        for item in planned[table]:
            if item.business_date != day or item.source != SOURCE:
                raise ValueError("INVALID_PROJECTION_SCOPE")
            identity = tuple(getattr(item, name) for name in key)
            if identity in identities or None in identity:
                raise ValueError("DUPLICATE_PROJECTION_KEY")
            identities.add(identity)
            values = []
            for name, kind in layout:
                value = getattr(item, name)
                values.append(encode(float(value) if kind == "REAL" and value is not None else value))
            rows.append(values)
        result[table] = {"columns": columns, "rows": rows}
    return result


def changed_tables(db: sqlite3.Connection, day: date, expected: dict) -> list[str]:
    if set(expected) != set(KEYS):
        raise ValueError("INCOMPLETE_LEDGER")
    invalid = []
    for table in KEYS:
        try:
            saved = db.execute(f"SELECT * FROM {table} WHERE business_date=? AND source=?", (day.isoformat(), SOURCE))
        except sqlite3.OperationalError as error:
            if not str(error).lower().startswith(("no such table:", "no such column:")):
                raise
            invalid.append(table)
            continue
        descriptor = expected[table]
        if [x[0] for x in saved.description] != descriptor["columns"]:
            invalid.append(table)
            continue
        wanted = Counter(tuple(row) for row in descriptor["rows"])
        if any(n != 1 for n in wanted.values()) or Counter(tuple(map(encode, r)) for r in saved) != wanted:
            invalid.append(table)
    return invalid


def read_bytes(path: Path) -> bytes:
    if not path.is_absolute() or path.resolve(strict=True) != path or not path.is_file():
        raise ValueError("INVALID_EVIDENCE_PATH")
    stat = path.stat()
    if not 0 < stat.st_size <= MAX_BYTES or stat.st_nlink != 1:
        raise ValueError("INVALID_EVIDENCE_FILE")
    with path.open("rb") as f:
        raw = f.read(MAX_BYTES + 1)
    if len(raw) != stat.st_size:
        raise ValueError("EVIDENCE_CHANGED")
    return raw


def digest(raw: bytes):
    return sha256(raw).hexdigest().upper()


def publish(path: Path, raw: bytes):
    """Publish only in a previously verified directory. Never change an old receipt."""
    if len(raw) > MAX_BYTES or path.parent.resolve(strict=True) != path.parent:
        raise ValueError("INVALID_PROOF_DESTINATION")
    if not os.path.lexists(path):
        fd, name = tempfile.mkstemp(dir=path.parent, suffix=".pending")
        try:
            with os.fdopen(fd, "wb") as target:
                target.write(raw)
                target.flush()
                os.fsync(target.fileno())
            try:
                if os.name == "nt":
                    os.rename(name, path)  # On Windows rename never replaces an existing file.
                else:
                    os.link(name, path)
            except FileExistsError:
                pass
        finally:
            Path(name).unlink(missing_ok=True)
    if read_bytes(path) != raw:
        raise ValueError("EVIDENCE_COLLISION")


def seal(root, day, event, symbols, packet_name, packet_pin, roster_pin, tables):
    document = {
        "schema": VERSION, "date": day.isoformat(), "scope": SCOPE, "source": SOURCE,
        "eventAt": event.event_time.isoformat(), "detailSha256": digest(event.detail.encode()),
        "packet": packet_name, "packetSha256": packet_pin, "rosterSha256": roster_pin,
        "cohort": list(symbols), "tables": tables,
    }
    raw = json.dumps(document, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()
    pin = digest(raw)
    publish(root / "toss-final-close" / day.isoformat() / f"ledger-v2-{pin}.json", raw)
    return pin


def latest_event(db, day):
    rows = db.execute(
        "SELECT event_time, event_type, status, detail FROM operation_events WHERE business_date=? "
        "AND component='toss-market-context' AND event_type IN ('capture','manual-capture') "
        "AND status IN ('completed','partial') ORDER BY id DESC LIMIT 2", (day.isoformat(),)
    ).fetchall()
    if not rows:
        return None
    return tuple(rows[0]) if len(rows) == 1 else ("", "", "duplicate", "")


def load_verified(root, day, event):
    from stock_monitor import cli

    stamp, kind, status, detail = event
    if (kind != "capture" or status != "completed" or not isinstance(detail, str)
            or not cli._close_received_on(datetime.fromisoformat(stamp), day)
            or not cli._shared_final_proof(detail, day, event_time=datetime.fromisoformat(stamp))):
        raise ValueError("INVALID_CAPTURE_EVENT")
    original, _, pin = detail.rpartition("; ledger_sha256=")
    if not PIN.fullmatch(pin):
        raise ValueError("LEDGER_SEAL_REQUIRED")
    base = root / "toss-final-close" / day.isoformat()
    raw = read_bytes(base / f"ledger-v2-{pin}.json")
    if digest(raw) != pin:
        raise ValueError("LEDGER_SEAL_CHANGED")
    document = json.loads(raw)
    fields = dict(x.strip().split("=", 1) for x in original.split(";") if "=" in x)
    if (document["schema"] != VERSION or document["date"] != day.isoformat() or document["scope"] != SCOPE
            or document["source"] != SOURCE or document["eventAt"] != stamp
            or document["detailSha256"] != digest(original.encode())
            or document["packetSha256"] != fields["packet_sha256"] or document["rosterSha256"] != fields["roster_sha256"]
            or not re.fullmatch(r"attempt-0[1-3]\.json", document["packet"])):
        raise ValueError("LEDGER_SCOPE_CHANGED")
    packet_raw = read_bytes(base / document["packet"])
    roster_raw = read_bytes(root / "toss-final-authority" / f"{day}.json")
    if digest(packet_raw) != document["packetSha256"] or digest(roster_raw) != document["rosterSha256"]:
        raise ValueError("ORIGINAL_PROOF_CHANGED")
    packet = json.loads(packet_raw)
    if (packet["date"] != day.isoformat() or packet["symbols"] != document["cohort"]
            or packet["state"] != "COLLECTED" or packet["errors"] != {}):
        raise ValueError("SOURCE_COHORT_CHANGED")
    return document, pin


def inspect(db, root, day):
    """All data is inspected inside the caller's single SQLite read or write transaction."""
    if not db.in_transaction:
        raise ValueError("SNAPSHOT_REQUIRED")
    event = latest_event(db, day)
    if event is None:
        return None
    try:
        document, pin = load_verified(root, day, event)
        invalid = changed_tables(db, day, document["tables"])
        missing = {DOMAINS[t] for t in invalid}
        current = [r[0] for r in db.execute(
            "SELECT TRIM(stock_code) FROM daily_stock_summaries WHERE business_date=? ORDER BY TRIM(stock_code)",
            (day.isoformat(),))]
        if current != document["cohort"]:
            missing.add("candidate_close_reassessment")
        if "stock_universe" in missing:
            missing.update(("top20", "candidate_close_reassessment"))
        ok = not missing
        return {"state": "ALREADY_SAVED" if ok else "PREVIOUS_PARTIAL", "canonicalStored": ok,
                "packet": document["packet"], "packetSha256": document["packetSha256"],
                "rosterSha256": document["rosterSha256"], "formalProof": True,
                "coverage": {"complete": ok, "formal_proof": True, "ledger_sha256": pin,
                             "packet_sha256": document["packetSha256"], "roster_sha256": document["rosterSha256"],
                             "missing_domains": sorted(missing), "invalid_tables": invalid},
                **({} if ok else {"reason": "LEDGER_VALUE_MISMATCH"})}
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError, AttributeError, OverflowError, RecursionError):
        return {"state": "PREVIOUS_PARTIAL", "canonicalStored": False, "reason": "LEDGER_SOURCE_UNVERIFIED",
                "coverage": {"complete": False, "missing_domains": ["source_validation"]}}

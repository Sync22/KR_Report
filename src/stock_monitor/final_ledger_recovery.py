"""Rebuild only a private, verifiable *copy* of a completed close. Never mutate live tables."""
from __future__ import annotations
from contextlib import closing
from datetime import date
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import struct
import tempfile

from stock_monitor import final_ledger as ledger

BASE = {"canonicalStored": False, "fillEligible": False, "formalABEligible": False,
        "providerCalls": 0, "orders": 0, "liveDbWrites": 0}
_NAME = re.compile(r"[a-z][a-z_0-9]*")


def _cell(text):
    if text is None:
        return None
    if text.startswith("i"):
        return int(text[1:])
    if text.startswith("r"):
        return struct.unpack(">d", bytes.fromhex(text[1:]))[0]
    if text.startswith("s"):
        return text[1:]
    raise ValueError("UNKNOWN_CELL")


def _file_digest(p):
    stat = p.stat()
    if p.resolve(strict=True) != p or stat.st_nlink != 1 or not 0 < stat.st_size < 64*1024*1024:
        raise ValueError("COPY_PATH_UNSAFE")
    sha=hashlib.sha256()
    with p.open("rb") as source:
        for chunk in iter(lambda:source.read(1<<20),b""):
            sha.update(chunk)
    return sha.hexdigest().upper()


def _verify_copy(folder, pin, day, tables):
    path = folder/"projection.sqlite3"
    if (folder.resolve(strict=True) != folder or not folder.is_dir()
            or {p.name for p in folder.iterdir()} != {"projection.sqlite3", "receipt.json"}):
        raise ValueError("INVALID_COPY_DIRECTORY")
    receipt = json.loads(ledger.read_bytes(folder/"receipt.json"))
    if receipt != {**BASE, "schema": 1, "ledgerSha256": pin, "date": day.isoformat(),
                   "scope": ledger.SCOPE, "databaseSha256": _file_digest(path)}:
        raise ValueError("COPY_HASH_MISMATCH")
    # This is a sealed, closed, independent projection. The operating DB never uses immutable=1.
    with closing(sqlite3.connect(path.as_uri()+"?mode=ro&immutable=1", uri=True, timeout=2)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("BEGIN")
        actual = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if (actual != set(ledger.KEYS) or db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]
                or ledger.changed_tables(db, day, tables)
                or any(db.execute(f"SELECT count(*) FROM {t}").fetchone()[0] != len(tables[t]["rows"]) for t in ledger.KEYS)):
            raise ValueError("COPY_READBACK_MISMATCH")
    return receipt


def _publish(root, day, pin, tables):
    directory = root / "toss-final-close" / day.isoformat() / "recovered"
    if directory.parent.resolve(strict=True) != directory.parent:
        raise ValueError("INVALID_PARENT")
    directory.mkdir(mode=0o700, exist_ok=True)
    if directory.resolve(strict=True) != directory:
        raise ValueError("INVALID_DIRECTORY")
    final = directory / pin
    if os.path.lexists(final):
        return _verify_copy(final, pin, day, tables), True
    with tempfile.TemporaryDirectory(dir=directory, prefix=".staging-") as temp:
        candidate = Path(temp)/"sealed"
        candidate.mkdir(mode=0o700)
        path = candidate/"projection.sqlite3"
        with closing(sqlite3.connect(path)) as db:
            db.execute("PRAGMA synchronous=FULL")
            db.execute("BEGIN IMMEDIATE")
            for name in ledger.KEYS:
                block = tables[name]
                cols = block["columns"]
                if not cols or len(cols) != len(set(cols)) or not all(_NAME.fullmatch(c) for c in cols):
                    raise ValueError("INVALID_COLUMN")
                # No source DDL, triggers or arbitrary SQL are copied. Preserve the SQLite storage classes.
                db.execute(f"CREATE TABLE {name} ("+",".join('"'+column+'"' for column in cols)+")")
                db.executemany(f"INSERT INTO {name} VALUES ("+",".join("?" for _ in cols)+")",
                               (tuple(_cell(v) for v in row) for row in block["rows"]))
            db.commit()
        receipt = {**BASE, "schema": 1, "ledgerSha256": pin, "date": day.isoformat(),
                   "scope": ledger.SCOPE, "databaseSha256": _file_digest(path)}
        ledger.publish(candidate/"receipt.json", json.dumps(receipt, sort_keys=True).encode())
        _verify_copy(candidate, pin, day, tables)
        try:
            candidate.rename(final)
            reused = False
        except OSError:
            if not final.is_dir():
                raise
            reused = True
        return _verify_copy(final, pin, day, tables), reused


def reconcile(db_path: Path, day: date):
    """Only sealed canonical evidence may be replayed. A later observation never qualifies."""
    if not db_path.is_absolute() or db_path.resolve(strict=True) != db_path or not db_path.is_file():
        raise ValueError("INVALID_DB_PATH")
    with closing(sqlite3.connect(db_path.as_uri()+"?mode=ro", uri=True, timeout=3)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("BEGIN")
        check = ledger.inspect(db, db_path.parent, day)
        if not check:
            return {**BASE, "state":"UNVERIFIED", "reason":"NO_CANONICAL_EVENT"}
        if check["canonicalStored"]:
            return {**BASE, "state":"VERIFIED_ORIGINAL", "canonicalStored":True,
                    "ledgerSha256":check["coverage"]["ledger_sha256"]}
        if not check["coverage"].get("invalid_tables"):
            return {**BASE, "state":"UNVERIFIED", "reason":check.get("reason","INCOMPLETE_PROOF")}
        doc, pin = ledger.load_verified(db_path.parent, day, ledger.latest_event(db,day))
        cohort = [x[0] for x in db.execute("SELECT trim(stock_code) FROM daily_stock_summaries "
                                           "WHERE business_date=? ORDER BY trim(stock_code)", (day.isoformat(),))]
        if cohort != doc["cohort"]:
            return {**BASE,"state":"UNVERIFIED","reason":"CURRENT_COHORT_CHANGED"}
        domains = sorted({ledger.DOMAINS[t] for t in check["coverage"]["invalid_tables"]})
        receipt, reused = _publish(db_path.parent, day, pin, doc["tables"])
        # Source inputs might be replaced while the derivative is being built.
        if ledger.load_verified(db_path.parent, day, ledger.latest_event(db,day))[1] != pin:
            return {**BASE,"state":"UNVERIFIED","reason":"SOURCE_CHANGED_DURING_REPAIR"}
        return {**receipt, "state":"RECOVERED_COPY", "restoredDomains":domains, "reused":reused}

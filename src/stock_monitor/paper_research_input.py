"""Read an isolated, fixture-free research DB for saved Toss close observations only."""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
from contextlib import closing
from datetime import date, datetime, time
from pathlib import Path
from zoneinfo import ZoneInfo

from stock_monitor.report_source_integrity import (
    CONFIRMED_MARKET_FIXTURE, CONFIRMED_REPORT_FIXTURES,
    is_confirmed_fixture_row, is_confirmed_market_fixture_row,
)
from stock_monitor.report_source_integrity_audit import _audit

KST = ZoneInfo("Asia/Seoul")
_MAX_CANDIDATES = 256
_MAX_ROSTER = 100_000
_MISSING_DOMAINS = {"top20", "security_metadata", "market_indices", "market_flow",
                   "candidate_close_reassessment", "stock_universe", "source_validation",
                   "full_market_price_coverage", "full_market_ohlcv"}


def _stamp(value: object) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return stamp.astimezone(KST) if stamp.tzinfo and stamp.utcoffset() is not None else None


def _money(value: object, *, positive: bool = False) -> int | None:
    if type(value) is not int or (value <= 0 if positive else value < 0):
        return None
    return value


def _detail_fields(detail: str) -> dict[str, str]:
    fields = {}
    for part in detail[:65_536].split(";"):
        key, separator, value = part.strip().partition("=")
        if separator and key not in fields:
            fields[key] = value
    return fields


def _json_detail(fields: dict[str, str], key: str) -> dict | None:
    try:
        result = json.loads(fields[key])
        return result if isinstance(result, dict) else None
    except (KeyError, TypeError, ValueError):
        return None


def _copy_is_verified(db: sqlite3.Connection) -> bool:
    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
    required = {"reports", "stock_market_daily", "report_membership_days", "report_membership_members",
                "source_integrity_report_quarantine", "source_integrity_rehearsal_price_quarantine"}
    if not required <= tables:
        return False
    if db.execute("PRAGMA user_version").fetchone()[0] != 14:
        return False
    audit = _audit(db)
    if (audit["confirmed_report_fixture_count"] or audit["confirmed_market_fixture_count"]
            or audit["unconfirmed_report_key_matches"] or audit["unconfirmed_market_key_match"]):
        return False
    quarantined = list(db.execute("SELECT * FROM source_integrity_report_quarantine"))
    expected = {row.identity_key for row in CONFIRMED_REPORT_FIXTURES}
    if len(quarantined) != len(expected) or any(not is_confirmed_fixture_row(dict(row)) for row in quarantined):
        return False
    if {row["identity_key"] for row in quarantined} != expected:
        return False
    prices = list(db.execute("SELECT * FROM source_integrity_rehearsal_price_quarantine"))
    if len(prices) != 1 or not is_confirmed_market_fixture_row(dict(prices[0])):
        return False
    return db.execute("PRAGMA integrity_check").fetchone()[0] == "ok" and db.execute(
        "PRAGMA foreign_key_check").fetchone() is None


def _verified_timestamp(raw: object, basis: date, cutoff: datetime, *, not_before: datetime | None = None) -> datetime | None:
    value = _stamp(raw)
    if value is None or value.date() != basis or value > cutoff or (
        not_before is not None and value < not_before
    ):
        return None
    return value


def _unverified_copy(basis: date, reason: str) -> dict:
    return {"state": "RESEARCH_COPY_UNVERIFIED", "basisDate": basis.isoformat(), "reason": reason,
            "officialKrx": False, "armAdmitted": {"A": False, "B": False}, "simulatedFills": None}


def read_research_observation(
    path: Path, expected_sha256: str, basis: date, cutoff: datetime,
) -> dict:
    """Read a pinned research copy. Result cannot authorize A/B, fills or official KRX."""
    if not isinstance(path, Path) or not isinstance(basis, date) or isinstance(basis, datetime):
        raise TypeError("research path and basis date are required")
    if (not isinstance(expected_sha256, str) or not re.fullmatch(r"[A-Fa-f0-9]{64}", expected_sha256)
            or not isinstance(cutoff, datetime) or cutoff.tzinfo is None or cutoff.utcoffset() is None):
        raise ValueError("research hash and aware cutoff are required")
    cutoff = cutoff.astimezone(KST)
    target = path.resolve(strict=True)
    if target != path.absolute() or not target.is_file() or target.is_symlink():
        raise ValueError("research DB must be a direct regular file")
    if any(Path(str(target) + suffix).exists() for suffix in ("-wal", "-shm", "-journal")):
        return _unverified_copy(basis, "SQLITE_SIDECAR_PRESENT")
    with target.open("rb") as source:
        before = target.stat()
        digest = hashlib.file_digest(source, "sha256").hexdigest()
        after = target.stat()
    if (digest.casefold() != expected_sha256.casefold() or
            (before.st_size, before.st_mtime_ns, before.st_ino) != (after.st_size, after.st_mtime_ns, after.st_ino)):
        return _unverified_copy(basis, "PIN_MISMATCH")
    connect_uri = f"{target.as_uri()}?mode=ro&immutable=1"
    try:
        with closing(sqlite3.connect(connect_uri, uri=True, timeout=3)) as db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA query_only=ON")
            db.execute("BEGIN")
            if not _copy_is_verified(db):
                return {"state": "FIXTURE_OR_COPY_UNVERIFIED", "basisDate": basis.isoformat(),
                        "officialKrx": False, "armAdmitted": {"A": False, "B": False},
                        "simulatedFills": None}
            capture = db.execute(
                "SELECT event_time,status,detail FROM operation_events "
                "WHERE component='toss-market-context' AND event_type='capture' AND business_date=? "
                "ORDER BY event_time DESC,id DESC LIMIT 1", (basis.isoformat(),),
            ).fetchone()
            common = {"schemaVersion": 1, "basisDate": basis.isoformat(), "checkedAt": cutoff.isoformat(),
                      "officialKrx": False, "marketWide": False, "armAdmitted": {"A": False, "B": False},
                      "writesCanonicalLedger": False, "writesFallbackLedger": False,
                      "providerCalls": 0, "simulatedFills": None, "source": "toss_openapi"}
            if capture is None:
                return {**common, "state": "TOSS_CLOSE_INPUT_MISSING", "missingDomains": ["toss_market_context_capture"]}
            captured_at = _verified_timestamp(capture["event_time"], basis, cutoff)
            fields = _detail_fields(capture["detail"] or "")
            capture_start = datetime.combine(basis, time(20, 5), KST)
            capture_end = datetime.combine(basis, time(20, 20), KST)
            if (captured_at is None or not capture_start <= captured_at <= capture_end or
                    fields.get("owner") != "shared_next"):
                return {**common, "state": "TOSS_CLOSE_INPUT_UNVERIFIED",
                        "reason": "SHARED_NEXT_CAPTURE_OR_TIME_NOT_VERIFIED"}
            status = capture["status"]
            if status not in {"completed", "partial", "empty"}:
                return {**common, "state": "TOSS_CLOSE_INPUT_UNVERIFIED", "reason": "INVALID_CAPTURE_STATUS"}
            raw_missing = [item for item in fields.get("missing_domains", "").split(",") if item]
            missing = sorted(set(raw_missing) & _MISSING_DOMAINS)
            if set(raw_missing) - _MISSING_DOMAINS:
                missing.append("source_validation")
            source_times = _json_detail(fields, "source_times") or {}
            try:
                ranked_at = _verified_timestamp(source_times.get("ranking"), basis, cutoff,
                                                not_before=datetime.combine(basis, time(20), KST))
            except (TypeError, ValueError):
                ranked_at = None
            valid_ranking = ranked_at is not None
            if not valid_ranking:
                missing.append("top20")
            ranked = {}
            for row in db.execute(
                "SELECT rank,stock_code,trading_amount,trading_volume,observed_at,checked_at FROM toss_market_context_snapshots "
                "WHERE business_date=? AND source='toss_openapi' ORDER BY rank,stock_code", (basis.isoformat(),),
            ):
                observed = _verified_timestamp(row["observed_at"], basis, captured_at,
                                               not_before=datetime.combine(basis, time(20), KST))
                received = _verified_timestamp(row["checked_at"], basis, captured_at)
                if (not valid_ranking or observed != ranked_at or received is None or observed > received or
                        not 1 <= row["rank"] <= 20 or row["stock_code"] in ranked):
                    continue
                amount = _money(row["trading_amount"])
                ranked[row["stock_code"]] = {"rank": row["rank"], "turnoverKrw": amount,
                    "priceKrw": None, "market": None, "sourceAt": observed.isoformat(),
                    "receivedAt": received.isoformat(), "validForPaperFill": False}
            if len(ranked) != 20 or {row["rank"] for row in ranked.values()} != set(range(1, 21)) or any(
                row["turnoverKrw"] is None for row in ranked.values()
            ):
                missing.append("top20")
            listings = {}
            for row in db.execute(
                "SELECT stock_code,stock_name,market,security_type,is_common_share,fetched_at FROM toss_stock_universe_cache "
                "WHERE business_date=? AND source='toss_openapi' AND market IN ('KOSPI','KOSDAQ') "
                "AND security_type='STOCK' AND is_common_share=1 ORDER BY market,stock_code", (basis.isoformat(),),
            ):
                if _verified_timestamp(row["fetched_at"], basis, cutoff) is None or row["stock_code"] in listings:
                    missing.append("stock_universe")
                    continue
                listings[row["stock_code"]] = (row["stock_name"], row["market"])
            roster_count = len(listings)
            if roster_count == 0 or roster_count > _MAX_ROSTER:
                missing.append("stock_universe")
            turnover_sample = []
            sample_count = 0
            candidate_receipts = _json_detail(fields, "candidate_field_receipts") or {}
            for row in db.execute(
                "SELECT business_date,stock_code,stock_name,market,close_price,turnover,fetched_at FROM stock_market_daily "
                "WHERE business_date=? AND source='toss_openapi' AND market IN ('KOSPI','KOSDAQ') ORDER BY stock_code",
                (basis.isoformat(),),
            ):
                received = _verified_timestamp(row["fetched_at"], basis, cutoff)
                if row["stock_code"] not in listings or received is None:
                    continue
                top = ranked.get(row["stock_code"])
                source_at = (top or {}).get("sourceAt")
                if source_at is None:
                    candidate = candidate_receipts.get(row["stock_code"], {})
                    price = candidate.get("market_price", {}) if isinstance(candidate, dict) else {}
                    source_at = price.get("source_observed_at")
                    if _verified_timestamp(source_at, basis, received,
                                           not_before=datetime.combine(basis, time(20), KST)) is None:
                        continue
                close = _money(row["close_price"], positive=True)
                turnover = _money(row["turnover"])
                if close is None or turnover is None or (top and turnover != top["turnoverKrw"]):
                    continue
                sample_count += 1
                if len(turnover_sample) < 20:
                    turnover_sample.append({
                        "symbol": row["stock_code"], "market": row["market"],
                        "priceKrw": close, "turnoverKrw": turnover,
                        "sourceAt": source_at, "receivedAt": received.isoformat(),
                        "validForPaperFill": False,
                    })
            candidates = [row["stock_code"] for row in db.execute(
                "SELECT stock_code FROM daily_stock_summaries WHERE business_date=? AND stock_code IS NOT NULL "
                "AND stock_code<>'' ORDER BY stock_code", (basis.isoformat(),),
            )]
            candidate_count = len(set(candidates))
            missing.append("full_market_ohlcv")
            if sample_count < roster_count:
                missing.append("full_market_price_coverage")
            if candidate_count > _MAX_CANDIDATES:
                return {**common, "state": "TOSS_RESEARCH_SAMPLE_BOUNDED",
                        "captureStatus": status, "capturedAt": captured_at.isoformat(), "rosterCount": roster_count,
                        "sampleCount": sample_count, "candidateCount": candidate_count,
                        "missingDomains": sorted(set(missing + ["candidate_close_reassessment"]))}
            candidates_seen = []
            for symbol in sorted(set(candidates)):
                row = db.execute(
                    "SELECT close_price,turnover,fetched_at FROM stock_market_daily "
                    "WHERE business_date=? AND stock_code=? AND source='toss_openapi'", (basis.isoformat(), symbol),
                ).fetchone()
                baseline = db.execute(
                    "SELECT last_price,fetched_at FROM toss_priority_quote_baselines "
                    "WHERE business_date=? AND stock_code=? AND baseline_time='20:00' AND source='toss_openapi'",
                    (basis.isoformat(), symbol),
                ).fetchone()
                receipt = candidate_receipts.get(symbol, {})
                receipt = receipt if isinstance(receipt, dict) else {}
                price = receipt.get("baseline" if baseline else "market_price", {})
                price = price if isinstance(price, dict) else {}
                source_at = price.get("source_observed_at")
                valid_source = _verified_timestamp(source_at, basis, cutoff,
                                                   not_before=datetime.combine(basis, time(20), KST))
                baseline_price = _money(baseline["last_price"], positive=True) if baseline else None
                baseline_received = _verified_timestamp(baseline["fetched_at"], basis, captured_at) if baseline else None
                row_received = _verified_timestamp(row["fetched_at"], basis, captured_at) if row else None
                price_saved = baseline_price or (_money(row["close_price"], positive=True) if row else None)
                received = baseline_received if baseline else row_received
                stored_received = received
                if price_saved is not None and (
                    _verified_timestamp(source_at, basis, captured_at,
                                        not_before=datetime.combine(basis, time(20), KST)) is None
                    or not received or not stored_received or received != stored_received or received > captured_at
                    or price.get("received_at") != received.isoformat()
                    or _money(price.get("value"), positive=True) != price_saved
                ):
                    valid_source = None
                top = ranked.get(symbol)
                turnover = _money(row["turnover"]) if row else None
                if turnover is None and top:
                    turnover = top["turnoverKrw"]
                if top and turnover != top["turnoverKrw"]:
                    turnover = None
                turnover_received = _verified_timestamp(top["receivedAt"], basis, captured_at) if top else None
                candidates_seen.append({
                    "symbol": symbol, "priceKrw": price_saved,
                    "turnoverKrw": turnover,
                    "available": bool(valid_source and received and received <= captured_at and price_saved is not None),
                    "sourceAt": valid_source.isoformat() if valid_source else None,
                    "receivedAt": received.isoformat() if received else None,
                    "turnoverSourceAt": top["sourceAt"] if top and turnover is not None else None,
                    "turnoverReceivedAt": turnover_received.isoformat() if turnover is not None and turnover_received else None,
                    "validForPaperFill": False,
                })
            index_count = db.execute(
                "SELECT COUNT(DISTINCT index_series) FROM market_index_daily WHERE business_date=? "
                "AND source='toss_openapi' AND index_series IN ('KOSPI','KOSDAQ') "
                "AND close_index IS NOT NULL AND change_percent IS NOT NULL", (basis.isoformat(),),
            ).fetchone()[0]
            if index_count < 2:
                missing.append("market_indices")
            flow_count = db.execute(
                "SELECT COUNT(DISTINCT market || ':' || investor_type) FROM market_investor_flow_daily "
                "WHERE business_date=? AND source='toss_openapi' AND market IN ('KOSPI','KOSDAQ') "
                "AND investor_type IN ('개인','외국인','기관') AND buy_amount IS NOT NULL AND sell_amount IS NOT NULL",
                (basis.isoformat(),),
            ).fetchone()[0]
            if flow_count < 6:
                missing.append("market_flow")
            if any(not item["available"] for item in candidates_seen):
                missing.append("candidate_close_reassessment")
            missing = sorted(set(missing))
            return {
                **common, "state": "TOSS_RESEARCH_OBSERVED_PARTIAL",
                "captureStatus": status, "capturedAt": captured_at.isoformat(),
                "rosterCount": roster_count, "sampleCount": sample_count,
                "candidateCount": candidate_count, "candidateObservedCount": sum(item["available"] for item in candidates_seen),
                "marketIndexCount": index_count, "marketFlowGroupCount": flow_count,
                "rows": turnover_sample, "candidates": candidates_seen,
                "top20Count": len(ranked), "missingDomains": missing,
                "sourceTimes": {"ranking": ranked_at.isoformat() if ranked_at else None},
                "researchTurnoverSample": {
                    "cohort": "TOSS_SAVED_CLOSE_TURNOVER_NOT_AB", "basisDate": basis.isoformat(),
                    "marketWide": False, "eligibleForPaperTrading": False,
                    "sampleCount": sample_count, "rosterCount": roster_count,
                },
            }
    except sqlite3.Error:
        return _unverified_copy(basis, "SQLITE_READ_FAILED")

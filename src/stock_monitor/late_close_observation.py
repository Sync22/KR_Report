"""Offline append-only reconciliation of private final-close receipts and follow-up DTOs."""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from contextlib import closing
from contextlib import closing
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import sqlite3
import tempfile
from typing import Mapping, Sequence

KST = timezone(timedelta(hours=9))
OUTPUT_NAME = "TossFinalLateObservation-v1"
PRIVATE_KEYS = {"accesstoken", "authorization", "bearer", "clientsecret", "apikey",
                "headers", "secret", "token", "credentials", "password"}
PACKET_KEYS = re.compile(r"^(calendar|ranking|metadata|indices|candles:(KOSPI|KOSDAQ)|flow:(KOSPI|KOSDAQ)|universe:(KOSPI|KOSDAQ|KR_ETC)|price:[0-9A-Z]{6}|investor:[0-9A-Z]{6}|price-batch:[0-9A-Z,]+)$")
TIME_KEYS = {"timestamp", "updatedAt", "rankedAt", "startTime", "endTime"}


class LateObservationError(ValueError):
    pass


def _need(ok: bool, code: str) -> None:
    if not ok:
        raise LateObservationError(code)


def _sha(raw: bytes) -> str:
    return sha256(raw).hexdigest().upper()


def _compact(value: object) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")


def _parse(raw: bytes) -> object:
    def unique(pairs):
        result = {}
        for key, value in pairs:
            _need(key not in result, "DUPLICATE_JSON_KEY")
            result[key] = value
        return result
    def nonfinite(_):
        raise LateObservationError("NON_FINITE_NUMBER")
    try:
        return json.loads(raw, object_pairs_hook=unique, parse_constant=nonfinite)
    except LateObservationError:
        raise
    except (UnicodeError, json.JSONDecodeError, RecursionError) as exc:
        raise LateObservationError("INVALID_JSON") from exc


def _safe(value: object, depth: int = 0) -> bool:
    if depth > 24:
        return False
    if isinstance(value, dict):
        return all(str(k).lower().replace("-", "").replace("_", "") not in PRIVATE_KEYS and _safe(v, depth + 1)
                   for k, v in value.items())
    if isinstance(value, list):
        return len(value) <= 100_000 and all(_safe(x, depth + 1) for x in value)
    if isinstance(value, str) and re.search(r"(?i)\b(?:bearer\s+\S+|authorization\s*:|client_secret\s*=|access_token\s*=)", value):
        return False
    return value is None or type(value) in (str, bool, int, float) and (
        type(value) is not float or value == value and abs(value) != float("inf"))


def _read(path: Path, maximum: int = 8 * 1024 * 1024) -> bytes:
    try:
        _need(path.is_absolute() and path.resolve(strict=True) == path, "SOURCE_PATH_REDIRECTED")
        info = path.stat()
        _need(path.is_file() and info.st_nlink == 1 and 0 < info.st_size <= maximum, "SOURCE_FILE_INVALID")
        raw = path.read_bytes()
        _need(len(raw) == info.st_size and len(raw) <= maximum, "SOURCE_CHANGED_DURING_READ")
        return raw
    except LateObservationError:
        raise
    except OSError as exc:
        raise LateObservationError("SOURCE_UNAVAILABLE") from exc


def _time(value: object, session: str) -> datetime:
    _need(isinstance(value, str) and re.fullmatch(
        r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)", value) is not None,
        "TIME_OFFSET_REQUIRED")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(KST)
    except (ValueError, OverflowError) as exc:
        raise LateObservationError("TIME_INVALID") from exc
    _need(parsed.date().isoformat() == session, "WRONG_SESSION_DATE")
    return parsed


def _times(value: object) -> list[tuple[str, str]]:
    found, pending, seen = [], [(value, "result", 0)], 0
    while pending and seen < 4096:
        node, pointer, depth = pending.pop()
        if depth > 12:
            continue
        if isinstance(node, list):
            pending.extend((item, f"{pointer}[{i}]", depth + 1) for i, item in enumerate(node))
        elif isinstance(node, dict):
            for key, item in node.items():
                seen += 1
                path = f"{pointer}.{key}"
                if key in TIME_KEYS and isinstance(item, str):
                    found.append((path, item))
                elif isinstance(item, (dict, list)):
                    pending.append((item, path, depth + 1))
    return found


def _scope(key: str) -> tuple[str, str]:
    simple = {"calendar": ("calendar", "KR"), "ranking": ("turnover_rank", "KR"),
              "metadata": ("metadata", "KR"), "indices": ("index", "KR")}
    if key in simple:
        return simple[key]
    family, subject = key.split(":", 1)
    names = {"candles": "index_day", "flow": "market_flow", "universe": "universe",
             "price": "candidate_price", "price-batch": "candidate_price_batch", "investor": "candidate_flow"}
    return names[family], subject


def _fact(origin: str, lane: str, subject: str, state: str, source_at: str | None,
          received_at: str | None, pointer: str, payload: object, scope: str, unit: str) -> dict[str, object]:
    return {"origin": origin, "lane": lane, "subject": subject, "state": state, "source_at": source_at,
            "received_at": received_at, "pointer": pointer, "payload": _compact(payload).decode("utf-8"),
            "scope": scope, "unit": unit, "clock_kind": "SOURCE_EVENT" if source_at else "RECEIPT_ONLY",
            "canonical": False, "fill_eligible": False}


def _basis(event: dict) -> dict:
    key = event["key"]
    meaning = ("SESSION_BOUNDARIES" if key == "calendar" else "RANKING_COMPUTED" if key == "ranking" else
               "DAILY_PERIOD_LABEL" if key.startswith("candles:") else "INDEX_SOURCE_TIME" if key == "indices" else
               "RECORD_UPDATED" if key.startswith(("investor:", "flow:")) else
               "LAST_PRICE_SOURCE_TIME" if key.startswith("price-batch:") else "REFERENCE_METADATA")
    scope = ("KR_MARKET_TRADING_AMOUNT_REALTIME_TOP20" if key == "ranking" else
             "TOSS_LISTED_SECURITIES_NOT_OFFICIAL_KRX_ROSTER" if key.startswith("universe:") else
             "KR_INTEGRATED_INVESTOR_VOLUME" if key.startswith("investor:") else
             "MARKET_INVESTOR_AMOUNTS" if key.startswith("flow:") else
             "INDEX_1D" if key.startswith("candles:") else "AS_REPORTED")
    return {"timeMeaning": meaning, "requestedScope": scope, "sourceTimestampInferred": False,
            "canonical": False, "fillEligible": False}


def _receipt_rows(inputs: Sequence[tuple[str, bytes]], session: str, packet: dict,
                  status: dict) -> list[dict[str, object]]:
    rows, seen = [], set()
    for name, raw in inputs:
        envelope = _parse(raw)
        _need(isinstance(envelope, dict) and envelope.get("schema") == 1 and envelope.get("date") == session,
              "R2_RECEIPT_SCOPE")
        _need(set(envelope)=={"schema","date","runAttempt","rosterSha256","cohortSha256","event","basis","evidenceSha256"}
              and _safe(envelope) and envelope.get("cohortSha256")==_sha(_compact(packet["symbols"]))
              and envelope["rosterSha256"]==status.get("rosterSha256"),"R2_RECEIPT_DIFFERENT_COHORT")
        event = envelope.get("event")
        attempt = envelope.get("runAttempt")
        sequence = event.get("sequence") if isinstance(event, dict) else None
        _need(isinstance(event, dict) and type(attempt) is int and 1 <= attempt <= status["attempts"] and
              type(sequence) is int and 1 <= sequence <= 512 and (attempt, sequence) not in seen,
              "R2_RECEIPT_SEQUENCE")
        seen.add((attempt, sequence))
        key = event.get("key")
        _need(event.get("date") == session and event.get("event") in ("response", "error") and
              isinstance(key, str) and PACKET_KEYS.fullmatch(key) is not None and _safe(event),
              "R2_RECEIPT_EVENT_INVALID")
        unsigned = {k: v for k, v in envelope.items() if k != "evidenceSha256"}
        _need(envelope["basis"]==_basis(event),"R2_RECEIPT_BASIS")
        signed = json.dumps(unsigned, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        _need(_sha(signed) == envelope.get("evidenceSha256"), "R2_RECEIPT_HASH_INVALID")
        provider = event.get("providerTime")
        observed = _times(event.get("result")) if event["event"] == "response" else []
        expected = [{"path": p, "value": t} for p, t in observed]
        _need(isinstance(provider, dict) and provider.get("values") == expected, "R2_PROVIDER_TIME_MISMATCH")
        received = _time(event.get("at"), session)
        requested = _time(event.get("requestedAt"), session)
        _need(requested <= received <= _time(status["checkedAt"],session) and
              type(event.get("requestAttempt")) is int and 1<=event["requestAttempt"]<=2 and
              (event["event"] != "error" or event.get("result") is None),
              "R2_RECEIPT_CLOCK_OR_ERROR_INVALID")
        rows.append({"name": name, "sha256": _sha(raw), "attempt": attempt, "sequence": sequence, "event": event})
    rows.sort(key=lambda x: (x["attempt"], x["sequence"]))
    latest = {}
    for row in rows:
        latest[row["event"]["key"]] = row
    for key, value in packet["responses"].items():
        if key not in latest:
            continue
        event = latest[key]["event"]
        if event["event"] == "response":
            _need(event["at"] == value.get("receivedAt") and _compact(event.get("result")) == _compact(value.get("result")),
                  "PACKET_EVENT_MISMATCH")
    return rows


def _followup(path: Path, kind: str, session: str, cutoff: datetime) -> tuple[bytes, dict]:
    raw = _read(path)
    doc = _parse(raw)
    _need(isinstance(doc, dict) and _safe(doc), "FOLLOWUP_INVALID_OR_PRIVATE")
    received = _time(doc.get("fetched_at"), session)
    surface, date_key = (("web-view-toss-priority-quotes", "priority_date") if kind == "quotes" else
                         ("toss-market-context", "reference_date"))
    _need(doc.get("surface") == surface and doc.get("live_fetch") is True and doc.get("configured") is True and
          doc.get("read_only") is True and doc.get("cache") == "miss" and doc.get(date_key) == session and
          doc.get("latest_business_date") == session and received > cutoff + timedelta(minutes=20) and
          all(doc.get(k) is False for k in ("writes_db", "sends_telegram", "registers_scheduler", "affects_ordering")),
          "FOLLOWUP_NOT_READ_ONLY_POSTWINDOW")
    return raw, doc


def _dto_facts(kind: str, doc: dict, session: str) -> list[dict[str, object]]:
    received = _time(doc.get("fetched_at"), session)
    facts = []
    def add(lane, subject, scope, unit, source, pointer, payload):
        try:
            source_at = _time(source, session) if source is not None else None
            state = "LATE_OBSERVATION" if source_at else "TIME_UNPROVEN"
        except LateObservationError:
            source_at, state = None, "INVALID_SOURCE_TIME"
        _need(source is None or (source_at is not None and source_at<=received),"FUTURE_OR_WRONG_FOLLOWUP_TIME")
        facts.append(_fact(kind, lane, subject, state,
                           source_at.isoformat(timespec="milliseconds") if source_at else None,
                           received.isoformat(timespec="milliseconds"), pointer, payload, scope, unit))
    if kind == "quotes":
        symbols, rows = doc.get("symbols"), doc.get("quotes")
        _need(isinstance(symbols, list) and 0 < len(symbols) <= 2 and len(set(symbols)) == len(symbols) and
              all(isinstance(x, str) and re.fullmatch(r"\d{6}", x) for x in symbols) and isinstance(rows, list),
              "TOP2_FOLLOWUP_SCOPE_INVALID")
        _need(all(isinstance(v,dict) and v.get("symbol") in symbols for v in rows)
              and len(rows)==len({v["symbol"] for v in rows}),"TOP2_PRICE_DUPLICATE_OR_WRONG_SYMBOL")
        for symbol in symbols:
            matches = [(i, x) for i, x in enumerate(rows) if isinstance(x, dict) and x.get("symbol") == symbol]
            if len(matches) == 1:
                i, row = matches[0]
                _need(_valid_price(row,symbol), "TOP2_PRICE_INVALID")
                add("candidate_price", symbol, "TOSS_LAST_PRICE_VENUE_UNPROVEN", "KRW",
                    row.get("timestamp"), f"/quotes/{i}",
                    {key: row.get(key) for key in ("symbol", "lastPrice", "currency", "timestamp")})
            else:
                add("candidate_price", symbol, "TOSS_LAST_PRICE_VENUE_UNPROVEN", "KRW",
                    None, "/quotes", {"matchCount": len(matches)})
        trading = doc.get("investor_trading")
        items = trading.get("items") if isinstance(trading, dict) else None
        if isinstance(items, list):
            _need(trading.get("available") is True and trading.get("reference_date")==session and
                  all(isinstance(x,dict) and x.get("symbol") in symbols and x.get("business_date")==session
                      and all(_integer(x.get(k)) is not None for k in ("institution_net_buy_volume","foreigner_net_buy_volume"))
                      for x in items) and len({x["symbol"] for x in items})==len(items),"TOP2_FLOW_SCOPE_INVALID")
            for i, row in enumerate(items):
                if isinstance(row, dict) and row.get("symbol") in symbols:
                    add("candidate_flow", row["symbol"], "WEB_TOP2_NET_ONLY", "SHARES", row.get("updated_at"),
                        f"/investor_trading/items/{i}", {key: row.get(key) for key in (
                            "symbol", "business_date", "updated_at", "individual_net_buy_volume",
                            "foreigner_net_buy_volume", "institution_net_buy_volume")})
    else:
        value = doc.get("rankings")
        rows = value.get("rankings") if isinstance(value, dict) else value
        ranked_at = value.get("ranked_at") if isinstance(value, dict) else doc.get("ranked_at")
        if isinstance(rows, list):
            for i, row in enumerate(rows):
                if isinstance(row, dict) and isinstance(row.get("symbol"), str):
                    add("turnover_rank", row["symbol"], "TOP20_TOSS_REPORTED", "KRW",
                        ranked_at, f"/rankings/{i}", row)
        rows = doc.get("market_prices")
        if isinstance(rows, list):
            for i, row in enumerate(rows):
                if isinstance(row, dict) and row.get("symbol") in ("KOSPI", "KOSDAQ"):
                    add("index", row["symbol"], "INDEX_VENUE_UNPROVEN", "INDEX_POINTS",
                        row.get("timestamp"), f"/market_prices/{i}", row)
        flows = doc.get("investor_flow")
        if isinstance(flows, dict):
            for market in ("KOSPI", "KOSDAQ"):
                row = flows.get(market)
                if isinstance(row, dict):
                    _need(row.get("date",session)==session,"MARKET_FLOW_DATE_INVALID")
                    add("market_flow", market, "TOSS_REPORTED_MARKET_FLOW", "KRW",
                        row.get("updatedAt",row.get("updated_at")), f"/investor_flow/{market}", row)
    return facts


def _integer(value):
    if type(value) is int or isinstance(value,str) and re.fullmatch(r"-?\d{1,18}",value):
        return int(value)
    return None


def _valid_price(row, symbol):
    return (isinstance(row,dict) and row.get("symbol")==symbol and row.get("currency")=="KRW" and
            (_integer(row.get("lastPrice")) or 0)>0)


def _grade(facts, symbols, source_contract):
    output = []
    groups = (("candidate_price", symbols, "quotes"), ("candidate_flow", symbols, "quotes"),
              ("market_flow", ("KOSPI", "KOSDAQ"), "market"))
    for lane, subjects, origin in groups:
        for subject in subjects:
            original = [x for x in facts if x["origin"] in ("r2_packet","retained_batch") and
                        x["state"]!="ABSENT_FROM_PACKET" and x["lane"] == lane and x["subject"] == subject]
            later = [x for x in facts if x["origin"] == origin and
                     x["lane"] == lane and x["subject"] == subject]
            if not original and lane == "candidate_price":
                grade = ("D1_ORIGINAL_PRICE_MISSING_UNSUPPORTED" if source_contract=="D1" else
                         "R2_ORIGINAL_PRICE_NOT_RETAINED" if source_contract=="R2" else "ORIGINAL_PRICE_UNPROVEN")
            elif not original:
                grade = "ORIGINAL_EVIDENCE_MISSING"
            elif not later:
                grade = "FOLLOWUP_NOT_PROVIDED"
            elif not any(x["source_at"] for x in later):
                grade = "FOLLOWUP_TIME_UNPROVEN"
            elif not any(x["source_at"] for x in original):
                grade = "ORIGINAL_TIME_UNPROVEN"
            else:
                prior_time = max(x["source_at"] for x in original if x["source_at"])
                later_time = max(x["source_at"] for x in later if x["source_at"])
                if later_time <= prior_time:
                    grade = "FOLLOWUP_NOT_NEWER"
                elif lane=="candidate_flow":
                    grade="LATER_NET_ONLY_OBSERVATION"
                elif lane=="candidate_price":
                    grade="LATER_PRICE_OBSERVATION"
                elif {(x["unit"],x["scope"]) for x in original} != {(x["unit"],x["scope"]) for x in later}:
                    grade="INCOMPARABLE"
                else:
                    def measured(x):
                        row=json.loads(x["payload"])
                        return _compact({k:v for k,v in row.items() if k not in ("updated_at","updatedAt","date")})
                    before = sorted(measured(x) for x in original if x["source_at"] == prior_time)
                    after = sorted(measured(x) for x in later if x["source_at"] == later_time)
                    grade = "LATER_VALUE_CHANGED" if before != after else "LATER_SAME_VALUE"
            output.append({"lane": lane, "key": subject, "grade": grade, "packetFacts": len(original),
                           "followupFacts": len(later),
                           "packetSourceTimes": sorted(x["source_at"] for x in original if x["source_at"]),
                           "followupSourceTimes": sorted(x["source_at"] for x in later if x["source_at"])})
    first = {x["subject"]: x for x in facts if x["origin"] == "r2_packet" and
             x["lane"] == "turnover_rank" and x["source_at"]}
    later = {x["subject"]: x for x in facts if x["origin"] == "market" and
             x["lane"] == "turnover_rank" and x["source_at"]}
    equal = len(first) == 20 and set(first) == set(later) and all(
        first[key]["source_at"] == later[key]["source_at"] and first[key]["payload"] == later[key]["payload"]
        for key in first)
    output.append({"lane": "top20", "key": "KR", "grade": "REPORTED_IDENTICAL" if equal else
                   "FOLLOWUP_CHANGED_OR_PARTIAL" if later else "FOLLOWUP_NOT_PROVIDED",
                   "packetFacts": len(first), "followupFacts": len(later)})
    return {"rows":output,"sameRanking":equal}


def _scope_name(lane: str) -> str:
    return {"calendar": "INTEGRATED_SESSION_BOUNDARIES", "turnover_rank": "TOSS_REPORTED_TOP20",
            "metadata": "TOSS_RETURNED_INSTRUMENTS", "index": "INDEX_VENUE_UNPROVEN",
            "index_day": "INDEX_DAILY_PERIOD_ONLY", "market_flow": "TOSS_REPORTED_MARKET_FLOW",
            "universe": "TOSS_SECURITIES_NOT_OFFICIAL_ROSTER",
            "candidate_price": "TOSS_LAST_PRICE_VENUE_UNPROVEN",
            "candidate_price_batch": "TOSS_LAST_PRICE_VENUE_UNPROVEN",
            "candidate_flow": "TOSS_CANDIDATE_FLOW"}.get(lane, "AS_REPORTED")


def _unit(lane: str) -> str:
    if lane == "candidate_flow":
        return "SHARES"
    if lane in ("turnover_rank", "market_flow", "candidate_price", "candidate_price_batch"):
        return "KRW"
    if lane in ("index", "index_day"):
        return "INDEX_POINTS"
    if lane in ("metadata", "universe"):
        return "INSTRUMENTS"
    return "AS_REPORTED"


SCHEMA = """
CREATE TABLE archives(origin TEXT PRIMARY KEY, sha256 TEXT NOT NULL, raw BLOB NOT NULL);
CREATE TABLE facts(id TEXT PRIMARY KEY, origin TEXT NOT NULL, lane TEXT NOT NULL, subject TEXT NOT NULL,
 scope TEXT NOT NULL, unit TEXT NOT NULL, state TEXT NOT NULL, source_at TEXT, received_at TEXT,
 clock_kind TEXT NOT NULL, pointer TEXT NOT NULL, payload TEXT NOT NULL,
 canonical INTEGER NOT NULL DEFAULT 0 CHECK(canonical=0), fill_eligible INTEGER NOT NULL DEFAULT 0 CHECK(fill_eligible=0));
CREATE INDEX facts_by_key ON facts(lane,subject,origin,source_at);
CREATE TABLE summary(id INTEGER PRIMARY KEY CHECK(id=1), json TEXT NOT NULL);
"""


def _verify_database(path: Path, raw: dict[str, bytes], facts: list[dict], summary: dict) -> None:
    with closing(sqlite3.connect(":memory:")) as db:
        db.deserialize(_read(path,32*1024*1024))
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA trusted_schema=OFF")
        _need(db.execute("PRAGMA integrity_check").fetchall() == [("ok",)], "SQLITE_INTEGRITY")
        archive = {name: (digest, data) for name, digest, data in db.execute("SELECT origin,sha256,raw FROM archives")}
        _need(set(archive) == set(raw) and all(archive[name] == (_sha(data), data) for name, data in raw.items()),
              "ARCHIVE_READBACK")
        cols = "id,origin,lane,subject,scope,unit,state,source_at,received_at,clock_kind,pointer,payload,canonical,fill_eligible"
        got = db.execute("SELECT " + cols + " FROM facts ORDER BY id").fetchall()
        want = sorted((_sha(_compact(x)), x["origin"], x["lane"], x["subject"], x["scope"], x["unit"], x["state"],
                       x["source_at"], x["received_at"], x["clock_kind"], x["pointer"], x["payload"], 0, 0) for x in facts)
        _need(got == want, "FACT_READBACK")
        _need(db.execute("SELECT json FROM summary").fetchall() == [(_compact(summary).decode("utf-8"),)],
              "SUMMARY_READBACK")


def read_late_close_observation(*, bundle_path: Path, expected_summary_sha256: str | None = None) -> dict[str, object]:
    _need(bundle_path.is_absolute() and bundle_path.resolve() == bundle_path and bundle_path.is_dir(),
          "BUNDLE_UNAVAILABLE")
    summary = _read(bundle_path / "summary.json", 2 * 1024 * 1024)
    database = _read(bundle_path / "observations.sqlite3", 32 * 1024 * 1024)
    pin = _read(bundle_path / "summary.sha256", 256).decode("ascii").strip()
    _need(_sha(summary) == pin and
          (expected_summary_sha256 is None or pin.lower() == expected_summary_sha256.lower()), "SUMMARY_PIN")
    value = _parse(summary)
    _need(isinstance(value, dict) and value.get("kind") == "TOSS_FINAL_LATE_OBSERVATION" and
          value.get("canonicalStored") is False and value.get("formalABEligible") is False and
          value.get("fillEligible") is False and value.get("realOrders") is False and
          value.get("providerCalls") == 0 and value.get("databaseSha256") == _sha(database), "BUNDLE_SCOPE_INVALID")
    _need(value["edition"]==bundle_path.name and value["session"]==bundle_path.parent.name
          and value["edition"]==_sha(_compact({"contract":value["sourceContract"],"inputs":value["inputs"]})).lower(),
          "BUNDLE_EDITION_MISMATCH")
    with closing(sqlite3.connect(":memory:")) as db:
        db.deserialize(database)
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA trusted_schema=OFF")
        _need(db.execute("PRAGMA integrity_check").fetchall()==[("ok",)],"BUNDLE_INTEGRITY")
        archived={key:_sha(b) for key,b in db.execute("SELECT origin,raw FROM archives")}
        _need(archived==value["inputs"] and db.execute("SELECT count(*) FROM facts WHERE canonical OR fill_eligible").fetchone()==(0,)
              and db.execute("SELECT count(*) FROM facts").fetchone()==(value["factCount"],)
              and db.execute("SELECT json FROM summary").fetchall()==[(_compact({k:v for k,v in value.items() if k!="databaseSha256"}).decode(),)],
              "BUNDLE_READBACK_MISMATCH")
    return value


def _store(root: Path, day: str, edition: str, sources: dict[str, bytes], facts: list[dict],
           summary: dict) -> dict[str, object]:
    _need(root.is_absolute() and root.name == OUTPUT_NAME and root.resolve() == root,
          "DEDICATED_OUTPUT_ROOT_REQUIRED")
    bucket = root / day
    if bucket.exists():
        _need(bucket.resolve() == bucket and bucket.is_dir(), "OUTPUT_SESSION_REDIRECTED")
    bucket.mkdir(parents=True, exist_ok=True, mode=0o700)
    target = bucket / edition
    if target.exists():
        prior = read_late_close_observation(bundle_path=target)
        _need(prior.get("inputs") == summary["inputs"], "EXISTING_EDITION_CHANGED")
        _verify_database(target/"observations.sqlite3",sources,facts,summary)
        return prior
    with tempfile.TemporaryDirectory(prefix=".late-pending-", dir=bucket) as temporary:
        stage = Path(temporary) / "bundle"
        stage.mkdir(mode=0o700)
        database = stage / "observations.sqlite3"
        with closing(sqlite3.connect(":memory:")) as db:
            db.execute("PRAGMA synchronous=FULL")
            db.executescript(SCHEMA)
            for name, raw in sorted(sources.items()):
                db.execute("INSERT INTO archives VALUES(?,?,?)", (name, _sha(raw), raw))
            for fact in facts:
                row_id = _sha(_compact(fact))
                db.execute("INSERT INTO facts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,0)",
                           (row_id, fact["origin"], fact["lane"], fact["subject"], fact["scope"], fact["unit"],
                            fact["state"], fact["source_at"], fact["received_at"], fact["clock_kind"],
                            fact["pointer"], fact["payload"]))
            db.execute("INSERT INTO summary VALUES(1,?)", (_compact(summary).decode("utf-8"),))
            db.commit()
            with database.open("xb") as stream:
                stream.write(db.serialize())
                stream.flush()
                os.fsync(stream.fileno())
        os.chmod(database, 0o600)
        _verify_database(database, sources, facts, summary)
        bundle = {**summary, "databaseSha256": _sha(database.read_bytes())}
        outputs = {"summary.json": _compact(bundle),
                   "summary.sha256": (_sha(_compact(bundle)) + "\n").encode("ascii")}
        for name, body in outputs.items():
            with (stage / name).open("xb") as stream:
                stream.write(body)
                stream.flush()
                os.fsync(stream.fileno())
            os.chmod(stage / name, 0o600)
        try:
            stage.rename(target)
        except OSError:
            if not target.is_dir():
                raise
    return read_late_close_observation(bundle_path=target)


def import_late_close_observation(*, session_date: str, packet_path: Path, status_path: Path,
                                  receipt_paths: Sequence[Path] = (),
                                  followup_paths: Mapping[str, Path] | None = None,
                                  source_contract: str = "UNKNOWN",
                                  output_root: Path) -> dict[str, object]:
    """Read retained receipts/DTOs only and append an immutable observation edition."""
    try:
        parsed = date.fromisoformat(session_date)
    except (TypeError, ValueError) as exc:
        raise LateObservationError("SESSION_DATE_INVALID") from exc
    _need(parsed.isoformat() == session_date, "SESSION_DATE_NONCANONICAL")
    _need(source_contract in ("D1","R2","UNKNOWN") and not (source_contract=="D1" and receipt_paths),"INVALID_SOURCE_CONTRACT")
    if receipt_paths:
        source_contract="R2"
    followups = dict(followup_paths or {})
    _need(set(followups).issubset({"quotes", "market"}), "FOLLOWUP_KIND_INVALID")
    paths = {"packet": packet_path, "status": status_path}
    paths.update({f"receipt:{i:04d}": p for i, p in enumerate(receipt_paths, 1)})
    paths.update({f"followup:{kind}": p for kind, p in followups.items()})
    _need(all(p.is_absolute() and p.resolve(strict=True)==p for p in paths.values()),"SOURCE_PATH_REDIRECTED")
    resolved = paths.copy()
    _need(len(set(resolved.values())) == len(resolved), "DUPLICATE_INPUT_PATH")
    _need(output_root.is_absolute() and output_root.name == OUTPUT_NAME and output_root.resolve() == output_root and
          all(p not in output_root.parents and output_root not in p.parents for p in resolved.values()),
          "DEDICATED_OUTPUT_ROOT_REQUIRED")
    archived = {name: _read(path) for name, path in resolved.items()}
    packet, status = _parse(archived["packet"]), _parse(archived["status"])
    _need(isinstance(packet, dict) and isinstance(status, dict) and
          packet.get("date") == session_date and status.get("date") == session_date and
          packet.get("state") in ("PARTIAL", "COLLECTED") and status.get("state") == "HOLD" and
          status.get("terminal") is True and status.get("formalProof") is False and
          status.get("canonicalStored") is False, "ORIGINAL_TERMINAL_PRIVATE_HOLD_REQUIRED")
    attempt = status.get("attempts")
    _need(type(attempt) is int and 1<=attempt<=3 and status.get("packet") == packet_path.name == f"attempt-{attempt:02d}.json" and
          status.get("packetSha256") == _sha(archived["packet"]) and
          status.get("collectionState") == packet["state"], "STATUS_PACKET_BINDING")
    _need(_safe(packet) and _safe(status), "SOURCE_PRIVATE_FIELD_OR_INVALID")
    responses, errors, symbols = packet.get("responses"), packet.get("errors"), packet.get("symbols")
    _need(isinstance(responses, dict) and isinstance(errors, dict) and isinstance(symbols, list) and
          len(symbols) <= 200 and len(set(symbols)) == len(symbols) and
          all(isinstance(s, str) and re.fullmatch(r"[0-9A-Z]{6}", s) for s in symbols), "PACKET_FIELDS_INVALID")
    receipt_inputs = [(name, archived[name]) for name in archived if name.startswith("receipt:")]
    receipts = _receipt_rows(receipt_inputs, session_date, packet, status) if receipt_inputs else []
    cutoff = datetime.fromisoformat(session_date + "T20:00:00+09:00")
    checked = _time(status.get("checkedAt"), session_date)
    _need(cutoff + timedelta(minutes=5) <= checked, "STATUS_BEFORE_WINDOW")
    facts, history = [], {}
    price_keys, post, early, rankings = set(), set(), set(), set()
    def original(key, subject, stamp, received, item, pointer, origin="r2_packet"):
        category, _ = _scope(key)
        source = None
        when = _time(received, session_date)
        if stamp:
            try:
                at = _time(stamp, session_date)
                if at <= when:
                    source = at.isoformat(timespec="milliseconds")
            except LateObservationError:
                pass
        state = "TIME_UNPROVEN" if source is None else ("POST_CUTOFF" if at >= cutoff else "PRE_CUTOFF")
        facts.append(_fact(origin, category, subject, state, source, received, pointer, item,
                           _scope_name(category), _unit(category)))
        return state
    for key, entry in responses.items():
        _need(isinstance(key, str) and PACKET_KEYS.fullmatch(key) is not None and isinstance(entry, dict),
              "PACKET_RESPONSE_INVALID")
        received = _time(entry.get("receivedAt"), session_date)
        _need(cutoff + timedelta(minutes=5) <= received <= min(cutoff + timedelta(minutes=20), checked), "PACKET_CLOCK_INVALID")
        result = entry.get("result")
        _need(_safe(result), "PACKET_RESPONSE_PRIVATE_FIELD")
        pointer = "/responses/"+key+"/result"
        kind, subject = _scope(key)
        if key == "ranking" and isinstance(result, dict) and isinstance(result.get("rankings"), list):
            rankset = set()
            for i, row in enumerate(result["rankings"]):
                symbol = row.get("symbol") if isinstance(row, dict) else None
                if (not isinstance(symbol,str) or not re.fullmatch("[0-9A-Z]{6}", symbol) or symbol in rankings
                        or type(row.get("rank")) is not int or row["rank"] in rankset or not 1 <= row["rank"] <= 20):
                    continue
                rankset.add(row["rank"])
                rankings.add(symbol)
                original(key, symbol, result.get("rankedAt"), entry["receivedAt"], row, pointer+f"/rankings/{i}")
            continue
        if key.startswith(("investor:", "flow:")):
            records = result.get("records") if isinstance(result, dict) else None
            if (isinstance(records,list) and len(records)==1 and isinstance(records[0],dict)
                    and records[0].get("date")==session_date and records[0].get("symbol",subject)==subject):
                record = records[0]
                state = original(key, subject, record.get("updatedAt"), entry["receivedAt"], record, pointer+"/records/0")
                if key.startswith("investor:") and subject in symbols:
                    if state == "POST_CUTOFF" and key not in errors and all(
                        isinstance(record.get(k),dict) and _integer(record[k].get("netBuyVolume")) is not None
                        for k in ("foreigner","institution")):
                        post.add(subject)
                    elif state == "PRE_CUTOFF":
                        early.add(subject)
                continue
        if key.startswith("price:"):
            if subject in symbols and _valid_price(result,subject):
                original(key,subject,result.get("timestamp"),entry["receivedAt"],result,pointer)
                price_keys.add(subject)
            continue
        if key == "indices" and isinstance(result,list):
            for i,item in enumerate(result):
                if isinstance(item,dict) and item.get("symbol") in ("KOSPI","KOSDAQ"):
                    original(key,item["symbol"],item.get("timestamp"),entry["receivedAt"],item,pointer+f"/{i}")
            continue
        state = "PERIOD_ONLY" if key.startswith("candles:") else "INVALID_OR_PARTIAL" if key in errors else "AS_REPORTED"
        facts.append(_fact("r2_packet",kind,subject,state,None,entry["receivedAt"],pointer,result,_scope_name(kind),_unit(kind)))
    for receipt in receipts:
        event = receipt["event"]
        key = event["key"]
        history.setdefault(key,[]).append({k:receipt[k] for k in ("name","sha256","attempt","sequence")} |
                         {"at":event["at"],"outcome":event["event"]})
        if key.startswith("price-batch:") and isinstance(event.get("result"),list):
            for symbol in key.split(":")[1].split(","):
                matches=[q for q in event["result"] if isinstance(q,dict) and q.get("symbol")==symbol]
                if symbol in symbols and len(matches)==1 and _valid_price(matches[0],symbol):
                    original("price:"+symbol,symbol,matches[0].get("timestamp"),event["at"],matches[0],receipt["name"],"retained_batch")
                    price_keys.add(symbol)
        category, subject = _scope(key)
        event_state = "REQUEST_ERROR" if event["event"]=="error" else "ORIGINAL_RESPONSE"
        facts.append(_fact("r2_receipt",category,subject,event_state,None,event["at"],receipt["name"],
            {"key":key,"attempt":receipt["attempt"],"sequence":receipt["sequence"],
             "event":event["event"],"providerTimes":event["providerTime"],"requestAttempt":event["requestAttempt"],
             "errorCode":event.get("errorCode"),"httpStatus":event.get("httpStatus"),"retryAfterSeconds":event.get("retryAfterSeconds")},
             _scope_name(category),_unit(category)))
    for symbol in symbols:
        if symbol not in price_keys:
            facts.append(_fact("r2_packet","candidate_price",symbol,"ABSENT_FROM_PACKET",None,None,
                               "/responses/price:"+symbol,{"originalPriceResponseRetained":False},
                               "TOSS_PRICE_NOT_RETAINED","KRW"))
    dto_hashes = {}
    for kind, path in followups.items():
        data, dto = _followup(path, kind, session_date, cutoff)
        _need(data==archived["followup:"+kind],"FOLLOWUP_CHANGED_DURING_READ")
        if kind=="quotes":
            _need(isinstance(dto.get("symbols"),list) and all(x in symbols for x in dto["symbols"]),"TOP2_OUTSIDE_COHORT")
        archived["followup:" + kind] = data
        dto_hashes[kind] = _sha(data)
        facts.extend(_dto_facts(kind, dto, session_date))
    facts.sort(key=lambda row: (row["origin"], row["lane"], row["subject"], row["pointer"]))
    input_hashes = {key: _sha(value) for key, value in sorted(archived.items())}
    edition = _sha(_compact({"contract":source_contract,"inputs":input_hashes})).lower()
    grades=_grade(facts,symbols,source_contract)
    later={x["subject"] for x in facts if x["origin"]=="quotes" and x["lane"]=="candidate_flow"
           and x["subject"] in early and x["source_at"] and _time(x["source_at"],session_date)>=cutoff}
    latest_prices={x["subject"] for x in facts if x["origin"]=="quotes" and x["lane"]=="candidate_price" and x["source_at"]}
    gaps=[]
    if source_contract=="R2":
        for attempt_id in range(1,attempt+1):
            seq={x["sequence"] for x in receipts if x["attempt"]==attempt_id}
            if not seq:gaps.append([attempt_id,None])
            else:gaps.extend([attempt_id,i] for i in range(1,max(seq)) if i not in seq)
    summary = {"schema": 1, "kind": "TOSS_FINAL_LATE_OBSERVATION", "session": session_date,
               "edition": edition, "inputs": input_hashes, "r2ReceiptCount": len(receipts),
               "receiptHistory": "R2_EVENT_RECEIPTS_PRESENT" if receipts else "R2_EVENT_RECEIPTS_UNAVAILABLE",
               "missingOriginalPriceSymbols": sorted(set(symbols) - price_keys),
               "followupDtos": dto_hashes, "factCount": len(facts), "perKey": grades,
               "sourceContract":source_contract,"originalCandidateCount":len(symbols),
               "laterPriceObservations":len(latest_prices),"candidateFlowPostCutoffOriginal":len(post),
               "candidateFlowUpdatedLater":len(later),"postCutoffFlowUnresolved":len(set(symbols)-post-later),
               "rankingRowsOriginal":len(rankings),"rankingRepeatedIdentical":grades["sameRanking"],
               "missingReceiptSequences":gaps,"receiptVersions":history,
               "canonicalStored": False, "formalProof": False, "formalABEligible": False,
               "fillEligible": False, "realOrders": False, "providerCalls": 0, "timeInferred": False}
    return _store(output_root, session_date, edition, archived, facts, summary)


def main(argv: Sequence[str] | None = None) -> int:
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--session-date", required=True)
    parser.add_argument("--packet", type=Path, required=True)
    parser.add_argument("--status", type=Path, required=True)
    parser.add_argument("--receipt", type=Path, action="append", default=[])
    parser.add_argument("--quotes", type=Path)
    parser.add_argument("--market", type=Path)
    parser.add_argument("--output-root", type=Path, required=True)
    parser.add_argument("--source-contract", choices=("D1","R2","UNKNOWN"), default="UNKNOWN")
    args = parser.parse_args(argv)
    try:
        value = import_late_close_observation(session_date=args.session_date, packet_path=args.packet,
            status_path=args.status, receipt_paths=args.receipt,
            followup_paths={k: v for k, v in (("quotes", args.quotes), ("market", args.market)) if v},
            output_root=args.output_root,source_contract=args.source_contract)
    except (LateObservationError, OSError, sqlite3.Error, KeyError, TypeError, ValueError) as exc:
        reason = str(exc) if isinstance(exc, LateObservationError) else type(exc).__name__
        print(json.dumps({"state": "BLOCKED", "reason": reason}))
        return 2
    print(json.dumps(value, ensure_ascii=True, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

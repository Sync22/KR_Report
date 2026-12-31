"""Read-only capture of the KRX series displayed by Naver Pay Securities."""
import argparse
import json
import os
import re
import socket
import sqlite3
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

from ming_admission import worker_allowed

KST = timezone(timedelta(hours=9))
BASE = "https://stock.naver.com"
SOURCE = "NAVER_PAY_SECURITIES/KRX/regular"
MING_SYMBOLS = ()  # Public release has no approved watchlist.
RANK = "/api/stockSecurity/individual-stocks/v3/domestic?listingType=tradingValueDesc&exchangeType=krx&index=0&size=10"
from session_clocks import MARKET_START, MARKET_END
FRESH_SECONDS = 155
SYMBOL = re.compile(r"[A-Z0-9]{6}")
INITIAL = [("005930", "삼성전자", "KOSPI"), ("000660", "SK하이닉스", "KOSPI"), ("035420", "NAVER", "KOSPI")]
DEFAULT_DB = Path(r"__UNCONFIGURED_CAPTURE_DB__")

SCHEMA = """
CREATE TABLE IF NOT EXISTS requests (
 id INTEGER PRIMARY KEY, session TEXT, kind TEXT, symbol TEXT,
 requested TEXT, received TEXT, status TEXT, bytes INTEGER, detail TEXT
);
CREATE TABLE IF NOT EXISTS bars (
 id INTEGER PRIMARY KEY, session TEXT, symbol TEXT, start TEXT, end TEXT,
 received TEXT, published_clock TEXT, lag REAL, open INTEGER, high INTEGER, low INTEGER,
 close INTEGER, volume INTEGER, cumulative_volume INTEGER, source TEXT, request_id INTEGER,
 UNIQUE(session,symbol,start)
);
CREATE TABLE IF NOT EXISTS confirmed_bars AS SELECT * FROM bars WHERE 0;
CREATE TABLE IF NOT EXISTS minute_poll_observations (
 request_id INTEGER PRIMARY KEY, session TEXT NOT NULL, symbol TEXT NOT NULL, expected_end TEXT NOT NULL,
 requested_at TEXT NOT NULL, received_at TEXT NOT NULL, http_status TEXT NOT NULL, provider_clock TEXT,
 exact_key_count INTEGER NOT NULL, raw_exact TEXT, raw_previous TEXT, parse_state TEXT NOT NULL,
 provisional_valid INTEGER NOT NULL, fill_eligible INTEGER NOT NULL DEFAULT 0,
 formal_confirmed_at TEXT, commit_completed_at TEXT
);
CREATE INDEX IF NOT EXISTS minute_poll_by_key ON minute_poll_observations(session,symbol,expected_end,received_at);
CREATE UNIQUE INDEX IF NOT EXISTS confirmed_bar_key ON confirmed_bars(session,symbol,start);
CREATE TABLE IF NOT EXISTS settling (
 session TEXT, symbol TEXT, start TEXT, received TEXT, vector TEXT,
 PRIMARY KEY(session,symbol,start)
);
CREATE TABLE IF NOT EXISTS settling_evidence (
 session TEXT, symbol TEXT, start TEXT, first_received TEXT NOT NULL, last_received TEXT NOT NULL,
 samples INTEGER NOT NULL, revisions INTEGER NOT NULL, reason TEXT NOT NULL, last_lag REAL NOT NULL,
 last_interval REAL, last_request_id INTEGER,
 PRIMARY KEY(session,symbol,start)
);
CREATE TABLE IF NOT EXISTS universe (
 session TEXT, observed TEXT, rank INTEGER, symbol TEXT, name TEXT, board TEXT,
 cumulative_value INTEGER, request_id INTEGER, source_at TEXT, PRIMARY KEY(session,observed,symbol)
);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, session TEXT, at TEXT, kind TEXT, detail TEXT);
CREATE TABLE IF NOT EXISTS monitoring (session TEXT PRIMARY KEY, pid INTEGER, status TEXT, heartbeat TEXT, detail TEXT);
"""

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

class SourceStopped(Exception):
    pass

def now():
    return datetime.now(KST)

def iso(value):
    return value.isoformat(timespec="milliseconds")

def connect(path):
    db = sqlite3.connect(path, timeout=8)
    db.row_factory = sqlite3.Row
    return db

def event(db, day, kind, detail, at=None):
    db.execute("INSERT INTO events(session,at,kind,detail) VALUES (?,?,?,?)",
               (day, iso(at or now()), kind, detail))

def heartbeat(db, day, status, detail=""):
    with db:
        db.execute("INSERT OR REPLACE INTO monitoring VALUES (?,?,?,?,?)",
                   (day, os.getpid(), status, iso(now()), detail))

class Feed:
    def __init__(self, db, day):
        self.db, self.day = db, day
        self.opener = build_opener(NoRedirect())

    def get(self, kind, path, symbol=""):
        started = now()
        result, size, status = None, 0, "transport_error"
        try:
            with self.opener.open(Request(BASE + path, headers={"Accept": "application/json",
                                  "User-Agent": "KRReport-Intraday-Forward/0.1"}), timeout=6) as response:
                raw = response.read(256_001)
                size = len(raw)
                status = str(response.status)
                if size <= 256_000:
                    result = json.loads(raw)
                else:
                    status = "response_too_large"
        except HTTPError as error:
            status = str(error.code)
            error.close()
        except (URLError, TimeoutError, OSError, ValueError) as error:
            if isinstance(error, ValueError):
                status = "invalid_json"
        received = now()
        with self.db:
            request_id = self.db.execute("""INSERT INTO requests
                (session,kind,symbol,requested,received,status,bytes) VALUES (?,?,?,?,?,?,?)""",
                (self.day,kind,symbol,iso(started),iso(received),status,size)).lastrowid
        if status in {"401", "429", "403"}:
            raise SourceStopped(status)
        return result, received, request_id

def parse_clock(value):
    if not isinstance(value, str) or len(value) != 14 or not value.isascii() or not value.isdecimal():
        raise ValueError("bad clock")
    return datetime.strptime(value,"%Y%m%d%H%M%S").replace(tzinfo=KST)

def parse_minute(payload, symbol, received):
    if received.astimezone(KST).date().isoformat() in {"2026-12-31","2027-01-01"}:
        return []
    if not isinstance(payload, dict) or payload.get("code") != symbol:
        return []
    day = received.strftime("%Y%m%d")
    if (payload.get("stockExchangeType") != "KRX" or payload.get("tradeBaseAt") != day
            or payload.get("hasVolume") is not True or payload.get("marketStatus") != "OPEN"
            or payload.get("tradeStop") is not False):
        return []
    try:
        clock = parse_clock(payload.get("localDateTimeNow"))
    except ValueError:
        return []
    if clock.date() != received.date() or clock > received + timedelta(seconds=2):
        return []
    rows = payload.get("priceInfos")
    if not isinstance(rows, list) or len(rows) > 750:
        return []
    decoded = {}
    duplicates = set()
    for row in rows:
        if not isinstance(row, dict):
            continue
        try:
            stamp = parse_clock(row.get("localDateTime"))
        except ValueError:
            continue
        if stamp.date() != received.date() or stamp.second:
            continue
        if stamp in decoded:
            duplicates.add(stamp)
        decoded[stamp] = row
    records = []
    for stamp in sorted(decoded):
        wall = stamp.strftime("%H%M%S")
        end = stamp + timedelta(minutes=1)
        prev = stamp - timedelta(minutes=1)
        if not (MARKET_START <= wall < MARKET_END) or end > min(received, clock):
            continue
        if stamp in duplicates or prev in duplicates or prev not in decoded:
            continue
        row = decoded[stamp]
        op, hi, lo, close, total = (row.get(k) for k in (
            "openPrice","highPrice","lowPrice","currentPrice","accumulatedTradingVolume"))
        previous = decoded[prev].get("accumulatedTradingVolume")
        if not all(type(v) is int and 0 < v <= 10**12 for v in (op,hi,lo,close,total,previous)):
            continue
        if lo <= min(op, close) <= max(op,close) <= hi and total >= previous:
            records.append((stamp, end, clock, op,hi,lo,close,total-previous,total))
    return records

def raw_key_row(payload, symbol, expected_end, received, parsed):
    """Keep only the exact requested bar and its adjacent volume baseline."""
    fields = ("localDateTime", "openPrice", "highPrice", "lowPrice", "currentPrice", "accumulatedTradingVolume")
    def bounded(row):
        result = {}
        for key in fields:
            value = row.get(key)
            result[key] = value if value is None or type(value) in (str, int, float, bool) and len(str(value)) <= 64 \
                else {"type": type(value).__name__}
        return json.dumps(result, separators=(",", ":"))
    raw_exact = raw_prior = provider_clock = None
    exact = []
    try:
        if not isinstance(payload, dict) or payload.get("code") != symbol:
            return None, None, "PAYLOAD_OR_SYMBOL_REJECTED", None, 0
        provider_clock = payload.get("localDateTimeNow")
        provider_clock = provider_clock if isinstance(provider_clock, str) and len(provider_clock) <= 32 else None
        rows = payload.get("priceInfos")
        if not isinstance(rows, list) or len(rows) > 750:
            return None, None, "PRICE_INFOS_REJECTED", None, 0
        target = (expected_end - timedelta(minutes=1)).strftime("%Y%m%d%H%M%S")
        prior_at = (expected_end - timedelta(minutes=2)).strftime("%Y%m%d%H%M%S")
        exact = [r for r in rows if isinstance(r,dict) and r.get("localDateTime")==target]
        prior = [r for r in rows if isinstance(r,dict) and r.get("localDateTime")==prior_at]
        raw_exact = bounded(exact[0]) if exact else None
        raw_prior = bounded(prior[0]) if len(prior) == 1 else None
        if (payload.get("stockExchangeType") != "KRX" or payload.get("tradeBaseAt") != received.strftime("%Y%m%d")
                or payload.get("hasVolume") is not True or payload.get("marketStatus") != "OPEN"
                or payload.get("tradeStop") is not False):
            return raw_exact, raw_prior, "SOURCE_METADATA_REJECTED", provider_clock, len(exact)
        clock = parse_clock(payload.get("localDateTimeNow"))
        if not exact:
            return None, None, "EXPECTED_KEY_MISSING", provider_clock, 0
        if len(exact) != 1 or len(prior) != 1:
            return raw_exact, None, "DUPLICATE_OR_PREVIOUS_KEY_MISSING", provider_clock, len(exact)
        if clock.date() != received.date() or clock > received + timedelta(seconds=2) or expected_end > min(received, clock):
            return raw_exact, raw_prior, "SOURCE_CLOCK_NOT_READY", provider_clock, 1
        valid = any(end == expected_end for _, end, *_ in parsed)
        return (raw_exact, raw_prior,
                "PROVISIONAL_VALID" if valid else "PARSER_REJECTED", provider_clock, 1)
    except (TypeError, ValueError, OverflowError):
        return raw_exact, raw_prior, "SOURCE_CLOCK_REJECTED", provider_clock, len(exact)


def capture_bars(feed, symbol):
    payload, received, request_id = feed.get("minute", f"/api/securityService/chart/domestic/item/{symbol}?periodType=day", symbol)
    bars = parse_minute(payload,symbol,received)
    inserted = 0
    with feed.db:
        for stamp,end,clock,op,hi,lo,close,volume,total in bars:
            # Capture only minutes received near publication. Never import today's earlier history.
            lag = (received - end).total_seconds()
            if lag > 215:
                continue
            cursor = feed.db.execute("""INSERT OR IGNORE INTO bars
              (session,symbol,start,end,received,published_clock,lag,open,high,low,close,volume,cumulative_volume,source,request_id)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
              (feed.day,symbol,iso(stamp),iso(end),iso(received),iso(clock),lag,op,hi,lo,close,volume,total,SOURCE,request_id))
            if cursor.rowcount:
                inserted += 1
            else:
                prior = feed.db.execute("""SELECT open,high,low,close,volume FROM bars
                  WHERE session=? AND symbol=? AND start=?""",(feed.day,symbol,iso(stamp))).fetchone()
                if tuple(prior) != (op,hi,lo,close,volume):
                    exists = feed.db.execute("""SELECT 1 FROM events WHERE session=? AND kind='bar_revision'
                        AND detail=? LIMIT 1""",(feed.day,f"{symbol} {iso(stamp)}")).fetchone()
                    if not exists:
                        event(feed.db,feed.day,"bar_revision",f"{symbol} {iso(stamp)}",received)
            if clock >= end + timedelta(minutes=1):
                settle(feed, symbol, stamp, end, clock, received, lag, (op,hi,lo,close,volume,total), request_id)
        feed.db.execute("UPDATE requests SET detail=? WHERE id=?",(f"validated_rows={len(bars)};inserted={inserted}",request_id))
    # Optional evidence is written after canonical bars commit and cannot roll them back.
    try:
        committed_at = iso(now())
        request = feed.db.execute("""SELECT requested,status FROM requests WHERE id=? AND session=?
                 AND kind='minute' AND symbol=? AND received=?""",(request_id,feed.day,symbol,iso(received))).fetchone()
        if not request:
            return inserted
        expected_end = datetime.fromisoformat(request["requested"]).replace(second=0,microsecond=0)
        if request["status"] == "200":
            exact,raw_previous,parse_state,provider_clock,exact_count = raw_key_row(payload,symbol,expected_end,received,bars)
        else:
            exact,raw_previous,parse_state,provider_clock,exact_count = None,None,"HTTP_"+str(request["status"]),None,0
        with feed.db:
            feed.db.execute("""INSERT OR IGNORE INTO minute_poll_observations
                (request_id,session,symbol,expected_end,requested_at,received_at,http_status,provider_clock,exact_key_count,
                 raw_exact,raw_previous,parse_state,provisional_valid,fill_eligible,commit_completed_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)""",
                (request_id,feed.day,symbol,iso(expected_end),request["requested"],
                 iso(received),request["status"],provider_clock,exact_count,exact,raw_previous,
                 parse_state,int(parse_state == "PROVISIONAL_VALID"),committed_at))
            confirmed = feed.db.execute("SELECT end FROM confirmed_bars WHERE session=? AND symbol=? AND request_id=?",
                                        (feed.day,symbol,request_id)).fetchall()
            feed.db.executemany("""UPDATE minute_poll_observations SET formal_confirmed_at=COALESCE(formal_confirmed_at,?)
                WHERE session=? AND symbol=? AND expected_end=?""",
                ((committed_at,feed.day,symbol,row["end"]) for row in confirmed))
    except (sqlite3.Error, ValueError, OverflowError, TypeError) as error:
        try:
            with feed.db:
                event(feed.db,feed.day,"minute_poll_probe_write_failed",type(error).__name__,received)
        except sqlite3.Error:
            pass
    return inserted

def capture_symbols(watch, *, ming=False):
    """Use only the approved observation set on MING and dynamic candidates elsewhere."""
    if ming:
        return [(code, "", "") for code in MING_SYMBOLS]
    seen, output = set(), []
    for row in watch:
        if not isinstance(row, tuple) or len(row) != 3 or not isinstance(row[0], str):
            continue
        if not SYMBOL.fullmatch(row[0]) or row[0] in seen:
            continue
        seen.add(row[0])
        output.append(row)
    return output

def minute_coverage(db, session, symbols, *, opened, closed, checked_at):
    """Measure confirmed KRX minute bars per symbol through the settled-data cutoff."""
    consumer_read_started = now()
    if any(not isinstance(value, datetime) or value.utcoffset() is None for value in (opened, closed, checked_at)):
        raise ValueError("coverage times must have a UTC offset")
    opened, closed, checked_at = (value.astimezone(KST) for value in (opened, closed, checked_at))
    if (opened.date().isoformat() != session or closed.date().isoformat() != session
            or opened.strftime("%H%M%S") != MARKET_START or closed.strftime("%H%M%S") != MARKET_END
            or opened >= closed):
        raise ValueError("coverage interval does not match the session")
    start = opened.replace(second=0, microsecond=0)
    cutoff = min(closed, checked_at)
    expected, cursor = [], start
    while cursor + timedelta(minutes=1, seconds=FRESH_SECONDS) <= cutoff:
        expected.append(cursor)
        cursor += timedelta(minutes=1)

    requested = tuple(symbols)
    if not requested or len(set(requested)) != len(requested) or any(
        not isinstance(code, str) or not SYMBOL.fullmatch(code) for code in requested
    ):
        raise ValueError("coverage symbols must be unique valid KRX symbols")
    if set(requested) != set(MING_SYMBOLS):
        raise ValueError("coverage must include exactly the approved MING symbols")

    result = {"session": session, "openedAt": iso(opened), "closedAt": iso(closed),
              "checkedAt": iso(checked_at), "confirmationLagSeconds": FRESH_SECONDS,
              "expectedBarsPerSymbol": len(expected), "observedSymbols": 0, "bySymbol": {}, "state": "unverified"}
    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if not {"confirmed_bars", "requests", "events"} <= tables:
        raise ValueError("confirmed-bar source, request and revision tables are required")
    request_summary = {
        row["symbol"]: (row["count"], row["failures"])
        for row in db.execute("""SELECT symbol,COUNT(*) AS count,
            SUM(CASE WHEN status='200' THEN 0 ELSE 1 END) AS failures FROM requests
            WHERE session=? AND kind='minute' AND requested>=? AND requested<=? GROUP BY symbol""",
            (session, iso(opened), iso(checked_at)))
    }
    revisions = {row["detail"] for row in db.execute(
        "SELECT detail FROM events WHERE session=? AND kind='confirmed_revision'", (session,)
    )}
    expected_set = set(expected)
    eligible_end = iso(expected[-1] + timedelta(minutes=1)) if expected else iso(start)
    for symbol in requested:
        rows = db.execute("""SELECT b.start,b.end,b.received,b.published_clock,b.lag,b.source,
            b.open,b.high,b.low,b.close,b.volume,b.cumulative_volume,b.request_id,
            r.symbol AS request_symbol,r.kind AS request_kind,r.requested AS request_requested,
            r.received AS request_received,r.status AS request_status
            FROM confirmed_bars b LEFT JOIN requests r ON r.id=b.request_id AND r.session=b.session
            WHERE b.session=? AND b.symbol=? AND b.start>=? AND b.start<?
            ORDER BY b.start,b.received""",
            (session, symbol, iso(start), eligible_end)).fetchall()
        by_start, invalid = {}, 0
        for row in rows:
            try:
                stamps = [datetime.fromisoformat(row[key]) for key in (
                    "start", "end", "received", "published_clock", "request_requested", "request_received")]
                if any(value.utcoffset() is None for value in stamps):
                    raise ValueError("unverified bar timestamp")
                bar_start, bar_end, received, provider_clock, request_at, request_received = (
                    value.astimezone(KST) for value in stamps)
                op, high, low, close, volume, cumulative = (
                    row[key] for key in ("open", "high", "low", "close", "volume", "cumulative_volume"))
                lag = row["lag"]
                request_ok = (row["request_symbol"] == symbol and row["request_kind"] == "minute"
                              and row["request_status"] == "200" and opened <= request_at <= request_received == received
                              and request_received <= checked_at)
                revised = f"{symbol} {row['start']}" in revisions
                valid = (row["source"] == SOURCE and request_ok and not revised and bar_start in expected_set
                         and bar_end == bar_start + timedelta(minutes=1)
                         and bar_end <= received <= checked_at and type(lag) in (int, float)
                         and 0 <= lag <= FRESH_SECONDS
                         and bar_end + timedelta(minutes=1) <= provider_clock <= received + timedelta(seconds=2)
                         and abs(lag - (received - bar_end).total_seconds()) < 0.001
                         and all(type(value) is int and value > 0 for value in (op, high, low, close, volume, cumulative))
                         and low <= min(op, close) <= max(op, close) <= high)
            except (TypeError, ValueError, KeyError, OverflowError):
                valid = False
                bar_start = None
            if not valid:
                invalid += 1
            elif bar_start not in by_start:
                by_start[bar_start] = received
            else:
                invalid += 1
        present = sorted(by_start)
        missing = [stamp for stamp in expected if stamp not in by_start]
        ranges = []
        for stamp in missing:
            if not ranges or stamp != ranges[-1][1]:
                ranges.append([stamp, stamp + timedelta(minutes=1)])
            else:
                ranges[-1][1] = stamp + timedelta(minutes=1)
        last_start = present[-1] if present else None
        age = max(0, (checked_at - (last_start + timedelta(minutes=1))).total_seconds()) if last_start else None
        symbol_state = ("observed" if expected and not missing and not invalid else
                        "unverified" if not expected else "incomplete")
        detail = {"state": symbol_state, "count": len(present), "missingBars": len(missing),
                  "invalidBars": invalid, "firstConfirmedAt": iso(present[0]) if present else None,
                  "lastConfirmedAt": iso(last_start + timedelta(minutes=1)) if last_start else None,
                  "latestBarAgeSeconds": age, "missingRanges": [[iso(a), iso(b)] for a, b in ranges[:12]],
                  "missingRangeCount": len(ranges)}
        requests_seen, failures = request_summary.get(symbol, (0, 0))
        detail["requestCount"] = requests_seen
        detail["failedRequests"] = failures or 0
        result["bySymbol"][symbol] = detail
        if symbol in MING_SYMBOLS and symbol_state == "observed":
            result["observedSymbols"] += 1
    # Coverage of settled prices never depends on separate observation telemetry.
    if "minute_poll_observations" in tables:
        try:
            poll_readback(db, result, start, cutoff, consumer_read_started)
        except (sqlite3.Error,TypeError,ValueError,OverflowError,KeyError,IndexError) as error:
            result["pollEvidenceState"] = "UNAVAILABLE_"+type(error).__name__
    else:
        result["pollEvidenceState"] = "UNAVAILABLE_TABLE_MISSING"
    result["fillEligible"] = False
    result["state"] = ("observed" if expected and all(item["state"] == "observed" for item in result["bySymbol"].values())
                       else "incomplete" if expected and any(item["state"] == "incomplete" for item in result["bySymbol"].values())
                       else "unverified")
    return result

def poll_readback(db, result, start, cutoff, read_started):
    """Only a committed row from this exact poll can count as an early observation."""
    lower=max(start+timedelta(minutes=1),cutoff-timedelta(seconds=215))
    rows=db.execute("""SELECT o.*, b.start AS stored_start,b.published_clock AS stored_provider_clock,b.open,b.high,b.low,b.close,b.volume,b.cumulative_volume,
        c.received AS settled_received
        FROM minute_poll_observations o
        JOIN requests r ON r.id=o.request_id AND r.session=o.session AND r.symbol=o.symbol
          AND r.kind='minute' AND r.status=o.http_status AND r.requested=o.requested_at AND r.received=o.received_at
        LEFT JOIN bars b ON b.session=o.session AND b.symbol=o.symbol AND b.request_id=o.request_id
          AND b.end=o.expected_end AND b.source=? AND b.received=o.received_at
        LEFT JOIN confirmed_bars c ON c.session=b.session AND c.symbol=b.symbol AND c.start=b.start
          AND c.end=b.end AND c.source=b.source
        WHERE o.session=? AND o.expected_end BETWEEN ? AND ? ORDER BY o.request_id""",
        (SOURCE,result["session"],iso(lower),iso(cutoff))).fetchall()
    groups={code:[] for code in result["bySymbol"]}
    for row in rows:
        if row["symbol"] in groups:
            groups[row["symbol"]].append(row)
    results={}
    for code,items in groups.items():
        valid={}; rejected=[]
        for row in items:
            if not (row["http_status"]=="200" and row["parse_state"]=="PROVISIONAL_VALID" and
                    row["provisional_valid"]==row["exact_key_count"]==1):
                continue
            try:
                end,received,commit,bar,requested=map(datetime.fromisoformat,(
                    row["expected_end"],row["received_at"],row["commit_completed_at"],row["stored_start"],row["requested_at"]))
                clock=parse_clock(row["provider_clock"])
                if not (row["fill_eligible"]==0 and
                        all(v.utcoffset() is not None for v in (end,received,commit,bar,requested)) and
                        end.date().isoformat()==result["session"] and
                        requested.replace(second=0,microsecond=0)==end==bar+timedelta(minutes=1)
                        and end<=requested<=received<=commit and commit<=read_started
                        and end<=clock<=received+timedelta(seconds=2)
                        and clock==datetime.fromisoformat(row["stored_provider_clock"])):
                    raise ValueError("unverified clock")
                raw=json.loads(row["raw_exact"]);prior=json.loads(row["raw_previous"])
                values=tuple(raw[k] for k in ("openPrice","highPrice","lowPrice","currentPrice"))
                total=raw["accumulatedTradingVolume"]
                previous_total=prior["accumulatedTradingVolume"]
                op,high,low,close=values
                if (not all(type(v) is int and 0<v<=10**12 for v in (*values,total,previous_total))
                        or not low<=min(op,close)<=max(op,close)<=high or total<previous_total
                        or parse_clock(raw["localDateTime"])!=bar or parse_clock(prior["localDateTime"])!=bar-timedelta(minutes=1)
                        or values+(total-previous_total,total)!=tuple(
                            row[k] for k in ("open","high","low","close","volume","cumulative_volume"))):
                    raise ValueError("raw value mismatch")
            except (TypeError,ValueError,KeyError,OverflowError,IndexError):
                rejected.append(row["request_id"])
                continue
            valid.setdefault(end,dict(symbol=code,barEnd=iso(end),requestId=row["request_id"],receivedAt=iso(received),
                commitCompletedAt=iso(commit),formalCommitAt=row["formal_confirmed_at"],settledReceivedAt=row["settled_received"]))
        results[code]=(items,valid,rejected)
    read_done=now()
    if read_done<read_started:
        raise ValueError("consumer clock moved backwards")
    for code,(items,valid,rejected) in results.items():
        seen=[v for v in valid.values() if datetime.fromisoformat(v["commitCompletedAt"])<=read_done]
        early=[v for v in seen if datetime.fromisoformat(v["receivedAt"])<=datetime.fromisoformat(v["barEnd"])+timedelta(seconds=45)]
        eligible=[v for v in early if read_done<=datetime.fromisoformat(v["barEnd"])+timedelta(seconds=45)]
        result["bySymbol"][code]["pollEvidence"]={
            "windowFrom":iso(lower),"rejectedReadIds":rejected,"provisionalValidKeys":len(seen),"e45ProvisionalKeys":len(early),
            "e45ConsumerEligibleKeys":len(eligible),"e45EligibleKeys":eligible,
            "e45ConfirmedKeys":sum(1 for v in eligible if v["settledReceivedAt"] and v["formalCommitAt"] and
                v["barEnd"]<=v["settledReceivedAt"]<=v["formalCommitAt"]<=iso(read_done)),
            "recentReads":seen,"pollStates":[[v["request_id"],v["parse_state"]] for v in items]}
    result.update(consumerReadStartedAt=iso(read_started),consumerReadCompletedAt=iso(read_done),
                  pollEvidenceState="AVAILABLE" if any(groups.values()) else "NO_POLL_EVIDENCE")

def settle(feed,symbol,stamp,end,clock,received,lag,values,request_id):
    key = (feed.day,symbol,iso(stamp))
    vector = json.dumps(values)
    previous = feed.db.execute("SELECT received,vector FROM settling WHERE session=? AND symbol=? AND start=?",key).fetchone()
    existing = feed.db.execute("SELECT open,high,low,close,volume,cumulative_volume FROM confirmed_bars WHERE session=? AND symbol=? AND start=?",key).fetchone()
    if existing and tuple(existing) != values:
        tag = f"{symbol} {iso(stamp)}"
        if not feed.db.execute("SELECT 1 FROM events WHERE session=? AND kind='confirmed_revision' AND detail=?", (feed.day,tag)).fetchone():
            event(feed.db,feed.day,"confirmed_revision",tag,received)
    same = bool(previous and previous["vector"] == vector)
    interval = (received-datetime.fromisoformat(previous["received"])).total_seconds() if previous else None
    will_confirm = bool(not existing and same and interval is not None and 0 <= lag <= FRESH_SECONDS and 40 <= interval <= 100)
    reason = ("CONFIRMED_REVISION" if existing and tuple(existing)!=values else
              "CONFIRMED_UNCHANGED" if existing else "CONFIRMED" if will_confirm else
              "AFTER_CONFIRMATION_DEADLINE" if lag > FRESH_SECONDS else
              "FIRST_OBSERVATION" if not previous else "VECTOR_REVISED" if not same else
              "TOO_SOON" if interval is not None and 0 <= interval < 40 else "INTERVAL_OUTSIDE_WINDOW")
    # This bounded per-bar evidence explains missing confirmation without
    # converting a late observation into a valid historical trade input.
    feed.db.execute("""INSERT INTO settling_evidence VALUES (?,?,?,?,?,1,?,?,?,?,?)
        ON CONFLICT(session,symbol,start) DO UPDATE SET
        last_received=excluded.last_received,samples=settling_evidence.samples+1,
        revisions=settling_evidence.revisions+excluded.revisions,reason=excluded.reason,
        last_lag=excluded.last_lag,last_interval=excluded.last_interval,last_request_id=excluded.last_request_id""",
        (*key,iso(received),iso(received),int(previous is not None and not same),reason,lag,interval,request_id))
    if same and interval is not None and 0 <= interval < 40:
        return
    if will_confirm:
        feed.db.execute("""INSERT INTO confirmed_bars
          (session,symbol,start,end,received,published_clock,lag,open,high,low,close,volume,cumulative_volume,source,request_id)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
          (*key,iso(end),iso(received),iso(clock),lag,*values,SOURCE,request_id))
    feed.db.execute("INSERT OR REPLACE INTO settling VALUES (?,?,?,?,?)",(*key,iso(received),vector))

def keep_open(db,day,watch,limit):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='positions'").fetchone():
        return watch
    pinned = list(db.execute("""SELECT symbol FROM positions WHERE session=?
        UNION SELECT symbol FROM intents WHERE session=? AND status='pending'""",(day,day)))
    by_code = {code:(code,name,board) for code,name,board in watch}
    selected = [by_code.get(row["symbol"],(row["symbol"],"","")) for row in pinned]
    selected.extend(row for row in watch if row[0] not in {item[0] for item in selected})
    return selected[:limit]

def current_turnover(feed,code):
    data,received,request_id = feed.get("turnover",f"/api/stockSecurity/items/v2/domestic/{code}/price-snapshot",code)
    if not isinstance(data,dict) or data.get("itemCode") != code or not isinstance(data.get("krx"),dict):
        return None
    krx = data["krx"]
    traded_at,value = krx.get("localTradedAt"),krx.get("tradingValue")
    try:
        quote_at = datetime.fromisoformat(traded_at)
        age = (received-quote_at).total_seconds()
    except (TypeError,ValueError):
        return None
    if (quote_at.astimezone(KST).date() != received.date() or not 0 <= age <= 90
            or krx.get("tradableStatus") != "tradable" or not isinstance(value,str)
            or not value.isascii() or not value.isdecimal() or not 0 < int(value) <= 10**16):
        return None
    return int(value),iso(quote_at.astimezone(KST)),request_id

def ranking(feed, limit, *, deadline=None):
    # Do not start another blocking request near the next minute slot.
    # Retain the existing 6s socket timeout and serial provider budget.
    def enough_time():
        return deadline is None or deadline-time.monotonic() >= 7
    if not enough_time():
        return []
    payload, _, _ = feed.get("universe", RANK)
    rows = payload.get("items") if isinstance(payload,dict) else None
    if not isinstance(rows,list) or len(rows) > 10:
        return []
    by_code = {}
    for item in rows:
        if not isinstance(item,dict):
            continue
        code,name,board,krx = (item.get(k) for k in ("itemCode","itemName","marketType","krx"))
        if not isinstance(code,str) or not SYMBOL.fullmatch(code) or not isinstance(name,str) or board not in {"KOSPI","KOSDAQ"}:
            continue
        if item.get("stockEndType") != "stock" or not isinstance(krx,dict) or krx.get("tradableStatus") != "tradable":
            continue
        if code in by_code:
            continue
        if not enough_time():
            # Do not publish a truncated ranking snapshot.
            return []
        verified = current_turnover(feed,code)
        if verified:
            by_code[code] = (name[:60],board,*verified)
    observed = iso(now())
    selected = []
    with feed.db:
        for code,(name,board,value,source_at,request_id) in sorted(by_code.items(),key=lambda row:(-row[1][2],row[0]))[:limit]:
            selected.append((code,name,board))
            feed.db.execute("""INSERT INTO universe
                  (session,observed,rank,symbol,name,board,cumulative_value,request_id,source_at)
                  VALUES (?,?,?,?,?,?,?,?,?)""",
                  (feed.day,observed,len(selected),code,name,board,value,request_id,source_at))
    return selected

def resume(db,day,limit,at):
    latest = db.execute("""SELECT MAX(requested) FROM requests WHERE session=? AND kind='minute'""",
                        (day,)).fetchone()[0]
    minute = datetime.fromisoformat(latest).replace(second=0,microsecond=0) if latest else None
    prior = db.execute("""SELECT symbol,name,board,observed FROM universe WHERE session=? AND source_at IS NOT NULL
                         AND observed=(SELECT MAX(observed) FROM universe WHERE session=? AND source_at IS NOT NULL)
                         ORDER BY rank LIMIT ?""",(day,day,limit)).fetchall()
    age = (at-datetime.fromisoformat(prior[0]["observed"])).total_seconds() if prior else None
    ready = age is not None and 0 <= age <= 290
    watch = [(row["symbol"],row["name"],row["board"]) for row in prior] if ready else INITIAL[:limit]
    return watch, time.monotonic()-age if ready else -1e12, minute

def capture_batch(feed, watch, limit, ming, last_refresh, minute):
    """Fixed MING observation has priority; no additional source calls."""
    due = time.monotonic() - last_refresh > 290
    if not ming and due:
        replacement = ranking(feed,limit)
        if replacement:
            watch = replacement
        last_refresh = time.monotonic()
    rows = capture_symbols(watch if ming else keep_open(feed.db,feed.day,watch,limit),ming=ming)
    count = sum(capture_bars(feed,code) for code,_,_ in rows)
    if ming and due:
        # Reserve the next original E+10 slot. A slow socket may still exceed its
        # per-operation timeout; the evidence records actual lateness, not a
        # guarantee. No catch-up provider request or additional concurrency.
        boundary = minute + timedelta(seconds=70)
        deadline = time.monotonic() + max(0,(boundary-now()).total_seconds())
        replacement = ranking(feed,limit,deadline=deadline)
        if replacement:
            watch = replacement
        last_refresh = time.monotonic()
    return count,watch,last_refresh


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--session",required=True,help="explicit KRX business date")
    parser.add_argument("--db",default=DEFAULT_DB,type=Path)
    parser.add_argument("--limit",type=int,default=6,choices=range(1,11))
    args = parser.parse_args()
    base = Path(os.environ.get("LOCALAPPDATA", str(Path.home() / "AppData" / "Local")))
    if not worker_allowed(socket.gethostname().upper(),base,args.session,args.db,
                          enabled=os.environ.get("KR_PAPER_MING_WORKER")=="1"):
        raise SystemExit("paper capture host/path not approved")
    day = datetime.strptime(args.session, "%Y-%m-%d").date()
    if day != now().date() or day.weekday() >= 5 or args.session in {"2026-12-31","2027-01-01"}:
        raise SystemExit("this process accepts only today's explicitly approved session")
    args.db.parent.mkdir(parents=True,exist_ok=True)
    # An exclusive loopback listener prevents two capture processes on DESK.
    with socket.socket() as lock:
        if hasattr(socket,"SO_EXCLUSIVEADDRUSE"):
            lock.setsockopt(socket.SOL_SOCKET,socket.SO_EXCLUSIVEADDRUSE,1)
        lock.bind(("127.0.0.1", 9015))
        with connect(args.db) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript(SCHEMA)
            if "source_at" not in {row[1] for row in db.execute("PRAGMA table_info(universe)")}:
                db.execute("ALTER TABLE universe ADD COLUMN source_at TEXT")
            if db.execute("SELECT 1 FROM requests WHERE session=? AND status IN ('401','403','429')",
                          (args.session,)).fetchone():
                raise SystemExit("source held for this session after 401/403/429")
            with db:
                event(db,args.session,"capture_started",SOURCE)
            heartbeat(db,args.session,"running")
            feed = Feed(db,args.session)
            watch, last_refresh, last_minute = resume(db,args.session,args.limit,now())
            last_bar = time.monotonic()
            outage = False
            try:
                while now().date() == day and now().strftime("%H%M%S") < MARKET_END:
                    current = now()
                    wall = current.strftime("%H%M%S")
                    minute = current.replace(second=0,microsecond=0)
                    if wall >= MARKET_START and current.second >= 10 and minute != last_minute:
                        last_minute = minute
                        ming_observe = (socket.gethostname().split(".", 1)[0].upper() == "UNCONFIGURED_OPERATOR"
                                        and os.environ.get("KR_PAPER_MING_WORKER") == "1")
                        count,watch,last_refresh = capture_batch(feed,watch,args.limit,ming_observe,last_refresh,minute)
                        if count:
                            last_bar = time.monotonic()
                            if outage:
                                with db:
                                    event(db,args.session,"feed_recovered",SOURCE)
                                outage = False
                        if not outage and time.monotonic() - last_bar > 180:
                            with db:
                                event(db,args.session,"feed_outage","no validated 1m rows for 180 seconds")
                            outage = True
                        heartbeat(db,args.session,"outage" if outage else "running",f"last_batch_bars={count}")
                    time.sleep(0.6)
            except SourceStopped as exc:
                with db:
                    event(db,args.session,"feed_halted",f"HTTP {exc}")
                heartbeat(db,args.session,"halted",f"HTTP {exc}")
                return 3
            except Exception as exc:
                with db:
                    event(db,args.session,"capture_crash",type(exc).__name__)
                heartbeat(db,args.session,"halted",type(exc).__name__)
                raise
            heartbeat(db,args.session,"ended")
            with db:
                event(db,args.session,"capture_ended",SOURCE)
    return 0

if __name__ == "__main__":
    raise SystemExit(main())

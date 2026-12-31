"""Isolated signed-book research with independent evidence for each approved symbol."""
import argparse
import json
import os
import re
import socket
import sqlite3
import subprocess
import threading
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing
from datetime import datetime, timedelta
from email.utils import parsedate_to_datetime
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from urllib.error import URLError
from urllib.request import Request, build_opener
from uuid import uuid4

from capture import FRESH_SECONDS, KST, MARKET_END, MING_SYMBOLS as SYMBOLS, NoRedirect, SOURCE, event, iso, minute_coverage, now
from assessment import GAP_SECONDS as COVERAGE_GAP_SECONDS, MODE, assess, market_clock
from engine import (BOOK_MAX_AGE, EXECUTION_MARKET, HYPOTHETICAL_SOURCE, OVERLAP_START,
                    apply_book, arm_intents, book_result, dt, fill_price, intent, step)
from pullback import VIEWS, initialize, step_arm
from ming_admission import can_start, score, worker_allowed
from serve import LocalHTTPServer, state

PORT = 9026
ARMS = ("breakout", "pullback", "smoke")
DIR = Path(__file__).resolve().parent
HEALTH_URL = os.environ.get("STOCK_MONITOR_CLOCK_REFERENCE_URL", "")
DATA_BLOCK_REASONS = frozenset({
    "no_active_generation", "generation_changed", "relay_read_failed",
    "no_fresh_signed_book", "not_in_existing_subscription", "restart_no_replay", "quote_gap",
})
GENERATION = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
LEDGER_SCHEMA = """
CREATE TABLE IF NOT EXISTS book_research_manifest (
  session TEXT PRIMARY KEY, mode TEXT NOT NULL, arm TEXT NOT NULL, feed TEXT NOT NULL
);
"""
VISIBILITY_SCHEMA = """
CREATE TABLE IF NOT EXISTS confirmed_visibility (
  session TEXT, feed_seq INTEGER, symbol TEXT, bar TEXT, seen_upper TEXT,
  PRIMARY KEY(session,feed_seq)
);
CREATE INDEX IF NOT EXISTS confirmed_visibility_by_bar ON confirmed_visibility(session,symbol,bar);
"""
EVIDENCE_SCHEMA = """
CREATE TABLE IF NOT EXISTS ticks (
  generation TEXT, symbol TEXT, timestamp TEXT, received_lower TEXT, received_upper TEXT,
  bid INTEGER, bid_size INTEGER, ask INTEGER, ask_size INTEGER, phase TEXT,
  PRIMARY KEY(generation,symbol,timestamp)
);
CREATE TABLE IF NOT EXISTS minute_consumer_reads (
 id INTEGER PRIMARY KEY, session TEXT, read_started_at TEXT, read_completed_at TEXT, read_receipt_committed_at TEXT,
 coverage_state TEXT, coverage_json TEXT, fill_eligible INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS clock_checks (
  id INTEGER PRIMARY KEY, raw_at TEXT, lower_ms INTEGER, upper_ms INTEGER, samples INTEGER, reference TEXT
);
CREATE TABLE IF NOT EXISTS account_recovery (
  session TEXT NOT NULL, arm TEXT NOT NULL, failures INTEGER NOT NULL,
  next_retry TEXT, last_error TEXT, state TEXT NOT NULL, updated TEXT NOT NULL,
  PRIMARY KEY(session,arm)
);
CREATE TABLE IF NOT EXISTS strategy_lane_recovery (
  session TEXT NOT NULL, arm TEXT NOT NULL, state TEXT NOT NULL,
  generation TEXT, paused_at TEXT, skip_through INTEGER NOT NULL,
  reason TEXT, recovery_at TEXT, recovery_seq INTEGER,
  owner_run TEXT NOT NULL, updated TEXT NOT NULL,
  PRIMARY KEY(session,arm)
);
"""

MAX_ACCOUNT_OPEN_FAILURES = 3
ACCOUNT_RETRY_SECONDS = 60

def instant(milliseconds):
    return datetime.fromtimestamp(milliseconds / 1000, KST)

def publish(path, value):
    """Atomically publish JSON, retrying only brief Windows sharing violations."""
    raw = (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    temporary = path.with_name(f".{path.name}.{os.getpid()}.{uuid4().hex}.tmp")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        delays = (0.025, 0.05, 0.1, 0.2, 0.4, 0.8)
        for attempt in range(len(delays) + 1):
            try:
                os.replace(temporary, path)
                return
            except OSError as error:
                if getattr(error, "winerror", None) not in (5, 32, 33) or attempt == len(delays):
                    error.publish_operation="replace"
                    raise
                time.sleep(delays[attempt])
    finally:
        try:
            temporary.unlink()
        except FileNotFoundError:
            pass

def write_failure_reason(error, phase, filename=None):
    """Return safe diagnostics without absolute paths, bodies, headers, or values."""
    code = getattr(error, "winerror", None)
    reason = f"{phase}:{type(error).__name__}"
    if type(getattr(error,"errno",None)) is int:
        reason += f":errno={error.errno}"
    if code is not None:
        reason += f":winerror={int(code)}"
    if filename:
        reason += f":file={Path(filename).name}"
    return reason[:160]

def latest_confirmed_sequence(feed, day, at):
    row = feed.execute(
        "SELECT COALESCE(MAX(rowid),0) FROM confirmed_bars WHERE session=? AND received<=?",
        (day, iso(at)),
    ).fetchone()
    return int(row[0])

def lane_recovery_row(proof, day, arm):
    row = proof.execute(
        """SELECT state,generation,paused_at,skip_through,reason,recovery_at,recovery_seq,owner_run
           FROM strategy_lane_recovery WHERE session=? AND arm=?""",
        (day, arm),
    ).fetchone()
    if row is None:
        return None
    state,generation,paused_at,skip_through,reason,recovery_at,recovery_seq,owner_run=row
    if (state not in {"PAUSED","ACTIVE"} or type(skip_through) is not int or skip_through<0
            or not isinstance(owner_run,str) or not owner_run):
        raise RuntimeError("lane_recovery_record_invalid")
    return {"state":state,"generation":generation,"pausedAt":paused_at,
            "skipThrough":skip_through,"reason":reason,"recoveryAt":recovery_at,
            "recoverySeq":recovery_seq,"ownerRun":owner_run}

def skip_lane_history(db, day, at, through, reason):
    """Expire pending intent and move only this paper lane past an untrusted gap."""
    with db:
        row=db.execute("SELECT cursor,status FROM account WHERE session=?",(day,)).fetchone()
        if row is None or type(row["cursor"]) is not int or row["status"] in {"ended","ended_unresolved"}:
            raise RuntimeError("lane_account_unavailable")
        cursor=max(int(row["cursor"]),int(through))
        db.execute("""UPDATE intents SET status='restart_expired',completed=?,book_reason=?
                      WHERE session=? AND status='pending'""",(iso(at),reason,day))
        db.execute("UPDATE account SET cursor=?,updated=? WHERE session=?",
                   (cursor,iso(at),day))
    return cursor

def pause_strategy_lane(proof, db, feed, day, arm, at, generation, reason, owner_run):
    """Persist lane-specific failure and skip every bar already visible at pause."""
    through=latest_confirmed_sequence(feed,day,at)
    payload={"state":"PAUSED","generation":generation,"paused_at":iso(at),
             "skip_through":through,"reason":str(reason)[:96],"recovery_at":None,
             "recovery_seq":None,"owner_run":owner_run,"updated":iso(at)}
    with proof:
        proof.execute(
            """INSERT INTO strategy_lane_recovery
               (session,arm,state,generation,paused_at,skip_through,reason,recovery_at,recovery_seq,owner_run,updated)
               VALUES (?,?,?,?,?,?,?,?,?,?,?)
               ON CONFLICT(session,arm) DO UPDATE SET
                 state='PAUSED',generation=excluded.generation,paused_at=excluded.paused_at,
                 skip_through=MAX(strategy_lane_recovery.skip_through,excluded.skip_through),
                 reason=excluded.reason,recovery_at=NULL,recovery_seq=NULL,
                 owner_run=excluded.owner_run,updated=excluded.updated""",
            (day,arm,payload["state"],generation,payload["paused_at"],through,payload["reason"],
             None,None,owner_run,payload["updated"]),
        )
    try:
        skipped=skip_lane_history(db,day,at,through,"account_lane_paused")
        payload["skip_through"]=skipped
    except sqlite3.Error:
        # Evidence table remains PAUSED. The next owner must finish the cursor skip
        # before it can evaluate a single new input.
        raise
    return {"state":"PAUSED","generation":generation,"pausedAt":payload["paused_at"],
            "skipThrough":payload["skip_through"],"reason":payload["reason"],
            "recoveryAt":None,"recoverySeq":None,"ownerRun":owner_run}

def fresh_post_pause_rows(feed, day, at, paused_at, after_seq):
    """Require one newly confirmed, fresh, post-pause row for every approved symbol."""
    pause_time=dt(paused_at)
    if pause_time.utcoffset() is None:
        raise RuntimeError("lane_pause_time_unverified")
    result={}
    for symbol in SYMBOLS:
        row=feed.execute(
            """SELECT b.rowid AS seq,b.symbol,b.start,b.end,b.received,b.published_clock,
                      b.lag,b.source,b.request_id,r.kind,r.symbol AS request_symbol,
                      r.requested,r.received AS request_received,r.status,
                      e.first_received,e.last_received,e.samples,e.reason,
                      e.last_interval,e.last_lag,e.last_request_id
               FROM confirmed_bars AS b
               JOIN requests AS r ON r.id=b.request_id AND r.session=b.session
               JOIN settling_evidence AS e
                 ON e.session=b.session AND e.symbol=b.symbol AND e.start=b.start
               WHERE b.session=? AND b.symbol=? AND b.rowid>? ORDER BY b.rowid DESC LIMIT 1""",
            (day,symbol,after_seq),
        ).fetchone()
        if row is None:
            return None
        start,bar_end,received,published,requested,request_received=(
            dt(row[k]) for k in ("start","end","received","published_clock","requested","request_received"))
        first,last=dt(row["first_received"]),dt(row["last_received"])
        lag=row["lag"]
        if any(x.utcoffset() is None for x in (start,bar_end,received,published,requested,request_received,first,last)):
            raise RuntimeError("lane_bar_timestamp_unverified")
        seq=int(row["seq"])
        if (seq<=after_seq or start<=pause_time or bar_end!=start+timedelta(minutes=1)
                or received<bar_end or received>at or at-received>timedelta(seconds=FRESH_SECONDS)
                or at-bar_end<timedelta(0) or at-bar_end>timedelta(seconds=FRESH_SECONDS)
                or received<=pause_time or requested<pause_time or requested>received or request_received!=received
                or last>at or first<=pause_time or first>received or last!=received
                or start.date().isoformat()!=day or start.second or start.microsecond
                or row["source"]!=SOURCE or row["kind"]!="minute" or row["request_symbol"]!=symbol
                or row["status"]!="200" or type(row["samples"]) is not int or row["samples"]<2
                or row["reason"] not in {"CONFIRMED","CONFIRMED_UNCHANGED"}
                or row["last_request_id"] is None or int(row["last_request_id"])!=int(row["request_id"])
                or first<=pause_time or first>last or last<received):
            return None
        if (type(lag) not in (int,float) or not 0<=lag<=FRESH_SECONDS
                or abs(float(lag)-(received-bar_end).total_seconds())>0.002
                or published<bar_end+timedelta(minutes=1) or published>received+timedelta(seconds=2)):
            return None
        interval=row["last_interval"]
        if type(interval) not in (int,float) or not 40<=interval<=100:
            return None
        result[symbol]={"seq":seq,"start":row["start"],"received":row["received"]}
    return result if set(result)==set(SYMBOLS) else None

def resume_strategy_lane(proof, db, feed, day, arm, at, current_generation,
                         calibrated, fresh_six, owner_run):
    """Re-arm after a newer complete, calibrated, same-generation evidence set."""
    row=lane_recovery_row(proof,day,arm)
    if row is None or row["state"]!="PAUSED":
        return False
    if (not calibrated or not fresh_six or not current_generation
            or current_generation!=row["generation"] or row["ownerRun"]!=owner_run
            or not isinstance(row["pausedAt"],str)):
        return False
    newer=fresh_post_pause_rows(feed,day,at,row["pausedAt"],row["skipThrough"])
    if newer is None:
        return False
    through=latest_confirmed_sequence(feed,day,at)
    if through<max(item["seq"] for item in newer.values()):
        return False
    skipped=skip_lane_history(db,day,at,through,"account_lane_rearmed_after_fresh_evidence")
    with proof:
        updated=proof.execute(
            """UPDATE strategy_lane_recovery SET state='ACTIVE',recovery_at=?,recovery_seq=?,
                 skip_through=?,owner_run=?,updated=?
               WHERE session=? AND arm=? AND state='PAUSED' AND generation=? AND skip_through=?""",
            (iso(at),max(item["seq"] for item in newer.values()),skipped,owner_run,iso(at),
             day,arm,current_generation,row["skipThrough"]),
        ).rowcount
        if updated!=1:
            raise RuntimeError("lane_recovery_race")
    return True


def account_retry_state(proof, day, arm, at):
    row = proof.execute("SELECT failures,next_retry,last_error,state,updated FROM account_recovery WHERE session=? AND arm=?",
                        (day, arm)).fetchone()
    if row is None:
        return {"failures": 0, "due": True, "state": "READY", "lastError": None}
    try:
        failures, raw_retry, last_error, state, updated = row
        next_retry = dt(raw_retry) if raw_retry else None
        if (type(failures) is not int or not 0 <= failures <= MAX_ACCOUNT_OPEN_FAILURES
                or state not in {"OPEN", "WAITING_RETRY", "RETRY_EXHAUSTED"} or not updated
                or state == "RETRY_EXHAUSTED" and failures != MAX_ACCOUNT_OPEN_FAILURES
                or state == "WAITING_RETRY" and raw_retry is None
                or state == "OPEN" and raw_retry is not None):
            raise ValueError("invalid account retry row")
    except (TypeError, ValueError):
        return {"failures": MAX_ACCOUNT_OPEN_FAILURES, "due": False, "state": "RETRY_STATE_INVALID",
                "lastError": "INVALID_DURABLE_RETRY_RECEIPT"}
    return {"failures": failures, "due": state != "RETRY_EXHAUSTED"
            and (next_retry is None or at >= next_retry),
            "state": state, "lastError": last_error,
            "nextRetryAt": raw_retry, "updatedAt": updated}


def record_account_open_failure(proof, day, arm, at, error):
    if arm not in ARMS:
        raise ValueError("unknown strategy account")
    with proof:
        row = proof.execute("SELECT failures FROM account_recovery WHERE session=? AND arm=?", (day, arm)).fetchone()
        failures = (row[0] if row else 0) + 1
        state = "RETRY_EXHAUSTED" if failures >= MAX_ACCOUNT_OPEN_FAILURES else "WAITING_RETRY"
        retry_at = None if state == "RETRY_EXHAUSTED" else iso(at + timedelta(seconds=ACCOUNT_RETRY_SECONDS))
        proof.execute("""INSERT INTO account_recovery(session,arm,failures,next_retry,last_error,state,updated)
            VALUES (?,?,?,?,?,?,?) ON CONFLICT(session,arm) DO UPDATE SET failures=excluded.failures,
            next_retry=excluded.next_retry,last_error=excluded.last_error,state=excluded.state,updated=excluded.updated""",
                      (day, arm, failures, retry_at, str(error)[:120], state, iso(at)))
    return account_retry_state(proof, day, arm, at)


def note_account_opened(proof, day, arm, at):
    with proof:
        proof.execute("""INSERT INTO account_recovery(session,arm,failures,next_retry,last_error,state,updated)
            VALUES (?, ?, 0, NULL, NULL, 'OPEN', ?)
            ON CONFLICT(session,arm) DO UPDATE SET next_retry=NULL,state='OPEN',updated=excluded.updated""",
                      (day, arm, iso(at)))
    return account_retry_state(proof, day, arm, at)

class BoundedClock:
    def __init__(self):
        self.wall = time.time_ns() / 1_000_000
        self.anchor = time.monotonic_ns()
        self.bound = None
        self.checked = 0

    def raw(self):
        return self.wall + (time.monotonic_ns() - self.anchor) / 1_000_000

    def stable(self):
        return abs(self.raw() - time.time_ns() / 1_000_000) < 100

    def limits(self):
        if not self.stable() or self.bound is None or self.raw()-self.checked>390_000:
            raise RuntimeError("clock_unverified")
        lower, upper = self.bound
        uncertainty = int((self.raw()-self.checked) / 10_000)
        return lower-uncertainty, upper+uncertainty

    def sample(self):
        # The background sampler only reads the existing clock reference. SQLite stays on the worker.
        offsets = []
        opener = build_opener(NoRedirect())
        for count in range(10):
            sent = self.raw()
            request = Request(f"{HEALTH_URL}?paper_clock={uuid4()}",
                              headers={"Cache-Control": "no-cache", "User-Agent": "DESK-Paper-Clock/1"})
            try:
                with opener.open(request, timeout=2.2) as response:
                    received = self.raw()
                    stamp = parsedate_to_datetime(response.headers["Date"]).timestamp() * 1000
                    cached = response.headers.get("CF-Cache-Status", "").upper()
                    if (response.status == 200 and received-sent <= 1400
                            and response.headers.get("X-Stock-Monitor-Service") == "next-web-view"
                            and response.headers.get("Age") in {None, "0"}
                            and cached not in {"HIT","STALE","REVALIDATED","UPDATING"}):
                        offsets.append((stamp-received,stamp+1000-sent))
            except (OSError, URLError, TypeError, ValueError, KeyError) as error:
                if getattr(error, "code", None) in (401,403,429):
                    raise RuntimeError("clock_reference_denied") from None
            if count < 9:
                time.sleep(0.11 + (count % 3)*0.04)
        if len(offsets)<5 or not self.stable():
            raise RuntimeError("clock_calibration_failed")
        lower = int(max(x[0] for x in offsets))-36
        upper = int(min(x[1] for x in offsets))+36
        if not -30_000 <= lower <= upper <= 30_000 or upper-lower>1500:
            raise RuntimeError("clock_uncertainty")
        return lower, upper, len(offsets), self.raw()

    def adopt(self, proof, measurement):
        lower,upper,count,checked=measurement
        old=self.bound
        if not self.stable() or not 0<=self.raw()-checked<=30_000:
            self.bound=None
            raise RuntimeError("clock_sample_stale")
        if old and (lower>old[1]+120 or upper<old[0]-120):
            self.bound = None
            raise RuntimeError("clock_offset_changed")
        with proof:
            proof.execute("INSERT INTO clock_checks VALUES (NULL,?,?,?,?,?)",
                          (iso(instant(checked)),lower,upper,count,HEALTH_URL))
        self.bound, self.checked = (lower,upper), checked

    def calibrate(self, proof):
        if not self.stable():
            self.__init__()
        self.adopt(proof,self.sample())

    def upper(self):
        return instant(self.raw()+self.limits()[1])

class ClockRefresh:
    """One sampler. Waiting or unrelated arm faults must never move the next retry."""
    def __init__(self,clock,pool):
        self.clock,self.pool=clock,pool
        self.due=float("-inf")
        self.future=None
        self.failures=0
        self.stage="NOT_MEASURED"
        self.duration_ms=None
        self.accepted=None

    def tick(self,proof):
        at=time.monotonic()
        if self.future is not None:
            if not self.future.done():
                return
        else:
            if at<self.due and (self.accepted is None or self.clock.stable()):
                return
            self.started=at
            self.stage="MEASURING"
            if self.accepted is not None and self.clock.stable():
                self.future=self.pool.submit(self.clock.sample)
                return
            self.accepted=None
        try:
            if self.future is None:
                self.clock.calibrate(proof)
            else:
                future,self.future=self.future,None
                self.clock.adopt(proof,future.result())
        except (OSError,sqlite3.Error,RuntimeError,ValueError) as error:
            self.failures+=1
            self.stage=str(error) if isinstance(error,RuntimeError) and re.fullmatch(r"clock_[a-z_]{1,42}",str(error)) else "clock_record_failed"
            if self.stage in ("clock_sample_stale","clock_offset_changed"):
                self.accepted=None
            if self.stage=="clock_reference_denied" or self.failures>=3:
                self.due=time.monotonic()+240
                self.failures=0
            else:
                self.due=time.monotonic()+15*self.failures
            raise
        else:
            self.due=self.started+240
            self.accepted=time.monotonic()
            self.failures=0
            self.stage="CALIBRATED"
        finally:
            self.duration_ms=round((time.monotonic()-self.started)*1000)

    def status(self):
        return dict(stage=self.stage,elapsedMs=self.duration_ms,
                    nextInMs=None if self.future else max(0,round((self.due-time.monotonic())*1000)),
                    lastAcceptedAgoMs=round((time.monotonic()-self.accepted)*1000) if self.accepted is not None else None)

def open_ledger(root, feed, day, arm, at):
    db = sqlite3.connect(root / f"{arm}.sqlite3", timeout=4, uri=True)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("ATTACH DATABASE ? AS feed",(feed.resolve().as_uri()+"?mode=ro",))
    db.executescript(VIEWS + LEDGER_SCHEMA)
    with db:
        db.execute("INSERT OR IGNORE INTO main.book_research_manifest VALUES (?,?,?,?)",
                   (day,MODE,arm,str(feed.resolve())))
        manifest=db.execute("SELECT * FROM main.book_research_manifest").fetchall()
        if len(manifest)!=1 or tuple(manifest[0]) != (day,MODE,arm,str(feed.resolve())):
            raise ValueError("incompatible research ledger")
    if arm=="pullback":
        db.executescript(VISIBILITY_SCHEMA)
    initialize(db,day,at,strategy=arm)
    with db:
        db.execute("""UPDATE intents SET status='restart_expired',completed=?,book_reason='restart_no_replay'
                      WHERE session=? AND status='pending'""",(iso(at),day))
    return db

def track_visibility(db,day,clock):
    cursor=db.execute("SELECT COALESCE(MAX(feed_seq),0) FROM confirmed_visibility WHERE session=?",
                      (day,)).fetchone()[0]
    visible=db.execute("""SELECT rowid,symbol,start FROM confirmed_bars WHERE session=? AND rowid>?
                        ORDER BY rowid""",(day,cursor)).fetchall()
    if visible:
        seen=clock.upper().isoformat(timespec="microseconds")
        with db:
            db.executemany("INSERT OR IGNORE INTO confirmed_visibility VALUES (?,?,?,?,?)",
                           ((day,row[0],row[1],row[2],seen) for row in visible))

def record_minute_consumer_read(proof, day, coverage):
    """Record this worker's independent read of already committed capture evidence."""
    if coverage.get("pollEvidenceState")!="AVAILABLE" or coverage.get("session")!=day:
        return None
    with proof:
        cursor = proof.execute("""INSERT INTO minute_consumer_reads
            (session,read_started_at,read_completed_at,coverage_state,coverage_json,fill_eligible)
            VALUES (?,?,?,?,?,0)""",
            (day, coverage["consumerReadStartedAt"], coverage["consumerReadCompletedAt"], coverage["state"],
             json.dumps(coverage,ensure_ascii=True,separators=(",", ":"))))
        row_id = cursor.lastrowid
    with proof:
        proof.execute("UPDATE minute_consumer_reads SET read_receipt_committed_at=? WHERE id=?",
                      (iso(now()), row_id))
    return row_id


def read_relay(lower,timeout=2.8,upper=None):
    command=["node",str(DIR/"hypothetical_reader.mjs"),str(lower)]
    if upper is not None:
        command.extend(("--uncertainty-ms",str(upper-lower)))
    command.extend(SYMBOLS)
    try:
        proc=subprocess.run(command,encoding="utf-8",capture_output=True,timeout=timeout,
                            check=True,creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
        row=json.loads(proc.stdout)
        if (not isinstance(row,dict) or row.get("state") not in {"active","no_active_generation","generation_changed"}
                or not isinstance(row.get("books"),list) or any(not isinstance(b,dict) for b in row["books"])):
            raise ValueError("reader_schema")
        return row
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        why=("READER_TIMEOUT" if isinstance(exc,subprocess.TimeoutExpired) else
             "READER_IO" if isinstance(exc,OSError) else "READER_PAYLOAD" if isinstance(exc,ValueError) else "READER_FAILED")
        return {"state":"relay_read_failed","reason":why,"books":[]}


def approved_relay(snapshot, root, at, expected_generation=None, *, admitted_generation=None, metadata_at=None):
    if expected_generation is not None and snapshot.get("generation")!=expected_generation:
        return {"state":"generation_changed","reason":"NOT_ADMITTED_GENERATION","books":[]}
    # Heartbeat files use this host's local wall clock; provider book freshness
    # remains evaluated against the calibrated external clock (at).
    proof = score(root, metadata_at if metadata_at is not None else at)
    if proof.get("session") != at.astimezone(KST).date().isoformat():
        return {"state": "admission_unverified", "reason": "CLOCK_SESSION_MISMATCH", "books": []}
    denied = {"state": "admission_unverified", "books": []}
    if os.path.lexists(root / "shadow-ws-unverified-close.hold"):
        return denied | {"reason":"SOURCE_HOLD"}
    # Initial admission remains strictly all six. In this process only, an
    # already admitted session may continue on independently verified symbols.
    initial = can_start(proof, snapshot)
    if not initial:
        if (admitted_generation is None or admitted_generation != expected_generation
                or proof.get("generation") != admitted_generation
                or proof.get("admission") not in {"LOCAL_SIGNED_QUOTE_VERIFICATION_REQUIRED","QUOTE_COVERAGE_INCOMPLETE"}
                or snapshot.get("generation") != admitted_generation or snapshot.get("session") != proof.get("session")
                or snapshot.get("state") != "active"):
            return denied | {"reason":proof.get("admission")}
    if proof.get("approvedSymbols") != list(SYMBOLS):
        return denied | {"reason":"SIGNED_SYMBOL_POLICY_MISMATCH"}
    try:
        ack, opened = dt(proof["ackAt"]), dt(snapshot["openedAt"])
        if ack.utcoffset() is None or opened.utcoffset() is None or opened>ack:
            return denied | {"reason":"SIGNED_ACK_ORDER_INVALID"}
        fresh, coverage = snapshot.get("freshSymbols"), snapshot.get("coverage")
        if (not isinstance(fresh,list) or not fresh or len(fresh)!=len(set(fresh))
                or not set(fresh)<=set(SYMBOLS) or not isinstance(coverage,dict)
                or coverage.get("expectedSymbols")!=len(SYMBOLS) or coverage.get("observedSymbols")!=len(fresh)
                or coverage.get("missingSymbols")!=[s for s in SYMBOLS if s not in fresh]
                or coverage.get("state")!=("complete" if len(fresh)==len(SYMBOLS) else "incomplete")):
            return denied | {"reason":"SIGNED_COVERAGE_INVALID"}
        allowed=set(fresh)&set(proof.get("freshSymbols",[]))
        books=[]
        for book in snapshot.get("books",[]):
            if book.get("state")!="fresh_collect_only" or book.get("symbol") not in allowed:
                continue
            source=dt(book["sourceAt"])
            if source.utcoffset() is not None and source>ack and timedelta(0)<=at-source<=timedelta(seconds=BOOK_MAX_AGE):
                books.append(book)
        valid=[b["symbol"] for b in books]
        if not valid or len(valid)!=len(set(valid)) or (admitted_generation is None and set(valid)!=set(SYMBOLS)):
            return denied | {"reason":"NO_VERIFIED_SIGNED_BOOKS"}
        missing=[s for s in SYMBOLS if s not in valid]
        return {**snapshot,"books":books,"freshSymbols":valid,"coverage":{
            "state":"incomplete" if missing else "complete","expectedSymbols":len(SYMBOLS),
            "observedSymbols":len(valid),"missingSymbols":missing}}
    except (KeyError,TypeError,ValueError):
        return denied | {"reason":"SIGNED_SNAPSHOT_INVALID"}

def update_admitted_generation(relay, expected_generation, admitted_generation):
    current = relay.get("generation")
    if (relay["state"] == "active" and current == expected_generation
            and relay.get("coverage", {}).get("state") == "complete"):
        return current
    if relay["state"] == "generation_changed" or relay.get("reason") in {
            "SOURCE_HOLD", "OWNER_CONFLICT_OR_STOP", "WATCHLIST_REQUIRED", "ACCOUNT_SLOT_REQUIRED",
            "ACTIVE_QUOTE_SUBSCRIPTION_REQUIRED", "NOT_ADMITTED_GENERATION"}:
        return None
    return admitted_generation


def qualify(packet, snapshot, day, at, lower, upper):
    generation=snapshot.get("generation")
    if (snapshot.get("state")!="active" or not GENERATION.fullmatch(generation or "")
            or packet.get("symbol") not in SYMBOLS or packet.get("state")!="fresh_collect_only"
            or packet.get("phase")!="unknown"):
        return None
    try:
        source, received, opened = (dt(value).astimezone(KST) for value in
            (packet["sourceAt"],packet["receivedAt"],snapshot["openedAt"]))
        if any(dt(value).tzinfo is None for value in
               (packet["sourceAt"],packet["receivedAt"],snapshot["openedAt"])):
            return None
        source_ms=source.timestamp()
        received_upper=instant(received.timestamp()*1000 + upper-lower+2)
        levels=[packet[key] for key in ("bid","bidSize","ask","askSize")]
        if (any(type(value) is not int or not 0<value<=10**10 for value in levels)
                or levels[0]>=levels[2] or not opened<source<=received<=at
                or received_upper>at or (received_upper.timestamp()-source_ms)>BOOK_MAX_AGE
                or (at.timestamp()-source_ms)>BOOK_MAX_AGE
                or source.date().isoformat()!=day or at.date().isoformat()!=day
                or not OVERLAP_START<=source.strftime("%H%M%S")<MARKET_END):
            return None
    except (KeyError, TypeError, ValueError, OverflowError):
        return None
    return {"symbol":packet["symbol"],"timestamp":iso(source),"receivedAt":iso(received),
            "receivedUpper":iso(received_upper),"generation":generation,"phase":"unknown",
            "verified":True,"source":HYPOTHETICAL_SOURCE,"market":EXECUTION_MARKET,
            "venue":None,"bid":levels[0],"bidSize":levels[1],"ask":levels[2],"askSize":levels[3]}

def persist_ticks(proof, quotes):
    with proof:
        proof.executemany("INSERT OR IGNORE INTO ticks VALUES (?,?,?,?,?,?,?,?,?,?)",
            ((q["generation"],q["symbol"],q["timestamp"],q["receivedAt"],q["receivedUpper"],
              q["bid"],q["bidSize"],q["ask"],q["askSize"],q["phase"]) for q in quotes))

class QuoteWindow:
    """Replay the verified tape on restart and close; update incrementally while running."""
    def __init__(self, proof, opens_at, ends_at):
        self.start = opens_at
        self.rows = {symbol: {"count": 0, "firstVerifiedBookAt": None, "lastVerifiedBookAt": None,
                              "maxGapSeconds": 0, "gapCount": 0} for symbol in SYMBOLS}
        for symbol, timestamp, received, upper, generation in proof.execute(
            """SELECT symbol,timestamp,received_lower,received_upper,generation FROM ticks
               WHERE timestamp>=? AND timestamp<? AND phase='unknown'
               AND bid>0 AND ask>bid AND bid_size>0 AND ask_size>0 ORDER BY timestamp""",
            (iso(opens_at), iso(ends_at)),
        ):
            if symbol not in self.rows or not GENERATION.fullmatch(generation or ""):
                continue
            if (dt(timestamp) <= dt(received) <= dt(upper) <= ends_at
                    and (dt(upper) - dt(timestamp)).total_seconds() <= BOOK_MAX_AGE):
                self.add(symbol, timestamp)

    def _gap(self, row, current):
        previous = dt(row["lastVerifiedBookAt"]) if row["count"] else self.start
        gap = (current - previous).total_seconds()
        row["maxGapSeconds"] = max(row["maxGapSeconds"], gap)
        if gap > COVERAGE_GAP_SECONDS:
            row["gapCount"] += 1
            row.setdefault("firstGapFrom", iso(previous))
            row["lastGapTo"] = iso(current)

    def add(self, symbol, timestamp):
        row = self.rows[symbol]
        if row["count"] and timestamp <= row["lastVerifiedBookAt"]:
            return
        self._gap(row, dt(timestamp))
        row["firstVerifiedBookAt"] = row["firstVerifiedBookAt"] or timestamp
        row["lastVerifiedBookAt"] = timestamp
        row["count"] += 1

    def coverage(self, end):
        rows = {code: dict(row) for code, row in self.rows.items()}
        for row in rows.values():
            self._gap(row, end)
            row["state"] = "unverified" if not row["count"] else "incomplete" if row["gapCount"] else "observed"
        good = sum(row["state"] == "observed" for row in rows.values())
        latest = max((row["lastVerifiedBookAt"] for row in rows.values() if row["count"]), default=None)
        return {
            "state": "observed" if rows and good == len(SYMBOLS) else "incomplete" if latest else "unverified",
            "maxGapSeconds": max((row["maxGapSeconds"] for row in rows.values()), default=0),
            "thresholdSeconds": COVERAGE_GAP_SECONDS, "lastVerifiedBookAt": latest,
            "observedSymbols": good, "bySymbol": rows, "from": iso(self.start), "through": iso(end),
        }


def quote_coverage(proof, opens_at, ends_at):
    return QuoteWindow(proof, opens_at, ends_at).coverage(ends_at)


def invalidate(db, day, at):
    with db:
        db.execute("""UPDATE intents SET status='generation_invalidated', completed=?,book_reason='generation_changed'
                      WHERE session=? AND status='pending'""",(iso(at),day))
        event(db,day,"relay_generation_changed","pending orders discarded",at)


def expire_gap_orders(db, day, at, prior, relay_state):
    """A newly resumed stream must not fill decisions made before or during an outage."""
    with db:
        pending = db.execute("SELECT id,symbol FROM intents WHERE session=? AND status='pending'", (day,)).fetchall()
        for order in pending:
            last = prior.get(order["symbol"], {}).get("lastVerifiedBookAt")
            if relay_state != "active" or not last or (at - dt(last)).total_seconds() > COVERAGE_GAP_SECONDS:
                db.execute("""UPDATE intents SET status='generation_invalidated',completed=?,book_reason='quote_gap'
                              WHERE id=? AND session=? AND status='pending'""", (iso(at), order["id"], day))

def start_smoke(db,day,quotes,at):
    if at.strftime("%H%M%S") >= "145000" or db.execute(
        "SELECT 1 FROM intents WHERE session=? AND trigger='smoke_live_book' LIMIT 1",(day,)).fetchone():
        return
    for quote in quotes:
        # The decision must still be based on a fresh, already-qualified book.
        if (quote.get("verified") is not True or quote.get("source") != HYPOTHETICAL_SOURCE
                or quote.get("market") != EXECUTION_MARKET or quote.get("phase") != "unknown"
                or quote.get("symbol") not in SYMBOLS
                or not GENERATION.fullmatch(quote.get("generation") or "")):
            continue
        source, received, received_upper = (dt(quote[key]) for key in
                                             ("timestamp", "receivedAt", "receivedUpper"))
        if not (source <= received <= received_upper <= at
                and source.astimezone(KST).date().isoformat() == day
                and 0 <= (at-source).total_seconds() <= BOOK_MAX_AGE):
            continue
        bid,ask=quote["bid"],quote["ask"]
        if (ask-bid)*10_000>bid*20:
            continue
        limit=ask*10_030//10_000
        if fill_price(ask,True)>limit:
            continue
        with db:
            intent(db,day,quote["symbol"],"BUY",at,None,"smoke_live_book",ask,1,limit)
        return

def apply_quotes(db,day,quotes,at,relay_state):
    by_symbol={q["symbol"]:q for q in quotes}
    pending=db.execute("""SELECT symbol FROM intents
        WHERE session=? AND status='pending' ORDER BY side DESC,id LIMIT 5""",(day,)).fetchall()
    for order in pending:
        symbol=order["symbol"]
        if symbol in by_symbol:
            q=by_symbol[symbol]
            apply_book(db,day,q,dt(q["receivedAt"]),at,hypothetical=True)
        else:
            with db:
                reason="no_fresh_signed_book" if relay_state=="active" else relay_state
                if symbol not in SYMBOLS:
                    reason="not_in_existing_subscription"
                book_result(db,day,symbol,reason,None,at)

def state_for(db,day,arm,assessment=None):
    payload=state(db,day,arm=="pullback",data_block_reasons=DATA_BLOCK_REASONS)
    for item in payload["signals"]:
        if item["signal_bar"]:
            bar=db.execute("""SELECT end,received,source,lag FROM confirmed_bars
                          WHERE session=? AND symbol=? AND start=?""",
                           (day,item["symbol"],item["signal_bar"])).fetchone()
            item["confirmedBar"]=dict(bar) if bar else None
    for item in payload["fills"]:
        item["mode"]=MODE
    if assessment is not None:
        payload["metrics"].update({key: assessment[key] for key in
                                  ("state", "signals", "fills", "unfilled", "pending", "dataBlocked",
                                   "adapterErrors", "missingEvaluations", "openPositions")})
    payload["hypotheticalFills"]=payload["metrics"]["fills"]
    payload["formalPaperFillsFromThisLane"]=0
    return payload

class EvaluationTimings:
    """Read-completion and evaluation times. Neither is a provider receive timestamp."""
    def __init__(self):
        self.windows={k:deque(maxlen=120) for k in ("signedRead",*ARMS)}
        self.latest={}
        self.late=0
        self.generation=None
        self.reader={}

    def reader_timeout(self):
        durations=self.windows["signedRead"]
        if len(durations)<20:
            return 2.8
        p95=sorted(durations)[(95*len(durations)+99)//100-1]
        return min(3.6,max(2.8,(p95+350)/1000))

    def inspect(self,relay):
        self.reader={"state":relay["state"],"reason":relay.get("reason"),
            "bySymbol":{b["symbol"]:b.get("reason") or b.get("state") for b in relay["books"]
                        if b.get("symbol") in SYMBOLS},
            "ageIntervalsBySymbol":{b["symbol"]:{k:b[k] for k in (
                "sourceAt","receivedAt","ageAtReadMilliseconds","ageAtReadUpperMilliseconds",
                "ageAtCheckMilliseconds","ageAtCheckUpperMilliseconds","firstRead") if k in b}
                for b in relay["books"] if b.get("symbol") in SYMBOLS}}

    def add(self,relay,generation,read_finished,evaluated,read_seconds,quotes,arms):
        if self.generation!=generation:
            self.generation=generation
            self.late=0
            for values in self.windows.values():
                values.clear()
        self.latest={}
        if relay!="session_closed":
            self.windows["signedRead"].append(round(read_seconds*1000))
        for arm,result in arms.items():
            self.windows[arm].append(result["elapsedMs"])
        for q in quotes:
            if relay!="active" or q["generation"]!=generation or q["symbol"] not in SYMBOLS:
                continue
            end_upper=evaluated+timedelta(microseconds=(-evaluated.microsecond)%1000)
            age=round((end_upper-dt(q["timestamp"])).total_seconds()*1000)
            self.late+=int(age>BOOK_MAX_AGE*1000)
            self.latest[q["symbol"]]={"sourceAt":q["timestamp"],"readerLower":q["receivedAt"],
                "readerUpper":q["receivedUpper"],"readFinishedUpper":iso(read_finished),
                "evaluationFinishedUpper":iso(end_upper),"ageAtEvaluationUpperMs":age,
                "lateAtEvaluation":age>BOOK_MAX_AGE*1000}

    def summary(self):
        result={"generation":self.generation,"latest":self.latest,"lateAtEvaluation":self.late,"fillEligible":False,
                "reader":self.reader,"nextReadTimeoutMs":round(1000*self.reader_timeout())}
        for key,window in self.windows.items():
            values=sorted(window)
            def percentile(p):
                return values[(len(values)*p+99)//100-1] if values else None
            result[key]=dict(count=len(values),p50Ms=percentile(50),p95Ms=percentile(95))
        return result


class WorkerHistory:
    """Durable transitions and a five-minute timing sample, separate from the ledger."""
    def __init__(self,root,day):
        self.path=root/f"worker-events-{day}.jsonl"
        self.day=day
        self.prior=None

    def note(self,value,at):
        relay=value.get("relay",{}) if value.get("state")!="paused" else {}
        calibration=value.get("clock",{}).get("calibration",{})
        errors=value.get("armErrors",{})
        recovery=value.get("accountRecovery",{})
        key=(int(at.timestamp())//300,value["state"],value.get("pauseReason"),
             calibration.get("stage"),relay.get("state"),relay.get("generation"),
             relay.get("reason"),relay.get("admittedGeneration"),errors,
             json.dumps(recovery,sort_keys=True,separators=(",",":")))
        if key==self.prior:
            return
        try:
            row={"schema":1,"pid":os.getpid(),"session":self.day,"checkedAt":iso(at),"state":value["state"],
                 "reference":"local_uncorrected" if value["state"]=="paused" else "clock_upper",
                 "calibration":calibration,"relay":relay.get("state"),"generation":relay.get("generation"),
                 "relayReason":relay.get("reason"),"admittedGeneration":relay.get("admittedGeneration"),
                 "armErrors":errors,"pauseReason":value.get("pauseReason"),"pauseDetail":value.get("pauseDetail"),"pausePhase":value.get("pausePhase"),"pauseErrno":value.get("pauseErrno"),"nativeError":value.get("nativeError"),"fillEligible":False,
                 "accountRecovery":recovery,
                 "timing":value.get("workerTiming") if value["state"]!="paused" else None}
            with self.path.open("a",encoding="utf-8") as out:
                out.write(json.dumps(row,ensure_ascii=True,separators=(",",":"))+"\n")
                out.flush()
                os.fsync(out.fileno())
            self.prior=key
        except OSError:
            value["historyState"]="WRITE_FAILED"

def quarantine_pending(db,day,at,reason):
    with db:
        db.execute("""UPDATE intents SET status='generation_invalidated',completed=?,book_reason=?
                    WHERE session=? AND status='pending'""",(iso(at),reason,day))


def process_arms(arms,day,clock,at,done,quotes,relay,prior):
    results={}
    for arm,db in arms.items():
        started=time.monotonic()
        error=None
        quarantine=False
        try:
            if arm=="breakout":
                step(db,day,at,allowed_symbols=SYMBOLS,external_feed=True)
            elif arm=="pullback":
                track_visibility(db,day,clock)
                old_cursor=db.execute("SELECT cursor FROM account WHERE session=?",(day,)).fetchone()[0]
                step_arm(db,day,at,allowed_symbols=SYMBOLS,verify_seen=True,clock=clock.upper)
                if db.execute("""SELECT 1 FROM strategy_evaluations e JOIN confirmed_bars b
                              ON e.session=b.session AND e.symbol=b.symbol AND e.bar=b.start
                              WHERE e.session=? AND b.rowid>? AND e.strategy='pullback'
                              AND e.status='ADAPTER_ERROR' LIMIT 1""",(day,old_cursor)).fetchone():
                    raise RuntimeError("new_adapter_failure")
            else:
                step(db,day,at,entry_signals={},allowed_symbols=())
                if not done:
                    # Expire pre-existing orders against prior coverage before
                    # making a new decision from the current verified book.
                    expire_gap_orders(db,day,clock.upper(),prior,relay)
                    if quotes and relay == "active":
                        start_smoke(db,day,quotes,clock.upper())
            arm_intents(db,day,clock.upper())
            if not done:
                if arm != "smoke":
                    expire_gap_orders(db,day,clock.upper(),prior,relay)
                apply_quotes(db,day,quotes,clock.upper(),relay)
        except (OSError,RuntimeError,KeyError,ValueError,sqlite3.Error,subprocess.SubprocessError) as exc:
            if isinstance(exc,RuntimeError) and str(exc).startswith("clock_"):
                raise
            error=type(exc).__name__
            try:
                db.rollback()
                quarantine_pending(db,day,clock.upper(),"strategy_error")
            except sqlite3.Error:
                # open_ledger expires all prior intents before this account may run again.
                quarantine=True
        results[arm]={"error":error,"quarantine":quarantine,"elapsedMs":round((time.monotonic()-started)*1000)}
    return results


def selectable(arms,proof,feed,day,at,generation,calibrated,quotes,active,owner,failures):
    decisions={}
    valid_books=(active and len(quotes)==len(SYMBOLS) and {q["symbol"] for q in quotes}==set(SYMBOLS)
        and all(0<=(at-dt(q["timestamp"])).total_seconds()<=BOOK_MAX_AGE for q in quotes))
    for arm,db in arms.items():
        try:
            status=lane_recovery_row(proof,day,arm)
            if status and status["state"]=="PAUSED":
                rearmed=resume_strategy_lane(proof,db,feed,day,arm,at,generation,calibrated,valid_books,owner)
                failures[arm]="REARMED_NEXT_INPUT_ONLY" if rearmed else "PAUSED_NEW_INPUT_REQUIRED"
                continue
            decisions[arm]=db
        except (KeyError,TypeError,ValueError,RuntimeError,sqlite3.Error,OSError):
            failures[arm]="PAUSED_UNVERIFIED"
    return decisions


def reopen_guard(proof, db, feed, day, arm, at, generation, owner_run):
    # A crash may have precluded the shared PAUSED write. Never reactivate an
    # existing ledger on the strength of a missing or old ACTIVE row.
    prior=lane_recovery_row(proof,day,arm)
    if prior and prior["state"]=="PAUSED":
        skip_lane_history(db,day,at,latest_confirmed_sequence(feed,day,at),"restart_prior_hold")
        return
    pause_strategy_lane(proof,db,feed,day,arm,at,generation,"restart_new_inputs_only",owner_run)


def run(args, snapshot):
    with ExitStack() as stack:
        feed = stack.enter_context(closing(sqlite3.connect(args.feed.resolve().as_uri()+"?mode=ro", uri=True, timeout=4)))
        feed.row_factory = sqlite3.Row
        proof=stack.enter_context(closing(sqlite3.connect(args.output/"quotes.sqlite3",timeout=4)))
        proof.row_factory=sqlite3.Row
        proof.execute("PRAGMA journal_mode=WAL")
        proof.executescript(EVIDENCE_SCHEMA)
        clock=BoundedClock()
        generation=None
        admitted_generation=None
        opens_at = market_clock(args.session, OVERLAP_START)
        ends_at = market_clock(args.session, MARKET_END)
        window = QuoteWindow(proof, opens_at, min(now(), ends_at))
        last_publish=float("-inf")
        refresh=ClockRefresh(clock,stack.enter_context(ThreadPoolExecutor(max_workers=1,thread_name_prefix="paper-clock")))
        arms={}
        timings=EvaluationTimings()
        history=WorkerHistory(args.output,args.session)
        history.note({"state":"paused","pauseReason":"STARTING"},now())
        interrupted=False
        owner_run=uuid4().hex
        terminal_accounts=set()
        phase="startup"
        failures={}
        while True:
            delay_start=time.monotonic()
            try:
                phase="clock"
                refresh.tick(proof)
                lower,upper=clock.limits()
                at=clock.upper()
                if interrupted:
                    for name,db in list(arms.items()):
                        try:
                            quarantine_pending(db,args.session,at,"clock_gap")
                        except sqlite3.Error as error:
                            arms.pop(name).close()
                            failures[name]="LedgerUnavailable"
                            record_account_open_failure(proof,args.session,name,at,"quarantine:"+type(error).__name__)
                    interrupted=False
                for arm in ARMS:
                    if arm in arms:
                        continue
                    retry_state=account_retry_state(proof,args.session,arm,at)
                    if not retry_state["due"]:
                        failures[arm]=("LEDGER_REOPEN_EXHAUSTED" if retry_state["state"]=="RETRY_EXHAUSTED"
                                       else "LEDGER_RETRY_WAIT_OR_INVALID")
                        continue
                    try:
                        existing_ledger=(args.output/(arm+".sqlite3")).exists()
                        pending_db=stack.enter_context(closing(open_ledger(args.output,args.feed,args.session,arm,at)))
                        try:
                            if existing_ledger:
                                # Finished accounts can supply a close assessment but must never be evaluated again.
                                ended=at>=ends_at and pending_db.execute(
                                    "SELECT 1 FROM account WHERE session=? AND status IN ('ended','ended_unresolved')",
                                    (args.session,)).fetchone()
                                if ended:
                                    terminal_accounts.add(arm)
                                else:
                                    reopen_guard(proof,pending_db,feed,args.session,arm,at,args.approved_generation,owner_run)
                            note_account_opened(proof,args.session,arm,at)
                        except BaseException:
                            pending_db.close()
                            raise
                        arms[arm]=pending_db
                        failures.pop(arm,None)
                    except (OSError,ValueError,sqlite3.Error) as error:
                        failures[arm]=type(error).__name__
                        record_account_open_failure(proof,args.session,arm,at,type(error).__name__)
                done=at.strftime("%H%M%S")>=MARKET_END
                phase="relay"
                read_start=time.monotonic()
                relay={"state":"session_closed","books":[]} if done else read_relay(lower,timings.reader_timeout(),upper)
                read_seconds=time.monotonic()-read_start
                timings.inspect(relay)
                at=clock.upper()
                done=done or at.strftime("%H%M%S")>=MARKET_END
                if not done and relay["state"] == "active":
                    relay = approved_relay(relay, args.proof_root, at, args.approved_generation,
                                           admitted_generation=admitted_generation, metadata_at=datetime.now(KST))
                current=relay.get("generation")
                admitted_generation=update_admitted_generation(relay,args.approved_generation,admitted_generation)
                if (generation and current and current!=generation) or relay["state"]=="generation_changed":
                    for db in arms.values():
                        invalidate(db,args.session,at)
                if GENERATION.fullmatch(current or ""):
                    generation=current
                quotes=[] if done else [q for p in relay["books"]
                    if (q:=qualify(p,relay,args.session,at,lower,upper))]
                persist_ticks(proof,quotes)
                phase="strategy"
                allowed=selectable(arms,proof,feed,args.session,at,current,
                    refresh.status()["stage"]=="CALIBRATED",quotes,relay["state"]=="active" and
                    current==admitted_generation,owner_run,failures)
                arm_results=process_arms({k:v for k,v in allowed.items() if k not in terminal_accounts},
                                         args.session,clock,at,done,quotes,relay["state"],window.rows)
                for arm in arms.keys()-allowed.keys():
                    arm_results[arm]={"error":failures[arm],"quarantine":False,"elapsedMs":0}
                for arm,result in arm_results.items():
                    if result["error"]:
                        failures[arm]=result["error"]
                        if arm in allowed:
                            try:
                                pause_strategy_lane(proof,arms[arm],feed,args.session,arm,at,current,result["error"],owner_run)
                            except sqlite3.Error:
                                result["quarantine"]=True
                        if result["quarantine"]:
                            arms.pop(arm).close()
                            record_account_open_failure(proof,args.session,arm,at,"quarantine:"+result["error"])
                    else:
                        failures.pop(arm,None)
                timings.add(relay["state"],current,at,clock.upper(),read_seconds,quotes,arm_results)
                for q in quotes:
                    window.add(q["symbol"], q["timestamp"])
                if delay_start-last_publish>=4 or done or snapshot["value"].get("armErrors",{})!=failures:
                    at = clock.upper()
                    if not done and at >= ends_at:
                        continue
                    last_publish=delay_start
                    total=proof.execute("SELECT COUNT(*) FROM ticks").fetchone()[0]
                    coverage = quote_coverage(proof, opens_at, ends_at) if done else window.coverage(at)
                    minutes = minute_coverage(feed, args.session, SYMBOLS, opened=opens_at, closed=ends_at,
                                              checked_at=min(at, ends_at))
                    try:
                        recorded = record_minute_consumer_read(proof, args.session, minutes)
                        minutes["consumerReadReceiptState"] = "STORED" if recorded is not None else "UNAVAILABLE"
                    except sqlite3.Error as error:
                        minutes["consumerReadReceiptState"] = "WRITE_FAILED"
                        minutes["consumerReadReceiptError"] = type(error).__name__
                    fresh = relay["state"] == "active" and {
                        q["symbol"] for q in quotes if 0 <= (at - dt(q["timestamp"])).total_seconds() <= BOOK_MAX_AGE
                    } == set(SYMBOLS)
                    recovery={arm:account_retry_state(proof,args.session,arm,at) for arm in ARMS}
                    assessment = assess(arms, proof, args.session, at, coverage, minutes, os.getpid(),
                                        closed=done, fresh=fresh,errors=failures,recovery=recovery)
                    snapshot["value"]={
                      "mode":MODE,"session":args.session,"generated":iso(at),"pid":os.getpid(),
                      "assessment":assessment,
                      "armErrors":dict(failures),"workerTiming":timings.summary(),
                      "state":"closed" if done else "running","formalPaperFillsFromThisLane":0,
                      "formalBlockReason":"no_verified_per_symbol_venue_VI_auction_halt_state",
                      "signalSource":SOURCE,"relay":{"state":relay["state"],"generation":current,
                          "reason":relay.get("reason"),"admittedGeneration":admitted_generation,
                          "integratedMarket":EXECUTION_MARKET,"venue":None,"phase":"unknown",
                          "distinctObservations":total,"latestBooks":quotes,"approvedSymbols":list(SYMBOLS),
                          "fresh":fresh,"lastVerifiedBookAt":coverage["lastVerifiedBookAt"],"coverage":coverage},
                      "clock":{"offsetLowerMs":lower,"offsetUpperMs":upper,"reference":HEALTH_URL,
                               "calibration":refresh.status()},
                      "arms":{arm:state_for(db,args.session,arm,assessment["strategies"].get(arm))
                              for arm,db in arms.items() if arm not in failures},
                      "accountRecovery":recovery,
                    }
                    history.note(snapshot["value"],at)
                    phase="assessment.json"
                    publish(args.output/"assessment.json",assessment)
                    if done:
                        phase="close.json"
                        publish(args.output/"close.json",snapshot["value"])
                    phase="live-status.json"
                    publish(args.output/"live-status.json",snapshot["value"])
                    if done:
                        return
            except (OSError, RuntimeError, KeyError, ValueError, sqlite3.Error) as exc:
                interrupted=True
                safe_reason=str(exc) if isinstance(exc,RuntimeError) and re.fullmatch(r"clock_[a-z_]{1,42}",str(exc)) else type(exc).__name__
                fault_time=now()
                target=phase if phase in ("assessment.json","live-status.json","close.json") else None
                safe_detail=write_failure_reason(exc,getattr(exc,"publish_operation","write_or_flush") if target else phase,target)
                value={**snapshot["value"],"session":args.session,"pid":os.getpid(),"clock":{"calibration":refresh.status()},
                       "pauseDetail":safe_detail,"pausePhase":phase,"nativeError":getattr(exc,"winerror",None),
                       "pauseErrno":getattr(exc,"errno",None),
                       "state":"paused","pauseReason":safe_reason,"localUncorrectedAt":iso(now())}
                history.note(value,now())
                snapshot["value"]=value
                for arm,db in list(arms.items()):
                    try:
                        existing=lane_recovery_row(proof,args.session,arm)
                        if not existing or existing["state"]!="PAUSED":
                            pause_strategy_lane(proof,db,feed,args.session,arm,fault_time,generation,safe_detail,owner_run)
                    except (sqlite3.Error,RuntimeError,OSError):
                        # No durable guard means this owner may not evaluate again.
                        return
                try:
                    publish(args.output/"live-status.json",value)
                except OSError:
                    # The worker history already contains the original failure.
                    pass
                time.sleep(1)
            time.sleep(max(0,1.0-(time.monotonic()-delay_start)))

def handler(snapshot):
    class ResearchPage(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.headers.get("Host","") not in {f"127.0.0.1:{PORT}",f"localhost:{PORT}"}:
                self.send_error(400)
                return
            if self.path=="/" and (DIR/"hypothetical_dashboard.html").is_file():
                body=(DIR/"hypothetical_dashboard.html").read_bytes()
                kind="text/html"
            elif self.path in {"/", "/api/status"}:
                body=json.dumps(snapshot["value"],ensure_ascii=False).encode()
                kind="application/json"
            else:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type",kind+"; charset=utf-8")
            self.send_header("Cache-Control","no-store")
            self.send_header("Content-Length",str(len(body)))
            self.send_header("X-Content-Type-Options","nosniff")
            self.send_header("Content-Security-Policy","default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self,*args):
            return

    return ResearchPage

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--feed",type=Path,required=True)
    parser.add_argument("--output",type=Path,required=True)
    parser.add_argument("--session",required=True)
    parser.add_argument("--approved-generation",required=True)
    args=parser.parse_args()
    host=socket.gethostname().upper()
    base=Path(os.environ.get("LOCALAPPDATA", str(Path.home() / "AppData" / "Local")))
    args.proof_root=base/"StockMonitor"/"PaperRelay"
    enabled=os.environ.get("KR_PAPER_MING_WORKER")=="1"
    if (not GENERATION.fullmatch(args.approved_generation) or args.session!=now().date().isoformat()
        or not worker_allowed(host,base,args.session,args.feed,enabled=enabled)
        or not worker_allowed(host,base,args.session,args.output,enabled=enabled,research=True)):
        parser.error("approved paper host, paths, and today's explicit session required")
    if not args.feed.is_file() or args.output.resolve()==args.feed.resolve().parent:
        parser.error("capture file and separate research directory required")
    args.output.mkdir(exist_ok=True)
    snapshot={"value":{"mode":MODE,"session":args.session,"state":"starting",
                       "formalPaperFillsFromThisLane":0,"pid":os.getpid()}}
    with LocalHTTPServer(("127.0.0.1",PORT),handler(snapshot)) as server:
        threading.Thread(target=run,args=(args,snapshot),daemon=True).start()
        server.serve_forever()

if __name__=="__main__":
    main()

"""Stock Newbby pullback research account. The running market database is read-only here."""
import json
import atexit
import math
import queue
import sqlite3
import subprocess
import threading
from datetime import timedelta
from pathlib import Path

from capture import FRESH_SECONDS, MARKET_END, SOURCE, event, iso
from engine import dt, evaluate, init, step

VERSION = "pullback-reclaim-v1"
LABEL = "1분 눌림 후 반등"
SCRIPT = Path(__file__).with_name("newbby.mjs")
VIEWS = """
CREATE TEMP VIEW confirmed_bars AS SELECT rowid AS rowid,* FROM feed.confirmed_bars;
CREATE TEMP VIEW bars AS SELECT * FROM feed.bars;
CREATE TEMP VIEW monitoring AS SELECT * FROM feed.monitoring;
CREATE TEMP VIEW requests AS SELECT * FROM feed.requests;
CREATE TEMP VIEW universe AS SELECT * FROM feed.universe;
"""
SCHEMA = """
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, session TEXT, at TEXT, kind TEXT, detail TEXT);
CREATE TABLE IF NOT EXISTS reviews (
 session TEXT, symbol TEXT, bar TEXT, received TEXT, recorded TEXT, evidence TEXT,
 PRIMARY KEY(session,symbol,bar)
);
"""

def path_for(market_path):
    return market_path.with_name(VERSION + ".sqlite3")

def connect_arm(market_path):
    db = sqlite3.connect(path_for(market_path),timeout=8,uri=True)
    db.row_factory = sqlite3.Row
    db.execute("ATTACH DATABASE ? AS feed",(market_path.resolve().as_uri()+"?mode=ro",))
    db.executescript(VIEWS)
    return db

def initialize(db,day,at,*,strategy="pullback"):
    db.executescript(SCHEMA)
    init(db,day,at,strategy=strategy)
    with db:
        if not db.execute("SELECT 1 FROM events WHERE session=? AND kind='arm_started'",(day,)).fetchone():
            event(db,day,"arm_started",VERSION if strategy == "pullback" else strategy,at)


def _reviews(db,day,rows,received,values):
    with db:
        for item in rows:
            value=values.get(item["seq"],{"version":VERSION,"passed":False,"reason":"adapter_unavailable"})
            db.execute("""INSERT INTO reviews(session,symbol,bar,received,recorded,evidence) VALUES (?,?,?,?,?,?)
                ON CONFLICT(session,symbol,bar) DO UPDATE SET received=excluded.received,
                recorded=excluded.recorded,evidence=excluded.evidence""",
                (day,item["symbol"],item["bar"]["start"],item["bar"]["received"],
                 iso(received),json.dumps(value,ensure_ascii=False)))


class AdapterWorkerError(RuntimeError):
    """Fatal child/protocol error. The current batch must never be replayed."""


_REVIEW_FIELDS = frozenset({
    "seq", "version", "lowVersion", "indicatorVersion", "basisTime", "knownAt",
    "phase", "atr", "sma20", "rsi", "passed", "reason",
})
_REVIEW_OPTIONAL = frozenset({
    "modelKnownBar", "support", "reclaim", "cutoff", "volumeRatio",
    "deskKnownBy", "cutoffDeskKnownBy",
})
_REVIEW_REASONS = frozenset({
    "warming_up", "low_unconfirmed", "pullback_not_recent", "reclaim_wait",
    "price_chasing", "liquidity_wait", "pullback_reclaim",
})
_WORKER_PROTOCOL = "pullback-review-worker-v1"
_MAX_BATCH = 25
_MAX_LINE_BYTES = 1024 * 1024
_WORKER_TIMEOUT_SECONDS = 2.5
_MAX_PROCESS_STARTS = 2


def _finite_or_none(value):
    return value is None or (type(value) in (int, float) and math.isfinite(value))


class _NodeReviewWorker:
    """Single persistent child with ordered protocol and one bounded restart."""

    def __init__(self, script, *, timeout=_WORKER_TIMEOUT_SECONDS, startup_timeout=5.0):
        self.script = Path(script)
        self.timeout = timeout
        self.startup_timeout = startup_timeout
        self.lock = threading.Lock()
        self.process = None
        self.messages = None
        self.reader = None
        self.request_id = 0
        self.start_attempts = 0
        self.seen_sequences = set()
        self.closed = False

    @property
    def pid(self):
        return self.process.pid if self.process is not None else None

    def _read_stdout(self, process, messages):
        try:
            for line in process.stdout:
                messages.put(line)
        finally:
            messages.put(None)

    def _line(self, timeout=None):
        if self.messages is None:
            raise AdapterWorkerError("worker_not_started")
        try:
            line = self.messages.get(timeout=self.startup_timeout if timeout is None else timeout)
        except queue.Empty as exc:
            raise AdapterWorkerError("worker_timeout") from exc
        if line is None:
            raise AdapterWorkerError("worker_exited")
        if len(line.encode("utf-8")) > _MAX_LINE_BYTES:
            raise AdapterWorkerError("worker_output_oversize")
        try:
            return json.loads(line)
        except (TypeError, json.JSONDecodeError) as exc:
            raise AdapterWorkerError("worker_output_invalid_json") from exc

    def _write_line(self, message):
        process = self.process
        if process is None or process.poll() is not None or process.stdin is None:
            raise AdapterWorkerError("worker_not_alive")
        encoded = json.dumps(message, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        if len(encoded.encode("utf-8")) > _MAX_LINE_BYTES:
            raise AdapterWorkerError("worker_input_oversize")
        failures = []

        def write_message():
            try:
                process.stdin.write(encoded + "\n")
                process.stdin.flush()
            except BaseException as exc:  # pass the writer failure back to the owner thread
                failures.append(exc)

        writer = threading.Thread(target=write_message, name="pullback-node-writer", daemon=True)
        writer.start()
        writer.join(self.timeout)
        if writer.is_alive():
            raise AdapterWorkerError("worker_write_timeout")
        if failures:
            raise AdapterWorkerError("worker_write_failed") from failures[0]

    def _retire(self):
        process = self.process
        reader = self.reader
        self.process = None
        self.messages = None
        self.reader = None
        if process is None:
            return
        try:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=0.25)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=0.25)
        except (OSError, subprocess.SubprocessError):
            try:
                process.kill()
            except OSError:
                pass
        for stream in (process.stdin, process.stdout):
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass
        if reader is not None and reader.is_alive():
            reader.join(timeout=0.25)

    def _start(self):
        if self.closed:
            raise AdapterWorkerError("worker_closed")
        if self.start_attempts >= _MAX_PROCESS_STARTS:
            raise AdapterWorkerError("worker_restart_budget_exhausted")
        self.start_attempts += 1
        try:
            process = subprocess.Popen(
                ["node", str(self.script), "--worker"],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
                encoding="utf-8",
                bufsize=1,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except OSError as exc:
            raise AdapterWorkerError("worker_start_failed") from exc
        self.process = process
        self.messages = queue.Queue()
        self.reader = threading.Thread(
            target=self._read_stdout,
            args=(process, self.messages),
            name="pullback-node-reader",
            daemon=True,
        )
        self.reader.start()
        try:
            ready = self._line(timeout=self.startup_timeout)
            if ready != {"type": "ready", "protocol": _WORKER_PROTOCOL}:
                raise AdapterWorkerError("worker_ready_mismatch")
        except AdapterWorkerError:
            self._retire()
            raise

    def _ensure_started(self):
        if self.closed:
            raise AdapterWorkerError("worker_closed")
        if self.process is not None and self.process.poll() is None:
            return
        if self.process is not None:
            self._retire()
        self._start()

    @staticmethod
    def _validate_inputs(inputs):
        if not isinstance(inputs, list) or not 1 <= len(inputs) <= _MAX_BATCH:
            raise AdapterWorkerError("input_batch_invalid")
        sequences = []
        for item in inputs:
            if not isinstance(item, dict) or set(item) != {
                "seq", "symbol", "bar", "history", "verifyDeskSeen"
            }:
                raise AdapterWorkerError("input_schema_invalid")
            seq = item["seq"]
            if type(seq) is not int or seq < 0:
                raise AdapterWorkerError("input_sequence_invalid")
            if not isinstance(item["symbol"], str) or len(item["symbol"]) != 6:
                raise AdapterWorkerError("input_symbol_invalid")
            if not isinstance(item["bar"], dict) or not isinstance(item["history"], list):
                raise AdapterWorkerError("input_bar_or_history_invalid")
            if len(item["history"]) > 48 or not isinstance(item["verifyDeskSeen"], bool):
                raise AdapterWorkerError("input_history_or_mode_invalid")
            sequences.append(seq)
        if len(set(sequences)) != len(sequences):
            raise AdapterWorkerError("input_duplicate_sequence")
        return sequences

    @staticmethod
    def _validate_review(row, expected_seq):
        if not isinstance(row, dict):
            raise AdapterWorkerError("review_row_invalid")
        keys = set(row)
        if not _REVIEW_FIELDS <= keys or keys - _REVIEW_FIELDS - _REVIEW_OPTIONAL:
            raise AdapterWorkerError("review_schema_invalid")
        if type(row.get("seq")) is not int or row["seq"] != expected_seq:
            raise AdapterWorkerError("review_sequence_mismatch")
        if row.get("version") != VERSION or row.get("lowVersion") != "low-entry-v1" or \
                row.get("indicatorVersion") != "technical-v3":
            raise AdapterWorkerError("review_version_mismatch")
        if type(row.get("passed")) is not bool or row.get("reason") not in _REVIEW_REASONS:
            raise AdapterWorkerError("review_decision_schema_invalid")
        if row["passed"] != (row["reason"] == "pullback_reclaim"):
            raise AdapterWorkerError("review_decision_mismatch")
        for name in ("basisTime", "knownAt", "phase"):
            if row.get(name) is not None and not isinstance(row[name], str):
                raise AdapterWorkerError("review_text_field_invalid")
        for name in ("atr", "sma20", "rsi"):
            if not _finite_or_none(row.get(name)):
                raise AdapterWorkerError("review_indicator_invalid")
        for name in ("modelKnownBar", "cutoff", "deskKnownBy", "cutoffDeskKnownBy"):
            if name in row and row[name] is not None and not isinstance(row[name], str):
                raise AdapterWorkerError("review_evidence_time_invalid")
        for name in ("support", "reclaim", "volumeRatio"):
            if name in row and not _finite_or_none(row[name]):
                raise AdapterWorkerError("review_evidence_number_invalid")
        return row

    def review(self, inputs):
        sequences = self._validate_inputs(inputs)
        try:
            json.dumps(inputs, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        except (TypeError, ValueError) as exc:
            raise AdapterWorkerError("input_json_invalid") from exc
        with self.lock:
            if any(seq in self.seen_sequences for seq in sequences):
                raise AdapterWorkerError("input_replay")
            # Reserve sequence IDs before any child I/O. A failure cannot make
            # this Python process replay a batch on its restart.
            self.seen_sequences.update(sequences)
            try:
                self._ensure_started()
                self.request_id += 1
                request_id = self.request_id
                self._write_line({"type": "review_batch", "request_id": request_id, "items": inputs})
                response = self._line(timeout=self.timeout)
                if not isinstance(response, dict) or set(response) != {
                    "type", "request_id", "results"
                }:
                    raise AdapterWorkerError("worker_response_envelope_invalid")
                if response.get("type") != "result" or type(response.get("request_id")) is not int or \
                        response["request_id"] != request_id:
                    raise AdapterWorkerError("worker_response_id_mismatch")
                results = response.get("results")
                if not isinstance(results, list) or len(results) != len(sequences):
                    raise AdapterWorkerError("worker_response_count_mismatch")
                response_sequences = [row.get("seq") if isinstance(row, dict) else None for row in results]
                if response_sequences != sequences:
                    raise AdapterWorkerError("worker_response_order_mismatch")
                output = {}
                for row, expected_seq in zip(results, sequences):
                    self._validate_review(row, expected_seq)
                    if expected_seq in output:
                        raise AdapterWorkerError("worker_duplicate_sequence")
                    output[expected_seq] = row
                if list(output) != sequences:
                    raise AdapterWorkerError("worker_response_order_mismatch")
                return output
            except AdapterWorkerError:
                self._retire()
                raise
            except (OSError, ValueError, TypeError, subprocess.SubprocessError) as exc:
                self._retire()
                raise AdapterWorkerError("worker_protocol_failure") from exc

    def close(self):
        with self.lock:
            if self.closed:
                return
            self.closed = True
            process = self.process
            if process is None:
                return
            if process.poll() is None:
                try:
                    self._write_line({"type": "shutdown"})
                    stopped = self._line(timeout=self.timeout)
                    if stopped != {"type": "stopped", "protocol": _WORKER_PROTOCOL}:
                        raise AdapterWorkerError("worker_shutdown_mismatch")
                    if process.stdin is not None:
                        process.stdin.close()
                    process.wait(timeout=self.timeout)
                except (AdapterWorkerError, OSError, subprocess.SubprocessError):
                    pass
            self._retire()


_adapter_worker = _NodeReviewWorker(SCRIPT)
atexit.register(_adapter_worker.close)


def close_adapter_worker():
    """Deterministically stop the process-local Node worker."""
    _adapter_worker.close()


def _adapter(inputs):
    return _adapter_worker.review(inputs)

def evaluation_input(db,day,row,*,verify_seen=False):
    history = db.execute("""SELECT start,end,received,open,high,low,close,volume FROM confirmed_bars
                            WHERE session=? AND symbol=? AND start<? AND received<? AND source=?
                            ORDER BY start DESC LIMIT 48""",
                         (day,row["symbol"],row["start"],row["received"],SOURCE)).fetchall()
    contiguous = []
    following = dt(row["start"])
    for prior in history:
        if following-dt(prior["start"]) != timedelta(minutes=1):
            break
        contiguous.append(dict(prior))
        following = dt(prior["start"])
    if verify_seen and contiguous:
        observed = dict(db.execute("""SELECT bar, seen_upper FROM confirmed_visibility
            WHERE session=? AND symbol=? AND bar>=? AND bar<?""",
            (day,row["symbol"],contiguous[-1]["start"],row["start"])).fetchall())
        for preceding in contiguous:
            preceding["deskKnownBy"] = observed.get(preceding["start"])
    return {"seq":row["seq"],"symbol":row["symbol"],"bar":dict(row),
            "history":contiguous[::-1],"verifyDeskSeen":verify_seen}

def step_arm(db,day,at,*,allowed_symbols=None,verify_seen=False,clock=None):
    current = clock or (lambda: at)
    account = db.execute("SELECT started,cursor,status FROM account WHERE session=?",(day,)).fetchone()
    if account["status"].startswith("ended"):
        return
    rows = []
    if at.strftime("%H%M%S") < MARKET_END:
        rows = db.execute("""SELECT rowid AS seq,* FROM confirmed_bars WHERE session=? AND rowid>?
                    AND received<=? ORDER BY rowid LIMIT 25""",
                    (day,account["cursor"],iso(at))).fetchall()
    inputs, results, attempts = [], {}, {}
    for row in rows:
        age = (at-dt(row["end"])).total_seconds()
        if row["source"] != SOURCE or age < 0 or age > FRESH_SECONDS:
            continue
        prior = db.execute("""SELECT status,attempts FROM strategy_evaluations
            WHERE session=? AND symbol=? AND bar=? AND strategy='pullback'""",
            (day,row["symbol"],row["start"])).fetchone()
        old_errors = prior["attempts"] if prior and prior["status"] == "ADAPTER_ERROR" else 0
        if old_errors >= 2:
            results[row["seq"]] = {"version":VERSION,"passed":False,"reason":"adapter_unavailable"}
            attempts[row["seq"]] = 0
        else:
            inputs.append((evaluation_input(db,day,row,verify_seen=verify_seen),old_errors))
    if inputs:
        adapter_inputs = [item[0] for item in inputs]
        calls = {item["seq"]:1 for item in adapter_inputs}
        failed = None
        first_error = None
        try:
            results.update(_adapter(adapter_inputs))
        except (OSError,ValueError,KeyError,subprocess.SubprocessError,AdapterWorkerError) as error:
            failed = error
            first_error = error
            retried_at = current()
            retry_inputs = [] if isinstance(error,AdapterWorkerError) else [
                item for item, old in inputs if old == 0 and
                0 <= (retried_at-dt(item["bar"]["end"])).total_seconds() <= FRESH_SECONDS
                and retried_at.strftime("%H%M%S") < MARKET_END
            ]
            if retry_inputs:
                for item in retry_inputs:
                    calls[item["seq"]] += 1
                try:
                    results.update(_adapter(retry_inputs))
                    failed = None
                    with db:
                        for item in retry_inputs:
                            evaluate(db,day,item["symbol"],item["bar"]["start"],"pullback","ADAPTER_ERROR",retried_at,
                                     type(first_error).__name__,attempts=0)
                except (OSError,ValueError,KeyError,subprocess.SubprocessError,AdapterWorkerError) as error:
                    failed = error
            if failed is not None:
                with db:
                    if not db.execute("""SELECT 1 FROM events WHERE session=? AND kind='adapter_error'
                                          AND detail=? LIMIT 1""",(day,type(failed).__name__)).fetchone():
                        event(db,day,"adapter_error",type(failed).__name__,at)
        for item, old in inputs:
            seq = item["seq"]
            attempts[seq] = calls[seq]
            if seq not in results:
                results[seq] = {"version":VERSION,"passed":False,"reason":"adapter_unavailable"}
            elif old and results[seq].get("reason") != "adapter_unavailable":
                evaluate(db,day,item["symbol"],item["bar"]["start"],"pullback","ADAPTER_ERROR",current(),
                         "prior_adapter_error",attempts=0)
        _reviews(db,day,adapter_inputs,current(),results)
    decision_at = current()
    step(db,day,decision_at,entry_signals=results,allowed_symbols=allowed_symbols,strategy="pullback",
         evaluation_attempts=attempts,through_seq=rows[-1]["seq"] if rows else account["cursor"])


def latest_reviews(db,day):
    rows = db.execute("""SELECT r.* FROM reviews r JOIN
          (SELECT symbol,MAX(bar) AS bar FROM reviews WHERE session=? GROUP BY symbol) last
          ON last.symbol=r.symbol AND last.bar=r.bar WHERE r.session=? ORDER BY r.symbol""",(day,day))
    return [{**dict(row),"evidence":json.loads(row["evidence"])} for row in rows]

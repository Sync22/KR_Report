"""Read-only analysis of existing R9 confirmed bars; no paper account is opened."""
from __future__ import annotations

from contextlib import closing
from datetime import datetime, timedelta
from pathlib import Path
import math
import sqlite3
from typing import Any

from capture import FRESH_SECONDS, KST, MARKET_START, MARKET_END, MING_SYMBOLS, SOURCE, iso, minute_coverage, poll_readback, now as capture_now
from engine import CUTOFF, LOOKBACK, breakout

TABLES = {"confirmed_bars", "requests", "universe", "monitoring", "events"}
from session_clocks import REGULAR_OPEN, REGULAR_CLOSE
MAX_AGE_SECONDS = 155
WATCHLIST_MAX_AGE_SECONDS = 330  # Turnover cadence plus 30s observation jitter.


def _time(value: Any) -> datetime:
    if not isinstance(value, str):
        raise ValueError("TIMESTAMP_MISSING")
    result = datetime.fromisoformat(value)
    if result.utcoffset() is None:
        raise ValueError("TIMESTAMP_ZONE_MISSING")
    return result.astimezone(KST)


def _percentile(values: list[float], percentile: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    index = max(0, math.ceil(percentile * len(ordered)) - 1)
    return float(ordered[index])


def _empty(reason: str, day: str | None, checked: datetime) -> dict[str, Any]:
    return {
        "schemaVersion": 1, "kind": "R9_SAVED_MINUTE_BREAKOUT_OBSERVATION",
        "cohort": "NAVER_PAY_SECURITIES/KRX/regular", "session": day,
        "checkedAt": checked.isoformat(timespec="milliseconds"), "overallState": "INPUT_MISSING",
        "reason": reason, "source": SOURCE, "approvedSymbols": list(MING_SYMBOLS),
        "bySymbol": {},
        "coverage": {"state": "unverified", "expectedBarsPerSymbol": 0,
                     "observedSymbols": 0, "bySymbol": {}},
        "timing": {"receiveLagSampleCount": 0, "receiveLagSecondsP50": None,
                   "receiveLagSecondsP95": None, "analysisBarAgeP95Seconds": None,
                   "recommendedRecheckMs": 5000},
        "captureHeartbeat": {"state": "unverified", "at": None, "ageSeconds": None},
        "signalMode": "OBSERVATION_ONLY", "signalInputCoverage": "unavailable",
        "providerCalls": 0, "persistentPaperOrders": 0, "simulatedFills": None,
        "formalABEligible": False, "fillEligible": False,
    }


PROVISIONAL_RECEIPT_SCHEMA = """CREATE TABLE IF NOT EXISTS receipts (
 session TEXT NOT NULL, symbol TEXT NOT NULL, bar_end TEXT NOT NULL,
 request_id INTEGER NOT NULL, received_at TEXT NOT NULL, commit_completed_at TEXT NOT NULL,
 consumer_read_started_at TEXT NOT NULL, consumer_read_completed_at TEXT NOT NULL,
 e45_consumer_ready INTEGER NOT NULL CHECK(e45_consumer_ready IN (0,1)),
 fill_eligible INTEGER NOT NULL DEFAULT 0 CHECK(fill_eligible=0),
 formal_ab_eligible INTEGER NOT NULL DEFAULT 0 CHECK(formal_ab_eligible=0),
 PRIMARY KEY(session,symbol,bar_end)
) WITHOUT ROWID"""


def record_provisional_observation(feed_path: Path, receipt_path: Path, day: str, checked: datetime):
    """Independent local receipt reader; never calls providers or grants fills."""
    result={"state":"SOURCE_UNAVAILABLE","stored":0,"observed":0,"timely":0,"rejected":0,"conflicts":0,
            "providerCalls":0,"fillEligible":False,"formalABEligible":False}
    if not MING_SYMBOLS: return result | {"state":"PUBLIC_UNARMED_WATCHLIST"}
    if not isinstance(checked,datetime) or checked.utcoffset() is None:
        return result | {"state":"CLOCK_UNVERIFIED"}
    checked=checked.astimezone(KST)
    opening=checked.replace(hour=int(MARKET_START[:2]),minute=int(MARKET_START[2:4]),second=0,microsecond=0)
    cutoff=checked.replace(hour=int(MARKET_END[:2]),minute=int(MARKET_END[2:4]),second=0,microsecond=0)
    if checked.date().isoformat()!=day or not opening<=checked<=cutoff+timedelta(seconds=45):
        return result | {"state":"OUTSIDE_SESSION"}
    feed_path,receipt_path=Path(feed_path),Path(receipt_path)
    try:
        info=feed_path.stat()
        if (not feed_path.is_file() or getattr(info,"st_file_attributes",0)&0x400 or
                feed_path.resolve()==receipt_path.resolve() or receipt_path.is_symlink() or
                (receipt_path.exists() and feed_path.samefile(receipt_path))):
            return result
        read_started=capture_now()
        if read_started.date().isoformat()!=day or read_started<checked:
            return result | {"state":"CLOCK_UNVERIFIED"}
        with closing(sqlite3.connect(feed_path.resolve().as_uri()+"?mode=ro",uri=True,timeout=.5)) as db:
            db.row_factory=sqlite3.Row
            db.execute("PRAGMA query_only=1")
            tables={r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if "minute_poll_observations" not in tables:
                return result | {"state":"POLL_EVIDENCE_MISSING"}
            coverage={"session":day,"bySymbol":{s:{} for s in MING_SYMBOLS}}
            poll_readback(db,coverage,opening,min(checked,cutoff),read_started)
    except (OSError,sqlite3.Error,ValueError,TypeError,OverflowError,KeyError,IndexError):
        return result | {"state":"SOURCE_READ_UNAVAILABLE"}
    items=[]
    for symbol,detail in coverage["bySymbol"].items():
        proof=detail.get("pollEvidence",{})
        ready={v["barEnd"] for v in proof.get("e45EligibleKeys",[])}
        result["rejected"]+=len(proof.get("rejectedReadIds",[]))
        for v in proof.get("recentReads",[]):
            items.append((day,symbol,v["barEnd"],v["requestId"],v["receivedAt"],v["commitCompletedAt"],
                          coverage["consumerReadStartedAt"],coverage["consumerReadCompletedAt"],
                          int(v["barEnd"] in ready)))
    result["observed"]=len(items)
    result["timely"]=sum(v[-1] for v in items)
    if not items:
        return result | {"state":coverage["pollEvidenceState"]}
    try:
        # Dedicated local receipt DB, not the source DB or paper ledger.
        with closing(sqlite3.connect(receipt_path,timeout=.5)) as out:
            out.execute("PRAGMA synchronous=FULL")
            with out:
                out.execute(PROVISIONAL_RECEIPT_SCHEMA)
                before=out.total_changes
                for item in items:
                    previous=out.execute("""SELECT request_id,received_at,commit_completed_at FROM receipts
                        WHERE session=? AND symbol=? AND bar_end=?""",item[:3]).fetchone()
                    if previous is not None:
                        if tuple(previous)!=item[3:6]:
                            result["conflicts"]+=1
                        # Preserve the first independent read, not the latest.
                        continue
                    out.execute("""INSERT INTO receipts
                        (session,symbol,bar_end,request_id,received_at,commit_completed_at,
                         consumer_read_started_at,consumer_read_completed_at,e45_consumer_ready)
                        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(session,symbol,bar_end) DO NOTHING""",item)
                stored=out.total_changes-before
        result["stored"]=stored
    except (OSError,sqlite3.Error):
        return result | {"state":"RECEIPT_IO_UNAVAILABLE"}
    return result | {"state":"RECEIPT_CONFLICT" if result["conflicts"] else "AVAILABLE"}


def run_provisional_observer(feed_path: Path, receipt_path: Path, day: str, cutoff: datetime, stop):
    """Bounded supervisor-side local loop, independent of signed WS admission."""
    previous=None
    last_report=None
    while not stop.is_set():
        checked=capture_now()
        if checked.date().isoformat()!=day or checked>cutoff+timedelta(seconds=45):
            break
        try:
            result=record_provisional_observation(feed_path,receipt_path,day,checked)
            if result["state"]!=previous or last_report is None or checked-last_report>=timedelta(seconds=60):
                print("PROVISIONAL_E45",checked.isoformat(),result,flush=True)
                previous,last_report=result["state"],checked
        except Exception as exc:
            # This thread is diagnostic only: never stop, restart or gate a lane.
            if previous!="OBSERVER_ERROR":
                print("PROVISIONAL_E45 OBSERVER_ERROR",type(exc).__name__,flush=True)
            previous="OBSERVER_ERROR"
        stop.wait(2)


def observe_saved(feed_path: Path, session: dict[str, Any],
                  at: datetime | None = None) -> dict[str, Any]:
    """Analyze saved confirmed bars with R9's existing pure breakout rule."""
    checked_arg = at or capture_now()
    if not isinstance(checked_arg, datetime) or checked_arg.utcoffset() is None:
        raise ValueError("CLOCK_MUST_HAVE_ZONE")
    checked = checked_arg.astimezone(KST)
    day = checked.date().isoformat()
    if not MING_SYMBOLS: return _empty("PUBLIC_UNARMED_WATCHLIST", day, checked)
    try:
        opened, closed = _time(session.get("open_at")), _time(session.get("close_at"))
    except (AttributeError, TypeError, ValueError):
        return _empty("CALENDAR_UNVERIFIED", day, checked)
    if (session.get("date") != day or opened.strftime("%H%M%S") != REGULAR_OPEN or
            closed.strftime("%H%M%S") != REGULAR_CLOSE or not opened <= checked < closed):
        return _empty("OUTSIDE_APPROVED_SESSION", day, checked)
    path = Path(feed_path)
    try:
        info = path.stat()
        if not path.is_file() or getattr(info, "st_file_attributes", 0) & 0x400 or info.st_size <= 0:
            return _empty("SOURCE_FILE_UNAVAILABLE", day, checked)
    except OSError:
        return _empty("SOURCE_FILE_UNAVAILABLE", day, checked)

    source_db = snapshot = None
    try:
        source_db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.5)
        source_db.execute("PRAGMA query_only=ON")
        snapshot = sqlite3.connect(":memory:")
        source_db.backup(snapshot)
        snapshot.row_factory = sqlite3.Row
    except (sqlite3.Error, OSError) as exc:
        if snapshot is not None:
            snapshot.close()
        return {**_empty("SOURCE_BUSY_OR_UNAVAILABLE", day, checked), "error": type(exc).__name__}
    finally:
        if source_db is not None:
            source_db.close()
    db = snapshot
    try:
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if not TABLES.issubset(tables):
            return _empty("SOURCE_SCHEMA_UNVERIFIED", day, checked)
        failures = dict(db.execute(
            "SELECT status,COUNT(*) FROM requests WHERE session=? AND status IN ('401','403','429') GROUP BY status",
            (day,),
        ))
        if failures:
            return {**_empty("SOURCE_HELD", day, checked), "failureCounts": failures}
        monitoring = db.execute(
            "SELECT status,heartbeat FROM monitoring WHERE session=?", (day,)
        ).fetchone()
        if monitoring is None:
            return _empty("CAPTURE_HEARTBEAT_MISSING", day, checked)
        heartbeat_age = (checked - _time(monitoring["heartbeat"])).total_seconds()
        heartbeat = {"state": "fresh_running" if monitoring["status"] == "running"
                     and 0 <= heartbeat_age <= 150 else "stale_or_stopped",
                     "at": monitoring["heartbeat"], "ageSeconds": heartbeat_age}
        if monitoring["status"] != "running" or not 0 <= heartbeat_age <= 150:
            return {**_empty("CAPTURE_HEARTBEAT_STALE", day, checked),
                    "captureHeartbeat": heartbeat, "captureHeartbeatAgeSeconds": heartbeat_age}
        watch = db.execute("""SELECT u.symbol,u.name,u.board,u.cumulative_value,u.observed,u.source_at,
                  r.symbol AS request_symbol,r.kind AS request_kind,r.requested,r.received,r.status
            FROM universe u LEFT JOIN requests r ON r.id=u.request_id AND r.session=u.session
            WHERE u.session=? AND u.source_at IS NOT NULL AND u.observed=(
              SELECT MAX(observed) FROM universe WHERE session=? AND source_at IS NOT NULL AND observed<=?)
            ORDER BY u.rank""", (day, day, checked.isoformat(timespec="milliseconds"))).fetchall()
        watch_at = _time(watch[0]["observed"]) if watch else None
        watch_age = (checked - watch_at).total_seconds() if watch_at else None
        if not watch or watch_age is None or not 0 <= watch_age <= WATCHLIST_MAX_AGE_SECONDS:
            return {**_empty("WATCHLIST_MISSING_OR_STALE", day, checked),
                    "captureHeartbeat": heartbeat, "watchlistAgeSeconds": watch_age}
        known = set(MING_SYMBOLS)
        by_watch = {}
        rejected = {}
        outside = set()
        for row in watch:
            symbol = row["symbol"]
            if symbol not in known:
                outside.add(symbol)
                continue
            if symbol in by_watch or symbol in rejected:
                rejected[symbol] = "WATCHLIST_DUPLICATE"
                by_watch.pop(symbol, None)
                continue
            if (row["board"] not in ("KOSPI", "KOSDAQ") or type(row["cumulative_value"]) is not int
                    or row["cumulative_value"] <= 0):
                rejected[symbol] = "WATCHLIST_SHAPE_UNVERIFIED"
                continue
            try:
                request_at, received, source_at = _time(row["requested"]), _time(row["received"]), _time(row["source_at"])
                valid = (row["request_symbol"] == symbol and row["request_kind"] == "turnover" and
                         row["status"] == "200" and request_at <= received <= checked and
                         0 <= (received-source_at).total_seconds() <= 90 and source_at.date().isoformat() == day)
            except (TypeError, ValueError):
                valid = False
            if not valid:
                rejected[symbol] = "WATCHLIST_REQUEST_UNVERIFIED"
                continue
            by_watch[symbol] = row
        watch_symbols = set(by_watch)
        if not watch_symbols:
            return {**_empty("NO_VERIFIED_APPROVED_WATCH_MEMBERS", day, checked),
                    "captureHeartbeat": heartbeat, "watchlistAgeSeconds": watch_age,
                    "watchlistRejected": rejected, "outsideApprovedCount": len(outside)}

        overlap = opened + timedelta(minutes=1)
        coverage = minute_coverage(
            db, day, MING_SYMBOLS, opened=overlap,
            closed=closed.replace(hour=15, minute=20, second=0, microsecond=0), checked_at=checked,
        )
        revisions = {row[0] for row in db.execute(
            "SELECT detail FROM events WHERE session=? AND kind='confirmed_revision'", (day,)
        )}
        per_symbol: dict[str, dict[str, Any]] = {}
        lags: list[float] = []
        ages: list[float] = []
        eligible = signals = 0
        for symbol in MING_SYMBOLS:
            cov = coverage["bySymbol"][symbol]
            common = {"coverageState": cov["state"], "confirmedBars": cov["count"],
                      "missingBars": cov["missingBars"], "invalidBars": cov["invalidBars"],
                      "requestCount": cov["requestCount"], "failedRequests": cov["failedRequests"],
                      "coverageLastConfirmedAt": cov["lastConfirmedAt"],
                      "coverageLatestBarAgeSeconds": cov["latestBarAgeSeconds"]}
            if symbol in rejected:
                per_symbol[symbol] = {"state": "INPUT_INVALID", "reason": rejected[symbol], **common}
                continue
            if symbol not in watch_symbols:
                per_symbol[symbol] = {"state": "FILTERED_OUTSIDE_WATCH",
                                      "reason": "NOT_IN_SAVED_WATCHLIST", **common}
                continue
            rows = db.execute("""SELECT b.start,b.end,b.received,b.published_clock,b.lag,b.open,b.high,b.low,b.close,
                     b.volume,b.cumulative_volume,b.source,b.request_id,
                     r.symbol AS request_symbol,r.kind AS request_kind,r.requested AS request_requested,
                     r.received AS request_received,r.status AS request_status
                FROM confirmed_bars b LEFT JOIN requests r ON r.id=b.request_id AND r.session=b.session
                WHERE b.session=? AND b.symbol=? AND b.start<? AND b.received<=?
                ORDER BY b.start DESC LIMIT ?""", (
                    day, symbol, checked.isoformat(timespec="milliseconds"),
                    checked.isoformat(timespec="milliseconds"), LOOKBACK + 1,
                )).fetchall()
            rows = list(reversed(rows))
            if len(rows) < LOOKBACK + 1:
                per_symbol[symbol] = {"state": "WARMUP", "reason": "TWENTY_ONE_CONFIRMED_BARS_REQUIRED",
                                      "historyBars": len(rows), **common}
                continue
            bars, bar_lags = [], []
            reason = None
            for row in rows:
                try:
                    start, end, received, provider, requested, request_received = [
                        _time(row[key]) for key in ("start", "end", "received", "published_clock",
                                                    "request_requested", "request_received")
                    ]
                    values = [row[key] for key in ("open", "high", "low", "close", "volume", "cumulative_volume")]
                    lag = row["lag"]
                    valid = (
                        row["source"] == SOURCE and row["request_symbol"] == symbol and
                        row["request_kind"] == "minute" and row["request_status"] == "200" and
                        requested <= request_received == received <= checked and
                        end == start + timedelta(minutes=1) and start.second == 0 and
                        start.date().isoformat() == day and opened < start < closed and
                        end <= received and provider >= end + timedelta(minutes=1) and
                        provider <= received + timedelta(seconds=2) and
                        type(lag) in (int, float) and 0 <= lag <= FRESH_SECONDS and
                        abs(lag - (received-end).total_seconds()) < 0.001 and
                        all(type(x) is int and 0 < x <= 10**12 for x in values) and
                        values[2] <= min(values[0], values[3]) <= max(values[0], values[3]) <= values[1] and
                        f"{symbol} {iso(start)}" not in revisions
                    )
                    if not valid:
                        raise ValueError("BAR_REQUEST_OR_CONTENT_INVALID")
                    bars.append({"start": row["start"], "end": row["end"], "received": row["received"],
                                 "open": values[0], "high": values[1], "low": values[2],
                                 "close": values[3], "volume": values[4],
                                 "cumulative_volume": values[5], "source": SOURCE})
                    bar_lags.append(float(lag))
                except (TypeError, ValueError, KeyError, OverflowError) as exc:
                    reason = str(exc) if str(exc).isupper() else "BAR_EVIDENCE_INVALID"
                    break
            if reason:
                per_symbol[symbol] = {"state": "INPUT_INVALID", "reason": reason,
                                      "historyBars": len(rows), **common}
                continue
            starts = [_time(row["start"]) for row in bars]
            if any(right-left != timedelta(minutes=1) for left, right in zip(starts, starts[1:])):
                per_symbol[symbol] = {"state": "INPUT_GAP", "reason": "TWENTY_ONE_MINUTES_NOT_CONTIGUOUS",
                                      "historyBars": len(rows), **common}
                continue
            latest = bars[-1]
            age = (checked - _time(latest["end"])).total_seconds()
            if not 0 <= age <= MAX_AGE_SECONDS:
                per_symbol[symbol] = {"state": "STALE_BAR", "reason": "LATEST_CONFIRMED_BAR_STALE",
                                      "latestBarEnd": latest["end"], "barAgeSeconds": age, **common}
                continue
            eligible += 1
            ages.append(age)
            lags.extend(bar_lags[-21:])
            if checked.strftime("%H%M%S") >= CUTOFF:
                per_symbol[symbol] = {"state": "FILTERED_TIME", "reason": "BREAKOUT_ENTRY_WINDOW_CLOSED",
                                      "latestBarEnd": latest["end"], **common}
                continue
            matched = breakout(list(reversed(bars[:-1])), latest)
            signals += int(matched)
            per_symbol[symbol] = {"state": "SIGNAL" if matched else "NO_SIGNAL",
                                  "reason": "BREAKOUT_RULE_MATCH" if matched else "BREAKOUT_RULE_NOT_MET",
                                  "historyBars": len(bars)-1, "latestBarEnd": latest["end"],
                                  "barReceivedAt": latest["received"], "barAgeSeconds": age,
                                  "receiveLagSeconds": bar_lags[-1], **common}
        if not eligible:
            overall = "STALE_INPUT" if any(v["state"] == "STALE_BAR" for v in per_symbol.values()) else "INPUT_MISSING"
        elif signals:
            overall = "SIGNAL_OBSERVED_PARTIAL" if eligible < len(MING_SYMBOLS) else "SIGNAL_OBSERVED"
        elif eligible == len(MING_SYMBOLS) and all(per_symbol[s]["state"] == "NO_SIGNAL" for s in MING_SYMBOLS):
            overall = "NO_SIGNAL_ON_COMPLETE_SAMPLE"
        else:
            overall = "INPUT_INCOMPLETE_NOT_NO_SIGNAL"
        wait_ms = 5000 if not lags else max(1000, min(10000, int(_percentile(lags, 0.95) * 1000)))
        return {
            "schemaVersion": 1, "kind": "R9_SAVED_MINUTE_BREAKOUT_OBSERVATION",
            "cohort": "NAVER_PAY_SECURITIES/KRX/regular", "session": day,
            "checkedAt": checked.isoformat(timespec="milliseconds"), "overallState": overall,
            "signalCount": signals, "eligibleSymbols": eligible, "expectedSymbols": len(MING_SYMBOLS),
            "signalMode": "OBSERVATION_ONLY",
            "signalInputCoverage": "complete" if eligible == len(MING_SYMBOLS) else "incomplete",
            "captureHeartbeat": heartbeat,
            "coverage": coverage, "watchlist": {"count": len(watch_symbols), "ageSeconds": watch_age,
                "outsideApprovedCount": len(outside), "rejected": rejected},
            "timing": {"receiveLagSampleCount": len(lags), "receiveLagSecondsP50": _percentile(lags, 0.50),
                       "receiveLagSecondsP95": _percentile(lags, 0.95),
                       "analysisBarAgeP95Seconds": _percentile(ages, 0.95),
                       "recommendedRecheckMs": wait_ms},
            "bySymbol": per_symbol, "providerCalls": 0, "persistentPaperOrders": 0, "simulatedFills": None,
            "formalABEligible": False, "fillEligible": False,
        }
    except (sqlite3.Error, OSError) as exc:
        reason = "SOURCE_BUSY_OR_UNAVAILABLE" if isinstance(exc, sqlite3.OperationalError) else "SOURCE_READ_FAILED"
        return {**_empty(reason, day, checked), "error": type(exc).__name__}
    except (KeyError, TypeError, ValueError, OverflowError) as exc:
        return {**_empty("SOURCE_CONTRACT_INVALID", day, checked), "error": type(exc).__name__}
    finally:
        db.close()

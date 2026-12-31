"""Assess only the two strategy ledgers against the approved, dated observation set."""
from datetime import timedelta

from capture import FRESH_SECONDS, MARKET_END, MING_SYMBOLS, SOURCE, iso
from engine import BOOK_MAX_AGE, CUTOFF, EXECUTION_MARKET, HYPOTHETICAL_SOURCE, OVERLAP_START, dt

STRATEGIES = ("breakout", "pullback")
RESEARCH_ARMS = ("breakout", "pullback", "smoke")
MODE = "HYPOTHETICAL_BOOK_ONLY"
GAP_SECONDS = 30


def market_clock(day, hhmmss):
    return dt(f"{day}T{hhmmss[:2]}:{hhmmss[2:4]}:{hhmmss[4:]}+09:00")


def _verified_rejection(order, proof, through):
    if (order["book_reason"] not in {"price_limit", "spread_limit", "exposure_limit"}
            or order["symbol"] not in MING_SYMBOLS or order["execution_market"] != EXECUTION_MARKET
            or not order["eligible_after"] or not order["book_at"] or not order["book_received"]):
        return False
    source, received = dt(order["book_at"]), dt(order["book_received"])
    if not (dt(order["eligible_after"]) < source <= received <= through and received < dt(order["expires"])
            and (received - source).total_seconds() <= BOOK_MAX_AGE):
        return False
    return proof.execute("""SELECT 1 FROM ticks WHERE symbol=? AND timestamp=? AND received_lower=?
        AND phase='unknown' AND bid>0 AND ask>bid AND bid_size>0 AND ask_size>0 LIMIT 1""",
        (order["symbol"], order["book_at"], order["book_received"])).fetchone() is not None


def strategy_status(db, proof, day, arm, through):
    account = db.execute("SELECT status,started FROM account WHERE session=?", (day,)).fetchone()
    positions = db.execute("SELECT count(*) FROM positions WHERE session=?", (day,)).fetchone()[0]
    pending = unfilled = blocked = fills = signals = filled_orders = 0
    bar_orders = set()
    for order in db.execute("SELECT * FROM intents WHERE session=?", (day,)):
        signals += 1
        if order["signal_bar"]:
            bar_orders.add((order["symbol"], order["signal_bar"]))
        if order["status"] == "pending":
            pending += 1
        elif order["status"] in {"expired", "session_closed"}:
            if _verified_rejection(order, proof, through):
                unfilled += 1
            else:
                blocked += 1
        elif order["status"] in {"filled", "partial"}:
            filled_orders += 1
        else:
            blocked += 1
    invalid_fills = 0
    for row in db.execute("""SELECT f.*,i.eligible_after,i.expires,i.symbol AS requested_symbol,i.status,
            i.side AS requested_side,i.quantity AS requested_quantity,i.book_received,i.book_at
        FROM fills f LEFT JOIN intents i ON i.id=f.intent AND i.session=f.session WHERE f.session=?""", (day,)):
        fills += 1
        quote, received, filled = (dt(row[key]) for key in ("quote_at", "quote_received", "filled"))
        if (row["symbol"] not in MING_SYMBOLS or row["symbol"] != row["requested_symbol"]
                or row["status"] not in {"filled", "partial"} or not row["eligible_after"]
                or row["side"] != row["requested_side"] or not 0 < row["quantity"] <= row["requested_quantity"]
                or row["book_at"] != row["quote_at"] or row["book_received"] != row["quote_received"]
                or row["quote_source"] != HYPOTHETICAL_SOURCE or row["quote_market"] != EXECUTION_MARKET
                or not market_clock(day, OVERLAP_START) <= dt(row["eligible_after"]) < quote <= received <= filled <= through
                or filled >= min(dt(row["expires"]), market_clock(day, MARKET_END))
                or (filled - quote).total_seconds() > BOOK_MAX_AGE
                or not proof.execute("""SELECT 1 FROM ticks WHERE symbol=? AND timestamp=? AND received_lower=?
                    AND received_upper BETWEEN received_lower AND ? AND phase='unknown'
                    AND bid>0 AND ask>bid AND bid_size>0 AND ask_size>0 LIMIT 1""",
                    (row["symbol"], row["quote_at"], row["quote_received"], row["filled"])).fetchone()):
            invalid_fills += 1
    invalid_fills += max(0, filled_orders - fills)

    # Count decisions against the actual confirmed rows, not the cursor or truncated UI history.
    by_symbol = {symbol: dict(expected=0, evaluated=0, missing=0, filtered=0, warmup=0,
                               adapterErrors=0, recoveredErrors=0) for symbol in MING_SYMBOLS}
    cutoff = market_clock(day, CUTOFF)
    for row in db.execute("""SELECT b.symbol,b.start,b.end,b.received,e.status,e.checked_at,e.last_error
            FROM confirmed_bars b LEFT JOIN strategy_evaluations e
            ON (e.session,e.symbol,e.bar,e.strategy)=(b.session,b.symbol,b.start,?)
            WHERE b.session=? AND b.source=? AND b.start>=? AND b.received<? AND b.received<=?""",
            (arm, day, SOURCE, iso(market_clock(day, OVERLAP_START)), iso(cutoff), iso(through))):
        if row["symbol"] not in by_symbol:
            continue
        stats = by_symbol[row["symbol"]]
        stats["expected"] += 1
        status = row["status"]
        if status == "ADAPTER_ERROR":
            stats["adapterErrors"] += 1
        elif not status or not row["checked_at"] or not dt(row["received"]) <= dt(row["checked_at"]) <= through:
            stats["missing"] += 1
        elif (status == "SIGNAL") != ((row["symbol"], row["start"]) in bar_orders):
            stats["missing"] += 1
        elif status in {"SIGNAL", "NO_SIGNAL"} and (
                dt(row["checked_at"]) >= cutoff or
                (dt(row["checked_at"]) - dt(row["end"])).total_seconds() > FRESH_SECONDS):
            stats["missing"] += 1
        elif status in {"SIGNAL", "NO_SIGNAL"}:
            stats["evaluated"] += 1
            if row["last_error"]:
                stats["recoveredErrors"] += 1
        elif status == "WARMUP":
            stats["warmup"] += 1
        elif status in {"FILTERED_OUTSIDE_WATCH", "FILTERED_PENDING", "FILTERED_CAPACITY",
                        "FILTERED_DUPLICATE", "POSITION_MANAGEMENT"}:
            stats["filtered"] += 1
        elif status == "FILTERED_TIME" and dt(row["start"]) < dt(account["started"]) <= dt(row["received"]):
            stats["filtered"] += 1
        else:
            stats["missing"] += 1
    def total(field):
        return sum(s[field] for s in by_symbol.values())
    return {
        "accountStatus": account["status"], "signals": signals, "fills": fills, "unfilled": unfilled,
        "openPositions": positions, "pending": pending, "dataBlocked": blocked, "invalidFills": invalid_fills,
        "adapterErrors": total("adapterErrors"), "recoveredErrors": total("recoveredErrors"),
        "evaluatedBars": total("evaluated"), "missingEvaluations": total("missing"),
        "expectedEvaluations": total("expected"), "bySymbol": by_symbol,
    }


def classify(stats, books_ok, bars_ok, closed):
    if closed and (stats["openPositions"] or stats["accountStatus"] == "ended_unresolved"):
        return "UNRESOLVED_POSITION"
    if stats["adapterErrors"] or stats["invalidFills"]:
        return "STRATEGY_ERROR"
    if not books_ok:
        return "QUOTE_INCOMPLETE"
    if (not bars_ok or stats["missingEvaluations"] or
            stats["accountStatus"] != ("ended" if closed else "running")):
        return "INPUT_INCOMPLETE"
    if stats["dataBlocked"]:
        return "DATA_BLOCKED"
    if stats["pending"]:
        return "PENDING"
    if stats["fills"]:
        return "FILLED"
    if stats["unfilled"]:
        return "UNFILLED"
    if stats["signals"] or not stats["evaluatedBars"]:
        return "INPUT_INCOMPLETE" if closed else "WARMING_UP"
    return "NO_SIGNAL"


def verdict(arms, books_ok, bars_ok, closed):
    states = {item["state"] for item in arms.values()}
    if "UNRESOLVED_POSITION" in states:
        return "CLOSED_UNRESOLVED"
    if "STRATEGY_ERROR" in states:
        return "CLOSED_STRATEGY_ERROR" if closed else "RUNNING_STRATEGY_ERROR"
    if not books_ok or states & {"DATA_BLOCKED", "QUOTE_INCOMPLETE"}:
        return "CLOSED_RELAY_UNVERIFIED" if closed else "RUNNING_NO_VERIFIED_RELAY"
    if (not bars_ok or states & {"INPUT_INCOMPLETE", "WARMING_UP"}
            or closed and (not states <= {"FILLED", "UNFILLED", "NO_SIGNAL"})):
        return "CLOSED_INPUT_INCOMPLETE" if closed else "RUNNING_INPUT_INCOMPLETE"
    return "CLOSED" if closed else "RUNNING"


def valid_account_recovery(receipts, through, *, closed):
    if not isinstance(receipts, dict) or set(receipts) != set(RESEARCH_ARMS):
        return False
    allowed = {"OPEN", "WAITING_RETRY", "RETRY_EXHAUSTED"}
    for item in receipts.values():
        if not isinstance(item, dict):
            return False
        failures, state = item.get("failures"), item.get("state")
        updated = item.get("updatedAt")
        retry = item.get("nextRetryAt")
        if (type(failures) is not int or not 0 <= failures <= 3 or state not in allowed
                or type(item.get("due")) is not bool or not updated):
            return False
        try:
            updated_at = dt(updated)
            retry_at = dt(retry) if retry else None
        except (TypeError, ValueError):
            return False
        if updated_at.tzinfo is None or updated_at > through:
            return False
        if state == "OPEN" and (retry_at is not None or not item["due"]):
            return False
        if state == "WAITING_RETRY" and (retry_at is None or retry_at.tzinfo is None or retry_at < updated_at
                                           or item["due"] != (through >= retry_at)):
            return False
        if state == "RETRY_EXHAUSTED" and (failures != 3 or retry_at is not None or item["due"]):
            return False
        if item.get("lastError") is not None and not isinstance(item.get("lastError"), str):
            return False
        if closed and state != "OPEN":
            return False
    return True


def assess(arms, proof, session, at, quote, minutes, pid, *, closed, fresh, errors=None, recovery=None):
    books_ok = quote["state"] == "observed" and (closed or fresh)
    bars_ok = minutes["state"] == "observed"
    strategies = {}
    for name in STRATEGIES:
        if errors and name in errors:
            strategies[name]={"state":"STRATEGY_ERROR","workerError":errors[name],
                              "signals":None,"fills":None,"openPositions":None}
            continue
        stats = strategy_status(arms[name], proof, session, name, at)
        stats["state"] = classify(stats, books_ok, bars_ok, closed)
        strategies[name] = stats
    return {
        "schemaVersion": 2, "session": session, "mode": MODE, "generated": iso(at), "pid": pid,
        "state": "closed" if closed else "running", "formalPaperFillsFromThisLane": 0,
        "approvedSymbols": list(MING_SYMBOLS), "quoteCoverage": quote, "minuteCoverage": minutes, "fresh": fresh,
        "strategies": strategies, "accountRecovery": recovery or {},
        "result": verdict(strategies, books_ok, bars_ok, closed),
    }


def checked_result(report, day, pid, now, *, closed):
    """Check the worker's evidence independently before publishing a healthy supervisor state."""
    invalid = "CLOSED_INPUT_INCOMPLETE" if closed else "RUNNING_INPUT_INCOMPLETE"
    quote_failed = "CLOSED_RELAY_UNVERIFIED" if closed else "RUNNING_NO_VERIFIED_RELAY"
    try:
        start = market_clock(day, OVERLAP_START)
        end = market_clock(day, MARKET_END)
        generated = dt(report["generated"])
        if (report["schemaVersion"] != 2 or report["mode"] != MODE or report["session"] != day
                or report["pid"] != pid or report["state"] != ("closed" if closed else "running")
                or report["formalPaperFillsFromThisLane"] != 0 or report["approvedSymbols"] != list(MING_SYMBOLS)
                or not -2 <= (now - generated).total_seconds() <= 45
                or (generated >= end) != closed or not start <= generated <= end + timedelta(seconds=45)):
            return invalid
        stop = end if closed else generated
        quotes = report["quoteCoverage"]
        minutes = report["minuteCoverage"]
        codes = set(MING_SYMBOLS)
        books_ok = (quotes["state"] == "observed" and quotes["observedSymbols"] == len(codes)
                    and quotes["thresholdSeconds"] == GAP_SECONDS and set(quotes["bySymbol"]) == codes
                    and dt(quotes["from"]) == start and dt(quotes["through"]) == stop
                    and (closed or report["fresh"] is True))
        for row in quotes["bySymbol"].values():
            if row["state"] != "observed" or not row["count"] or row["gapCount"] or not 0 <= row["maxGapSeconds"] <= GAP_SECONDS:
                books_ok = False
                continue
            first, last = dt(row["firstVerifiedBookAt"]), dt(row["lastVerifiedBookAt"])
            if (not start <= first <= last <= stop or (first - start).total_seconds() > GAP_SECONDS
                    or (stop - last).total_seconds() > (GAP_SECONDS if closed else BOOK_MAX_AGE)
                    or (stop - start).total_seconds() > (row["count"] + 1) * GAP_SECONDS):
                books_ok = False
        expected = max(0, int((stop - start - timedelta(seconds=FRESH_SECONDS)).total_seconds() // 60))
        bars_ok = (expected > 0 and minutes["state"] == "observed" and minutes["session"] == day
                   and minutes["observedSymbols"] == len(codes) and minutes["expectedBarsPerSymbol"] == expected
                   and set(minutes["bySymbol"]) == codes and dt(minutes["openedAt"]) == start
                   and dt(minutes["closedAt"]) == end and dt(minutes["checkedAt"]) == stop
                   and all(row["state"] == "observed" and row["count"] == expected
                           and row["missingBars"] == 0 and row["invalidBars"] == 0
                           for row in minutes["bySymbol"].values()))
        if not books_ok:
            return quote_failed
        if not bars_ok:
            return invalid
        if not valid_account_recovery(report.get("accountRecovery"), generated, closed=closed):
            return invalid
        arms = report["strategies"]
        if set(arms) != set(STRATEGIES):
            return invalid
        if any(s.get("workerError") for s in arms.values()):
            if closed and any(s.get("openPositions") or s.get("accountStatus")=="ended_unresolved" for s in arms.values()):
                return "CLOSED_UNRESOLVED"
            return "CLOSED_STRATEGY_ERROR" if closed else "RUNNING_STRATEGY_ERROR"
        for stats in arms.values():
            if closed and (stats["openPositions"] or stats["accountStatus"] == "ended_unresolved"):
                return "CLOSED_UNRESOLVED"
            if stats["adapterErrors"] or stats["invalidFills"]:
                return "CLOSED_STRATEGY_ERROR" if closed else "RUNNING_STRATEGY_ERROR"
            cells = stats["bySymbol"]
            if (set(cells) != codes or stats["signals"] != sum(
                    stats[key] for key in ("fills", "pending", "dataBlocked", "unfilled"))
                    or any(stats[summary] != sum(row[field] for row in cells.values())
                           for summary, field in (("expectedEvaluations", "expected"), ("evaluatedBars", "evaluated"),
                                                  ("missingEvaluations", "missing"), ("adapterErrors", "adapterErrors")))):
                return invalid
            limit = int((market_clock(day, CUTOFF) - start).total_seconds())
            minimum = min(expected, (limit - FRESH_SECONDS) // 60)
            for row in cells.values():
                parts = [row[key] for key in ("evaluated", "missing", "warmup", "filtered", "adapterErrors")]
                if (not all(type(value) is int and value >= 0 for value in parts)
                        or sum(parts) != row["expected"] or bars_ok and not minimum <= row["expected"] < limit // 60):
                    return invalid
            if stats["state"] != classify(stats, books_ok, bars_ok, closed):
                return invalid if books_ok else quote_failed
        result = verdict(arms, books_ok, bars_ok, closed)
        return result if result == report["result"] else invalid
    except (KeyError, TypeError, ValueError, AttributeError, OverflowError):
        return invalid

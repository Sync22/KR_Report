"""Independent long-only paper account using KRX signal bars and signed Toss books."""
import json
from datetime import datetime, timedelta
from math import ceil, floor
from statistics import median

from capture import FRESH_SECONDS, MARKET_END, SOURCE, event, iso

CAPITAL = 10_000_000
POSITION_BUDGET = CAPITAL // 5
LOOKBACK = 20
FEES = 5
SALE_TAX = 20
SLIPPAGE = 8
CUTOFF = "145000"
FLATTEN = "151000"
TTL = 45
BOOK_MAX_AGE = 4
EXECUTION_MARKET = "TOSS_KR_INTEGRATED"
BOOK_SOURCE = "TOSS_SIGNED_ORDERBOOK"
HYPOTHETICAL_SOURCE = "TOSS_SIGNED_WS_HYPOTHETICAL_BOOK_ONLY"
from session_clocks import MARKET_START as OVERLAP_START
STRATEGY = "KRX 1분 모멘텀·유동성 돌파"
SCHEMA = """
CREATE TABLE IF NOT EXISTS account (
 session TEXT PRIMARY KEY, started TEXT, cash INTEGER, cursor INTEGER, status TEXT, updated TEXT
);
CREATE TABLE IF NOT EXISTS positions (
 session TEXT, symbol TEXT, quantity INTEGER, basis INTEGER, opened TEXT, entry_price INTEGER,
 PRIMARY KEY(session,symbol)
);
CREATE TABLE IF NOT EXISTS intents (
 id INTEGER PRIMARY KEY, session TEXT, symbol TEXT, side TEXT, decided TEXT, expires TEXT, signal_bar TEXT,
 trigger TEXT, reference INTEGER, limit_price INTEGER, quantity INTEGER, status TEXT, completed TEXT, eligible_after TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_intent ON intents(session,symbol) WHERE status='pending';
CREATE TABLE IF NOT EXISTS fills (
 id INTEGER PRIMARY KEY, intent INTEGER UNIQUE, session TEXT, symbol TEXT, side TEXT, price INTEGER,
 quantity INTEGER, fee INTEGER, tax INTEGER, slippage INTEGER, realized INTEGER,
 filled TEXT, quote_at TEXT, quote_received TEXT, latency REAL, quote_lag REAL, quote_source TEXT
);
CREATE TABLE IF NOT EXISTS equity (
 session TEXT, at TEXT, value INTEGER, PRIMARY KEY(session,at)
);
CREATE TABLE IF NOT EXISTS books (
 id INTEGER PRIMARY KEY, at TEXT, symbol TEXT, source_at TEXT, result TEXT, source TEXT,
 UNIQUE(at,symbol,source_at)
);
CREATE TABLE IF NOT EXISTS execution_policy (
 session TEXT PRIMARY KEY, market TEXT NOT NULL, activated TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS strategy_evaluations (
 session TEXT, symbol TEXT, bar TEXT, strategy TEXT, status TEXT, attempts INTEGER,
 checked_at TEXT, reason TEXT, evidence TEXT, last_error TEXT, last_error_at TEXT,
 PRIMARY KEY(session,symbol,bar,strategy)
);
CREATE TABLE IF NOT EXISTS delivery (
 session TEXT, kind TEXT, status TEXT, at TEXT, PRIMARY KEY(session,kind)
);
"""

def dt(value):
    return datetime.fromisoformat(value)

def tick(price):
    for limit,size in ((2_000,1),(5_000,5),(20_000,10),(50_000,50),
                       (200_000,100),(500_000,500)):
        if price < limit:
            return size
    return 1_000

def fill_price(raw, buy):
    unrounded = raw * (10_000 + (SLIPPAGE if buy else -SLIPPAGE)) / 10_000
    unit = tick(unrounded)
    return (ceil(unrounded / unit) if buy else floor(unrounded / unit)) * unit

def execution_cost(gross, buy):
    return ((gross * FEES + 9_999) // 10_000, 0 if buy else (gross * SALE_TAX + 9_999) // 10_000)

def init(db,day,at,strategy="breakout"):
    if strategy not in {"breakout","pullback","smoke"}:
        raise ValueError("unknown intraday account strategy")
    db.executescript(SCHEMA)
    extra = {
        "intents": {"eligible_after":"TEXT","setup_key":"TEXT","signal_evidence":"TEXT","book_reason":"TEXT",
                    "book_at":"TEXT","book_received":"TEXT","execution_market":"TEXT"},
        "fills": {"quote_market":"TEXT"},
        "books": {"market":"TEXT","reported_market":"TEXT","phase":"TEXT",
                  "bid":"INTEGER","bid_size":"INTEGER","ask":"INTEGER","ask_size":"INTEGER"},
    }
    for table,columns in extra.items():
        existing = {row[1] for row in db.execute(f"PRAGMA table_info({table})")}
        for name,kind in columns.items():
            if name not in existing:
                db.execute(f"ALTER TABLE {table} ADD COLUMN {name} {kind}")
    db.execute("""CREATE UNIQUE INDEX IF NOT EXISTS one_buy_per_setup ON intents(session,symbol,setup_key)
                  WHERE setup_key IS NOT NULL AND side='BUY'""")
    existing = db.execute("SELECT started,cursor FROM account WHERE session=?",(day,)).fetchone()
    recent = db.execute("SELECT COALESCE(MAX(rowid),0) FROM confirmed_bars WHERE session=?",(day,)).fetchone()[0]
    with db:
        db.execute("INSERT OR IGNORE INTO account VALUES (?,?,?,?,?,?)",
                   (day,iso(at),CAPITAL,recent,"running",iso(at)))
        db.execute("INSERT OR IGNORE INTO execution_policy VALUES (?,?,?)",
                   (day,EXECUTION_MARKET,at.isoformat(timespec="microseconds")))
        original_start = existing["started"] if existing else iso(at)
        db.execute("""INSERT OR IGNORE INTO strategy_evaluations
            (session,symbol,bar,strategy,status,attempts,checked_at,reason,evidence,last_error,last_error_at)
            SELECT session,symbol,start,?,'FILTERED_TIME',0,?,'before_account_start',NULL,NULL,NULL
            FROM confirmed_bars WHERE session=? AND start<? AND received<=?""",
            (strategy,iso(at),day,original_start,iso(at)))

def evaluate(db,day,symbol,bar,strategy,status,at,reason=None,evidence=None,attempts=1):
    previous = db.execute("""SELECT attempts,last_error,last_error_at FROM strategy_evaluations
                             WHERE session=? AND symbol=? AND bar=? AND strategy=?""",
                          (day,symbol,bar,strategy)).fetchone()
    attempt_count = (previous["attempts"] if previous else 0) + attempts
    error = reason if status == "ADAPTER_ERROR" else (previous["last_error"] if previous else None)
    error_at = iso(at) if status == "ADAPTER_ERROR" else (previous["last_error_at"] if previous else None)
    db.execute("""INSERT INTO strategy_evaluations
        (session,symbol,bar,strategy,status,attempts,checked_at,reason,evidence,last_error,last_error_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(session,symbol,bar,strategy) DO UPDATE SET
        status=excluded.status,attempts=excluded.attempts,checked_at=excluded.checked_at,
        reason=excluded.reason,evidence=excluded.evidence,last_error=excluded.last_error,last_error_at=excluded.last_error_at""",
        (day,symbol,bar,strategy,status,attempt_count,iso(at),reason,
         json.dumps(evidence,ensure_ascii=False,allow_nan=False) if evidence is not None else None,error,error_at))

def intent(db,day,symbol,side,at,bar,trigger,reference,quantity,limit=0,evidence=None):
    return db.execute("""INSERT INTO intents
      (session,symbol,side,decided,expires,signal_bar,trigger,reference,limit_price,quantity,status,setup_key,signal_evidence,execution_market)
      VALUES (?,?,?,?,?,?,?,?,?,?,'pending',?,?,?)""",
      (day,symbol,side,iso(at),iso(at+timedelta(seconds=TTL)),bar,trigger,reference,limit,quantity,
       evidence["basisTime"] if evidence else None,json.dumps(evidence,ensure_ascii=False) if evidence else None,
       EXECUTION_MARKET)).lastrowid

def newest_watch(db,day,at):
    return db.execute("""SELECT symbol,name,board,cumulative_value,observed,rank,source_at FROM universe
          WHERE session=? AND source_at IS NOT NULL AND observed=(SELECT MAX(observed) FROM universe
               WHERE session=? AND source_at IS NOT NULL AND observed<=?) ORDER BY rank""",
          (day,day,iso(at))).fetchall()

def breakout(history,bar):
    if len(history) != LOOKBACK or bar["volume"] <= 0:
        return False
    rows = [bar,*history]
    if any(dt(r["start"])-dt(s["start"]) != timedelta(minutes=1) for r,s in zip(rows,rows[1:])):
        return False
    if any(row["volume"] <= 0 for row in history):
        return False
    normal = median(row["volume"] for row in history)
    ceiling = max(row["high"] for row in history)
    return (bar["close"] * 10_000 >= ceiling * 10_015 and bar["volume"] >= 2 * normal
            and bar["close"] * 10_000 >= history[4]["close"] * 10_025
            and bar["low"] * bar["volume"] >= 100_000_000)

def mark(db,day,at):
    cash = db.execute("SELECT cash FROM account WHERE session=?",(day,)).fetchone()[0]
    rows = db.execute("""SELECT p.*, (SELECT close FROM confirmed_bars b
        WHERE b.session=p.session AND b.symbol=p.symbol AND b.received<=?
        ORDER BY b.start DESC LIMIT 1) AS close FROM positions p WHERE p.session=?""",(iso(at),day)).fetchall()
    if any(row["close"] is None for row in rows):
        return
    equity = cash
    for row in rows:
        gross = row["quantity"] * row["close"]
        equity += gross - sum(execution_cost(gross,False))
    db.execute("INSERT OR REPLACE INTO equity VALUES (?,?,?)",(day,iso(at),equity))

def step(db,day,at,entry_signals=None,*,allowed_symbols=None,external_feed=False,strategy=None,
         evaluation_attempts=None,through_seq=None):
    strategy = strategy or ("breakout" if entry_signals is None else "pullback" if external_feed else "smoke")
    if strategy not in {"breakout", "pullback", "smoke"}:
        raise ValueError("unknown intraday strategy")
    evaluation_attempts = evaluation_attempts or {}
    market_events = "feed.events" if external_feed or entry_signals is not None else "events"
    wall = at.strftime("%H%M%S")
    with db:
        db.execute("BEGIN IMMEDIATE")
        a = db.execute("SELECT * FROM account WHERE session=?",(day,)).fetchone()
        if a["status"] in {"ended","ended_unresolved"}:
            return
        db.execute("""UPDATE intents SET status='expired',completed=? WHERE session=? AND status='pending'
                      AND expires<=?""",(iso(at),day,iso(at)))
        if wall >= MARKET_END:
            open_count = db.execute("SELECT COUNT(*) FROM positions WHERE session=?",(day,)).fetchone()[0]
            status = "ended_unresolved" if open_count else "ended"
            db.execute("UPDATE intents SET status='session_closed',completed=? WHERE session=? AND status='pending'",
                       (iso(at),day))
            db.execute("UPDATE account SET status=?,updated=? WHERE session=?",(status,iso(at),day))
            event(db,day,status,f"open_positions={open_count}",at)
            mark(db,day,at)
            return

        state = db.execute("SELECT status,heartbeat FROM monitoring WHERE session=?",(day,)).fetchone()
        stale_capture = not state or (at-dt(state["heartbeat"])).total_seconds() > 150
        latest = db.execute("SELECT MAX(received) FROM confirmed_bars WHERE session=?",(day,)).fetchone()[0]
        stale_confirmed = (at-dt(latest or a["started"])).total_seconds() > 360
        for problem, active, detail in (
            ("capture_stalled", stale_capture, "capture heartbeat absent for 150 seconds"),
            ("confirmation_outage", stale_confirmed, "no confirmed 1m rows for 360 seconds"),
        ):
            previous = db.execute("""SELECT kind FROM events WHERE session=? AND kind IN (?,?)
                         ORDER BY id DESC LIMIT 1""",(day,problem,problem+"_resolved")).fetchone()
            if active and (not previous or previous[0] != problem):
                event(db,day,problem,detail,at)
            if not active and previous and previous[0] == problem:
                event(db,day,problem+"_resolved",detail,at)
        healthy = bool(state and state["status"] == "running" and not stale_capture and not stale_confirmed)
        watch = newest_watch(db,day,at)
        watch_codes = {row["symbol"] for row in watch} if watch and (at-dt(watch[0]["observed"])).total_seconds() <= 360 else set()
        if allowed_symbols is not None:
            watch_codes.intersection_update(allowed_symbols)
        prior_open = db.execute("SELECT 1 FROM positions WHERE session<? LIMIT 1",(day,)).fetchone()
        positions = {p["symbol"]:p for p in db.execute("SELECT * FROM positions WHERE session=?",(day,))}
        pending = {p["symbol"]:p for p in db.execute("SELECT * FROM intents WHERE session=? AND status='pending'",(day,))}
        used_cash = sum(p["quantity"]*p["limit_price"] + sum(execution_cost(p["quantity"]*p["limit_price"],True))
                        for p in pending.values() if p["side"] == "BUY")
        rows = db.execute("""SELECT rowid AS seq,* FROM confirmed_bars WHERE session=? AND rowid>?
             AND received<=? AND (? IS NULL OR rowid<=?) ORDER BY rowid""",
             (day,a["cursor"],iso(at),through_seq,through_seq)).fetchall()
        activated = dt(db.execute("SELECT activated FROM execution_policy WHERE session=? AND market=?",
                                  (day,EXECUTION_MARKET)).fetchone()[0])
        valid_watch = bool(watch) and (at-dt(watch[0]["observed"])).total_seconds() <= 360
        for bar in rows:
            symbol = bar["symbol"]
            status, reason, evidence = "INPUT_MISSING", "unclassified", None
            attempts = evaluation_attempts.get(bar["seq"], 1)

            def record():
                evaluate(db,day,symbol,bar["start"],strategy,status,at,reason,evidence,attempts)

            age = (at-dt(bar["end"])).total_seconds()
            if bar["source"] != SOURCE:
                reason = "signal_source_mismatch"
                record()
                continue
            if (strategy == "pullback" and bar["seq"] in evaluation_attempts
                    and entry_signals[bar["seq"]].get("reason") == "adapter_unavailable"
                    and dt(bar["received"]).strftime("%H%M%S") < CUTOFF
                    and symbol not in positions and symbol not in pending):
                status, reason = "ADAPTER_ERROR", "adapter_unavailable"
                record()
                continue
            if age < 0 or age > FRESH_SECONDS:
                status, reason = "STALE_BAR", "confirmed_bar_outside_freshness_window"
                record()
                continue
            if at.strftime("%H%M%S") < OVERLAP_START or dt(bar["end"]) > at:
                status, reason = "FILTERED_TIME", "bar_outside_session_or_not_yet_complete"
                record()
                continue
            if symbol in pending:
                status, reason = "FILTERED_PENDING", "order_pending"
                record()
                continue
            if symbol in positions:
                position = positions[symbol]
                ratio = bar["close"] * 10_000 / position["entry_price"]
                exit_reason = "stop" if ratio <= 9935 else "take_profit" if ratio >= 10130 else ""
                if exit_reason:
                    order_id = intent(db,day,symbol,"SELL",at,bar["start"],exit_reason,bar["close"],position["quantity"])
                    pending[symbol] = {"side":"SELL"}
                    status, reason = "SIGNAL", "exit_" + exit_reason
                    evidence = {"orderId":order_id,"trigger":reason}
                else:
                    status, reason = "POSITION_MANAGEMENT", "position_open_without_exit_trigger"
                record()
                continue
            if not healthy:
                reason = "feed_health_or_confirmed_minute_missing"
                record()
                continue
            if not valid_watch:
                reason = "watchlist_missing_or_stale"
                record()
                continue
            if symbol not in watch_codes:
                status, reason = "FILTERED_OUTSIDE_WATCH", "symbol_not_in_current_watchlist"
                record()
                continue
            if prior_open:
                reason = "prior_session_position_unresolved"
                record()
                continue
            if wall >= CUTOFF:
                status, reason = "FILTERED_TIME", "new_entry_cutoff_passed"
                record()
                continue
            if len(set(positions)|set(pending)) >= 5:
                status, reason = "FILTERED_CAPACITY", "account_position_limit"
                record()
                continue
            if dt(bar["received"]) < max(activated,dt(a["started"])):
                status, reason = "FILTERED_POLICY", "bar_before_account_execution_policy"
                record()
                continue
            if db.execute(f"""SELECT 1 FROM {market_events} WHERE session=? AND kind='confirmed_revision' AND
                           detail LIKE ? AND at<=? LIMIT 1""",(day,f"{symbol} %",iso(at))).fetchone():
                status, reason = "FILTERED_REVISION", "confirmed_bar_revised"
                record()
                continue
            if entry_signals is None:
                history = db.execute("""SELECT * FROM confirmed_bars WHERE session=? AND symbol=? AND start<?
                         AND received<=? AND source=? ORDER BY start DESC LIMIT ?""",
                         (day,symbol,bar["start"],bar["received"],SOURCE,LOOKBACK)).fetchall()
                ascending = list(reversed(history))
                contiguous = len(history) == LOOKBACK and all(
                    dt(following["start"])-dt(previous["start"]) == timedelta(minutes=1)
                    for previous,following in zip(ascending,ascending[1:])
                ) and dt(bar["start"])-dt(ascending[-1]["start"]) == timedelta(minutes=1)
                if not contiguous:
                    status, reason = "WARMUP", "breakout_requires_20_contiguous_prior_bars"
                    evidence = {"historyBars":len(history)}
                    record()
                    continue
                if bar["volume"] <= 0 or any(row["volume"] <= 0 for row in history):
                    reason = "nonpositive_confirmed_volume"
                    record()
                    continue
                if not breakout(history,bar):
                    status, reason = "NO_SIGNAL", "breakout_rules_not_met"
                    evidence = {"historyBars":len(history)}
                    record()
                    continue
                trigger = "breakout"
            else:
                evidence = entry_signals.get(bar["seq"])
                if dt(bar["start"]) < dt(a["started"]):
                    status, reason = "FILTERED_TIME", "before_account_start"
                    record()
                    continue
                if not evidence or not isinstance(evidence,dict):
                    status, reason = "ADAPTER_ERROR", "adapter_unavailable"
                    record()
                    continue
                known = evidence.get("knownAt")
                try:
                    known_at = dt(known) if isinstance(known,str) else None
                except (TypeError,ValueError):
                    known_at = None
                strategy_reason = evidence.get("reason")
                safe_reasons = {"pullback_reclaim","warming_up","low_unconfirmed","pullback_not_recent",
                                "reclaim_wait","price_chasing","liquidity_wait","adapter_unavailable"}
                if (evidence.get("version") != "pullback-reclaim-v1" or not isinstance(strategy_reason, str)
                        or strategy_reason not in safe_reasons
                        or evidence.get("passed") is not (strategy_reason == "pullback_reclaim")):
                    status, reason = "INPUT_MISSING", "strategy_evidence_invalid"
                    evidence = None
                    record()
                    continue
                if strategy_reason == "adapter_unavailable":
                    status, reason = "ADAPTER_ERROR", strategy_reason
                    record()
                    continue
                if strategy_reason == "warming_up":
                    status, reason = "WARMUP", strategy_reason
                    record()
                    continue
                if strategy_reason == "low_unconfirmed":
                    status, reason = "NO_SIGNAL", "no_confirmed_low"
                    record()
                    continue
                if strategy_reason != "pullback_reclaim":
                    status, reason = "NO_SIGNAL", strategy_reason
                    record()
                    continue
                try:
                    basis_at = dt(evidence.get("basisTime"))
                except (TypeError, ValueError):
                    basis_at = None
                if (known_at is None or not known_at.tzinfo or not basis_at or not basis_at.tzinfo
                        or basis_at.date().isoformat() != day or not basis_at <= known_at < dt(bar["start"])):
                    status, reason = "INPUT_MISSING", "strategy_information_timestamp_invalid"
                    record()
                    continue
                if db.execute("""SELECT 1 FROM intents WHERE session=? AND symbol=? AND setup_key=? AND side='BUY'""",
                              (day,symbol,evidence.get("basisTime"))).fetchone():
                    status, reason = "FILTERED_DUPLICATE", "setup_already_ordered"
                    record()
                    continue
                trigger = "pullback_reclaim"
            limit = bar["close"] * 10_030 // 10_000
            budget = min(POSITION_BUDGET,a["cash"]-used_cash)
            quantity = max(0,budget*10_000 // ((10_000+FEES)*limit) - 1)
            if not quantity:
                status, reason, evidence = "FILTERED_CAPACITY", "no_affordable_position_quantity", None
                record()
                continue
            order_id = intent(db,day,symbol,"BUY",at,bar["start"],trigger,bar["close"],quantity,limit,evidence)
            status, reason = "SIGNAL", "entry_order_created"
            evidence = {"orderId":order_id,"trigger":trigger}
            record()
            used_cash += quantity*limit + sum(execution_cost(quantity*limit,True))
            pending[symbol] = {"side":"BUY"}

        for symbol,p in positions.items():
            due_time = (at-dt(p["opened"])).total_seconds() >= 20*60
            removed = entry_signals is not None and bool(watch_codes) and symbol not in watch_codes
            if symbol not in pending and (wall >= FLATTEN or due_time or removed):
                reason = "session_exit" if wall >= FLATTEN else "time_exit" if due_time else "watch_removed"
                intent(db,day,symbol,"SELL",at,None,reason,p["entry_price"],p["quantity"])
        db.execute("UPDATE account SET cursor=?,updated=? WHERE session=?",
                   (rows[-1]["seq"] if rows else a["cursor"],iso(at),day))
        if rows:
            mark(db,day,at)

def arm_intents(db,day,after):
    # Called only after the transaction that persisted the signal has committed.
    with db:
        db.execute("""UPDATE intents SET eligible_after=?
                      WHERE session=? AND status='pending' AND eligible_after IS NULL AND execution_market=?""",
                   (after.isoformat(timespec="microseconds"),day,EXECUTION_MARKET))

def book_result(db,day,symbol,reason,source_at,received):
    db.execute("""UPDATE intents SET book_reason=?,book_at=?,book_received=?
                  WHERE session=? AND symbol=? AND status='pending' AND execution_market=?""",
               (reason,source_at,iso(received),day,symbol,EXECUTION_MARKET))

def observe_book(db,book,result,received):
    db.execute("""INSERT OR IGNORE INTO books
         (at,symbol,source_at,result,source,market,reported_market,phase,bid,bid_size,ask,ask_size)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
         (iso(received),book.get("symbol"),book.get("timestamp"),result,book.get("source",BOOK_SOURCE),
          book.get("market"),book.get("reportedMarket"),book.get("phase"),
          book.get("bid"),book.get("bidSize"),book.get("ask"),book.get("askSize")))

def apply_book(db,day,book,received,at,*,hypothetical=False):
    if hypothetical:
        mode = db.execute('SELECT mode FROM main.book_research_manifest WHERE session=?',(day,)).fetchone()
        if not mode or mode[0] != 'HYPOTHETICAL_BOOK_ONLY':
            raise ValueError('hypothetical fills require an isolated research ledger')
    expected_source = HYPOTHETICAL_SOURCE if hypothetical else BOOK_SOURCE
    phases = {'unknown'} if hypothetical else {None,'continuous'}
    at_text, received_text = iso(at), iso(received)
    symbol = book.get("symbol")
    source = book.get("source")
    stamped = book.get("timestamp")
    try:
        quote_at = dt(stamped)
        quote_lag = (received-quote_at).total_seconds()
        levels = [book.get(key) for key in ("bid","bidSize","ask","askSize")]
        valid = (book.get("verified") is True and source == expected_source
                 and book.get("market") == EXECUTION_MARKET
                 and book.get("reportedMarket") in {None,EXECUTION_MARKET}
                 and book.get("phase") in phases and quote_at.tzinfo is not None
                 and quote_at.astimezone(at.tzinfo).date().isoformat() == day
                 and all(type(value) is int and 0 < value <= 10**10 for value in levels)
                 and levels[0] < levels[2] and 0 <= quote_lag <= BOOK_MAX_AGE
                 and 0 <= (at-received).total_seconds() <= BOOK_MAX_AGE
                 and OVERLAP_START <= quote_at.astimezone(at.tzinfo).strftime("%H%M%S") < MARKET_END
                 and OVERLAP_START <= at.strftime("%H%M%S") < MARKET_END)
        if valid and hypothetical:
            receipt_upper = dt(book.get("receivedUpper"))
            valid = (received <= receipt_upper <= at
                     and (receipt_upper-quote_at).total_seconds() <= BOOK_MAX_AGE
                     and (at-quote_at).total_seconds() <= BOOK_MAX_AGE)
    except (TypeError,ValueError):
        valid = False
    with db:
        db.execute("BEGIN IMMEDIATE")
        observe_book(db,book,"valid" if valid else "rejected",received)
        if not valid:
            book_result(db,day,symbol,"rejected",stamped,received)
            return False
        o = db.execute("""SELECT * FROM intents WHERE session=? AND symbol=? AND status='pending'
                        AND execution_market=? AND expires>?""",
                       (day,symbol,EXECUTION_MARKET,at_text)).fetchone()
        if not o or not o["eligible_after"]:
            return False
        live_after = dt(o["eligible_after"])
        if quote_at <= live_after or received <= live_after:
            book_result(db,day,symbol,"before_signal",stamped,received)
            return False
        if db.execute("""SELECT 1 FROM fills WHERE session=? AND symbol=? AND quote_at>=? LIMIT 1""",
                      (day,symbol,iso(quote_at.astimezone(at.tzinfo)))).fetchone():
            book_result(db,day,symbol,"repeated_quote",stamped,received)
            return False
        bid,bid_size,ask,ask_size = levels
        buy = o["side"] == "BUY"
        if buy and (ask-bid)*10_000 > bid*35:
            book_result(db,day,symbol,"spread_limit",stamped,received)
            return False
        raw, displayed = (ask,ask_size) if buy else (bid,bid_size)
        price = fill_price(raw,buy)
        quantity = min(displayed,o["quantity"])
        if buy and (price <= 0 or price > o["limit_price"]):
            book_result(db,day,symbol,"price_limit",stamped,received)
            return False
        gross = price*quantity
        fee,tax = execution_cost(gross,buy)
        p = db.execute("SELECT * FROM positions WHERE session=? AND symbol=?",(day,symbol)).fetchone()
        realized = None
        if buy:
            a = db.execute("SELECT cash FROM account WHERE session=?",(day,)).fetchone()
            if p or not a or a["cash"] < gross+fee:
                book_result(db,day,symbol,"exposure_limit",stamped,received)
                return False
            db.execute("INSERT INTO positions VALUES (?,?,?,?,?,?)",
                       (day,symbol,quantity,gross+fee,at_text,price))
            cash_delta = -(gross+fee)
        else:
            if not p or p["quantity"] < quantity or price <= 0:
                return False
            basis = p["basis"] if p["quantity"] == quantity else p["basis"]*quantity//p["quantity"]
            cash_delta = gross-fee-tax
            realized = cash_delta-basis
            if p["quantity"] == quantity:
                db.execute("DELETE FROM positions WHERE session=? AND symbol=?",(day,symbol))
            else:
                db.execute("UPDATE positions SET quantity=quantity-?,basis=basis-? WHERE session=? AND symbol=?",
                           (quantity,basis,day,symbol))
        book_result(db,day,symbol,"valid",stamped,received)
        db.execute("UPDATE account SET cash=cash+? WHERE session=?",(cash_delta,day))
        db.execute("""INSERT INTO fills (intent,session,symbol,side,price,quantity,fee,tax,slippage,realized,
         filled,quote_at,quote_received,latency,quote_lag,quote_source,quote_market)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
         (o["id"],day,symbol,o["side"],price,quantity,fee,tax,abs(price-raw)*quantity,realized,at_text,
          iso(quote_at.astimezone(at.tzinfo)),received_text,(at-live_after).total_seconds(),quote_lag,source,EXECUTION_MARKET))
        db.execute("UPDATE intents SET completed=?,status=? WHERE id=?",
                   (at_text,"filled" if quantity == o["quantity"] else "partial",o["id"]))
        mark(db,day,at)
        return True

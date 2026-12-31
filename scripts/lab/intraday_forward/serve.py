"""Private research projection shared with MING. The former DESK worker is retired."""
import argparse
import json
import os
import re
import socket
import sqlite3
import subprocess
import time
from collections import Counter
from contextlib import closing
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from statistics import mean, median
from urllib.error import HTTPError, URLError
from urllib.request import Request, build_opener

from capture import DEFAULT_DB, MARKET_END, NoRedirect, connect, event, iso, now
from engine import CAPITAL, EXECUTION_MARKET, STRATEGY, apply_book, arm_intents, book_result, dt, newest_watch, observe_book, step
from pullback import LABEL as PULLBACK_LABEL, VERSION as PULLBACK_VERSION, connect_arm, latest_reviews, step_arm

DIR = Path(__file__).resolve().parent
PORT = 9014
ALERTS = ("feed_outage","feed_halted","capture_crash","capture_stalled","confirmation_outage",
          "ended_unresolved","worker_crash")

def state(db,day,arm=False,*,data_block_reasons=()):
    db.row_factory = sqlite3.Row
    def read(query, values=(day,)):
        return [dict(row) for row in db.execute(query,values)]
    account = read("SELECT * FROM account WHERE session=?")
    capture = read("SELECT * FROM monitoring WHERE session=?")
    books = read("""SELECT result,count(*) AS count FROM books WHERE substr(at,1,10)=? GROUP BY result""")
    latest_book = read("""SELECT symbol,at AS received_at,source_at,market,reported_market,phase,bid,bid_size,ask,ask_size
                 FROM books WHERE substr(at,1,10)=? AND market=? AND result='valid'
                 ORDER BY id DESC LIMIT 1""",(day,EXECUTION_MARKET))
    contract = read("SELECT market,activated FROM execution_policy WHERE session=?")
    bars = read("""SELECT count(*) AS count,min(received) AS first,max(received) AS latest FROM bars WHERE session=?""")[0]
    usable = read("SELECT lag,received FROM confirmed_bars WHERE session=? ORDER BY received")
    requests = read("SELECT kind,status,count(*) AS count,sum(bytes) AS bytes FROM requests WHERE session=? GROUP BY kind,status")
    signals = read("SELECT * FROM intents WHERE session=? ORDER BY id DESC")
    fills = read("SELECT * FROM fills WHERE session=? ORDER BY id")
    positions = read("SELECT * FROM positions WHERE session=? ORDER BY symbol")
    equity = read("SELECT at,value FROM equity WHERE session=? ORDER BY at")
    alerts = read("SELECT at,kind,detail FROM events WHERE session=? ORDER BY id DESC LIMIT 12")
    delivery = read("SELECT kind,status,at FROM delivery WHERE session=? ORDER BY at")
    peak = CAPITAL
    drawdown = 0.0
    for row in equity:
        peak = max(peak,row["value"])
        drawdown = max(drawdown,100*(peak-row["value"])/peak)
    # An entry followed by several partial exits is a single round trip.
    accumulated = {}
    results = []
    for row in fills:
        symbol = row["symbol"]
        if row["side"] == "BUY":
            accumulated[symbol] = [row["quantity"],0]
        elif symbol in accumulated:
            trade = accumulated[symbol]
            trade[0] -= row["quantity"]
            trade[1] += row["realized"]
            if trade[0] == 0:
                results.append(trade[1])
                del accumulated[symbol]
    wins = [pnl for pnl in results if pnl > 0]
    losses = [-pnl for pnl in results if pnl < 0]
    value = equity[-1]["value"] if equity else (account[0]["cash"] if account else CAPITAL)
    lag = [row["lag"] for row in usable]
    counts = Counter(row["status"] for row in signals)
    blocked = Counter(row["status"] for row in signals if row["book_reason"] in data_block_reasons)
    unfilled = counts["expired"] + counts["session_closed"] - blocked["expired"] - blocked["session_closed"]
    return {
      "session":day,"generated":iso(now()),"strategy":PULLBACK_LABEL if arm else STRATEGY,
      "strategyVersion":PULLBACK_VERSION if arm else "breakout-v1",
      "reviews":latest_reviews(db,day) if arm else [],
      "quoteContract":{**(contract[0] if contract else {}),"signalSource":"NAVER_PAY_SECURITIES/KRX/regular",
                       "latestVerifiedBook":latest_book[0] if latest_book else None},
      "capture":capture[0] if capture else None,"account":account[0] if account else None,
      "bars":bars,"confirmed":{"count":len(usable),"latest":usable[-1]["received"] if usable else None,
                              "medianLag":median(lag) if lag else None},
      "watch":[dict(row) for row in newest_watch(db,day,now())], "books":books,
      "requests":requests,"signals":signals[:40],"fills":fills[-40:][::-1],"positions":positions,
      "equity":equity,"alerts":alerts,"delivery":delivery,
      "metrics":{"value":value,"returnPct":100*(value-CAPITAL)/CAPITAL,"mdd":drawdown,
                 "signals":len(signals),"fills":len(fills),"roundTrips":len(results),
                 "unfilled":unfilled,"partial":counts["partial"],
                 **({"dataBlocked":blocked["expired"] + blocked["session_closed"] + blocked["generation_invalidated"]}
                    if data_block_reasons else {}),
                 "winRate":100*len(wins)/len(results) if results else None,
                 "payoff":mean(wins)/mean(losses) if wins and losses else None,
                 "realized":sum(row["realized"] or 0 for row in fills),
                 "fees":sum(row["fee"] for row in fills),"tax":sum(row["tax"] for row in fills),
                 "slippage":sum(row["slippage"] for row in fills),
                 "fillLag":median([row["latency"] for row in fills]) if fills else None}
    }

def telegram_config(path):
    credentials = {}
    keys = ["STOCK_MONITOR_TELEGRAM_BOT_TOKEN","STOCK_MONITOR_TELEGRAM_CHAT_ID"]
    if path:
        try:
            with path.open(encoding="utf-8-sig") as handle:
                for line in handle:
                    name,_,value = line.strip().partition("=")
                    if name in keys:
                        credentials[name] = value.strip().strip("'\"")
        except (OSError, UnicodeError):
            return None
    source = credentials if path else os.environ
    token,chat = (source.get(key,"") for key in keys)
    if re.fullmatch(r"\d{4,}:[A-Za-z0-9_-]{20,}",token) and re.fullmatch(r"-?\d+",chat):
        return token,chat
    return None

def deliver(db,day,kind,message,credentials):
    with db:
        if db.execute("""SELECT 1 FROM delivery WHERE session=?
                          AND status IN ('http_401','http_403','http_429') LIMIT 1""",(day,)).fetchone():
            return
        claim = db.execute("INSERT OR IGNORE INTO delivery VALUES (?,?,?,?)",
                           (day,kind,"claimed",iso(now()))).rowcount
    if not claim:
        return
    token,chat = credentials
    result = "uncertain"
    try:
        endpoint = "https://api.telegram.org/bot" + token + "/sendMessage"
        body = json.dumps({"chat_id":chat,"text":message},ensure_ascii=False).encode()
        req = Request(endpoint,data=body,headers={"Content-Type":"application/json"},method="POST")
        with build_opener(NoRedirect()).open(req,timeout=7) as response:
            payload = json.loads(response.read(65536))
            result = "sent" if payload.get("ok") is True else "rejected"
    except HTTPError as error:
        result = f"http_{error.code}"
        error.close()
    except (URLError,ValueError,OSError):
        pass
    with db:
        db.execute("UPDATE delivery SET status=?,at=? WHERE session=? AND kind=?",(result,iso(now()),day,kind))

def notification_window(db,day,enabled_at):
    account = db.execute("SELECT status FROM account WHERE session=?",(day,)).fetchone()
    if not account or account["status"].startswith("ended") or enabled_at.strftime("%H%M%S") >= MARKET_END:
        return None
    last_event = db.execute("SELECT COALESCE(MAX(id),0) FROM events WHERE session=?",(day,)).fetchone()[0]
    return last_event,iso(enabled_at)

def notifications(db,day,credentials,window,other=None):
    if not credentials or not window:
        return
    last_event,started = window
    data = state(db,day)
    if not data["bars"]["count"]:
        return
    placeholders = ",".join("?" for _ in ALERTS)
    rows = db.execute(f"""SELECT id,kind,at,detail FROM events WHERE session=? AND id>? AND at>=?
                         AND kind IN ({placeholders}) ORDER BY id""",(day,last_event,started,*ALERTS)).fetchall()
    for row in rows:
        deliver(db,day,f"alert-{row['id']}",
                f"[KR 장중 모의연구] 장애 · {day}\n{row['at']}\n{row['kind']} · {row['detail']}",credentials)
    if (data["account"] and data["account"]["status"].startswith("ended")
            and data["account"]["updated"] >= started):
        m=data["metrics"]
        summary = (f"[KR 장중 모의연구] {day} 종결\n확인 분봉 {data['confirmed']['count']}개\n"
                   f"돌파 · 신호 {m['signals']}건 · 체결 {m['fills']}건 · 수익률 {m['returnPct']:.3f}% · MDD {m['mdd']:.3f}% · 미청산 {len(data['positions'])}종목")
        if other:
            p=other["metrics"]
            summary += (f"\n눌림 후 반등 · 신호 {p['signals']}건 · 체결 {p['fills']}건 · "
                        f"수익률 {p['returnPct']:.3f}% · MDD {p['mdd']:.3f}% · 미청산 {len(other['positions'])}종목")
        deliver(db,day,"daily",summary,credentials)

def read_books(ledgers,day):
    watchers = {}
    for db in ledgers:
        for row in db.execute("""SELECT symbol FROM intents
                        WHERE session=? AND status='pending' AND execution_market=?
                        ORDER BY side DESC,id LIMIT 5""",(day,EXECUTION_MARKET)):
            watchers.setdefault(row["symbol"],[]).append(db)
    if not watchers:
        return
    try:
        result = subprocess.run(["node",str(DIR/"book.mjs"),*watchers],capture_output=True,
                                encoding="utf-8",timeout=2.5,check=True,creationflags=subprocess.CREATE_NO_WINDOW)
        completed = now()
        packets = json.loads(result.stdout)
    except (OSError,ValueError,subprocess.SubprocessError):
        packets = [{"symbol":symbol,"status":"reader_unavailable"} for symbol in watchers]
        completed = now()
    for pkt in packets:
        received = completed
        result = pkt["status"]
        if pkt.get("receivedAt"):
            try:
                parsed = dt(pkt["receivedAt"])
                if parsed.tzinfo is None:
                    raise ValueError("naive quote receipt")
                received = parsed.astimezone(completed.tzinfo)
            except (TypeError,ValueError):
                result = "invalid"
        elif result == "fresh":
            result = "invalid"
        for db in watchers.get(pkt["symbol"],()):
            if result == "fresh":
                apply_book(db,day,pkt,received,now())
            else:
                with db:
                    observe_book(db,pkt,result,received)
                    book_result(db,day,pkt["symbol"],result,pkt.get("timestamp"),received)

def write_close_report(path,day,data,arm=False):
    name = "close-" + (PULLBACK_VERSION + "-" if arm else "") + day + ".json"
    destination = path.with_name(name)
    temporary = destination.with_suffix(".json.tmp")
    temporary.write_text(json.dumps(data,ensure_ascii=False,indent=2),encoding="utf-8")
    temporary.replace(destination)

def worker(path,day,creds,window):
    while True:
        try:
            with closing(connect(path)) as db, closing(connect_arm(path)) as arm:
                tick = 0
                while now().date().isoformat() == day:
                    at = now()
                    step(db,day,at)
                    arm_ok = True
                    try:
                        step_arm(arm,day,at)
                        arm_intents(arm,day,now())
                    except (sqlite3.Error,OSError,KeyError,ValueError) as exc:
                        arm_ok = False
                        with db:
                            if not db.execute("""SELECT 1 FROM events WHERE session=? AND kind='worker_crash'
                                                  AND detail=?""",(day,"pullback:"+type(exc).__name__)).fetchone():
                                event(db,day,"worker_crash","pullback:"+type(exc).__name__)
                    arm_intents(db,day,now())
                    read_books((arm,db) if arm_ok else (db,),day)
                    status = db.execute("SELECT status FROM account WHERE session=?",(day,)).fetchone()[0]
                    if status.startswith("ended"):
                        baseline = state(db,day)
                        secondary = state(arm,day,arm=True) if arm_ok else None
                        if secondary:
                            write_close_report(path,day,secondary,arm=True)
                            baseline["pullback"] = {"version":PULLBACK_VERSION,"metrics":secondary["metrics"],
                                                    "status":secondary["account"]["status"]}
                        write_close_report(path,day,baseline)
                        notifications(db,day,creds,window,secondary)
                        write_close_report(path,day,{**baseline,"delivery":state(db,day)["delivery"]})
                        return
                    if tick % 30 == 0:
                        notifications(db,day,creds,window)
                    tick += 1
                    time.sleep(1)
        except (sqlite3.Error, OSError, KeyError, ValueError) as exc:
            try:
                with connect(path) as db, db:
                    if not db.execute("SELECT 1 FROM events WHERE session=? AND kind='worker_crash' AND detail=?",
                                      (day,type(exc).__name__)).fetchone():
                        event(db,day,"worker_crash",type(exc).__name__)
            except sqlite3.Error:
                pass
            time.sleep(6)
        else:
            return

def handler(path,day,credentials_available):
    class StatusPage(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.headers.get("Host","") not in {f"127.0.0.1:{PORT}",f"localhost:{PORT}"}:
                self.send_error(400)
                return
            if self.path not in {"/","/api/status","/pullback","/api/pullback/status"}:
                self.send_error(404)
                return
            if self.path in {"/","/pullback"}:
                body = (DIR/"dashboard.html").read_bytes()
                typ = "text/html"
            else:
                try:
                    arm = self.path == "/api/pullback/status"
                    with closing(connect_arm(path) if arm else connect(path)) as db:
                        payload = state(db,day,arm=arm)
                except sqlite3.Error:
                    self.send_error(503)
                    return
                payload["telegramConfigured"] = credentials_available
                payload["serverPid"] = os.getpid()
                body = json.dumps(payload,ensure_ascii=False).encode()
                typ = "application/json"
            self.send_response(200)
            self.send_header("Content-Type",typ+"; charset=utf-8")
            self.send_header("Cache-Control","no-store")
            self.send_header("Content-Length",str(len(body)))
            self.send_header("X-Content-Type-Options","nosniff")
            self.send_header("Content-Security-Policy","default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self,*args):
            return
    return StatusPage

class LocalHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = False
    allow_reuse_port = False

    def server_bind(self):
        if hasattr(socket,"SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET,socket.SO_EXCLUSIVEADDRUSE,1)
        super().server_bind()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--session",required=True)
    parser.add_argument("--db",type=Path,default=DEFAULT_DB)
    parser.add_argument("--telegram-config",type=Path)
    parser.parse_args()
    parser.error("DESK paper execution retired; only the approved MING supervisor may run the session")

if __name__ == "__main__":
    main()

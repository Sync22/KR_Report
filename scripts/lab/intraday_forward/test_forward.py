import json
import sqlite3
import tempfile
from pathlib import Path
from contextlib import closing
import unittest
from unittest.mock import patch
from datetime import datetime, timedelta
from types import SimpleNamespace

from capture import KST, SCHEMA, SOURCE, event, iso, parse_minute, resume, settle
from engine import CAPITAL, EXECUTION_MARKET, LOOKBACK, apply_book, arm_intents, fill_price, init, intent, step
from pullback import connect_arm, initialize, latest_reviews, step_arm
from serve import notification_window, notifications, read_books, state

DAY = "2026-12-15"
SYMBOL = "005930"
ANCHOR = datetime(2026,12,15,10,0,tzinfo=KST)
START = ANCHOR + timedelta(minutes=23)
SIGNAL = START + timedelta(seconds=11)

class ForwardTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)
        init(self.db,DAY,START)
        with self.db:
            self.db.execute("INSERT INTO monitoring VALUES (?,?,?,?,?)",(DAY,1,"running",iso(START),""))
            self.db.execute("INSERT INTO universe VALUES (?,?,?,?,?,?,?,?,?)",
                            (DAY,iso(START),1,SYMBOL,"삼성전자","KOSPI",10_000_000_000,1,iso(START)))

    def tearDown(self):
        self.db.close()

    def seed(self, missing=None, spike=True):
        with self.db:
            for index in range(LOOKBACK+1):
                if index == missing:
                    continue
                open_at = ANCHOR+timedelta(minutes=index)
                end_at = open_at+timedelta(minutes=1)
                received = end_at+timedelta(seconds=130)
                breakout = index == LOOKBACK and spike
                high,close,volume = (101000,100500,4000) if breakout else (100100,100000,1000)
                self.db.execute("""INSERT INTO confirmed_bars
                   (session,symbol,start,end,received,published_clock,lag,open,high,low,close,volume,cumulative_volume,source,request_id)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                   (DAY,SYMBOL,iso(open_at),iso(end_at),iso(received),iso(end_at+timedelta(minutes=2)),
                    130,100000,high,99900,close,volume,1000*index+volume,SOURCE,index+1))

    def book(self,at,market=EXECUTION_MARKET,size=99):
        return {"symbol":SYMBOL,"timestamp":iso(at),"market":market,"session":"regular",
                "source":"TOSS_SIGNED_ORDERBOOK","verified":True,"phase":None,"bid":100400,"ask":100500,"bidSize":size,"askSize":size}

    def test_signal_then_only_later_quotes_and_fees(self):
        self.seed()
        step(self.db,DAY,SIGNAL)
        arm_intents(self.db,DAY,SIGNAL)
        intent = self.db.execute("SELECT * FROM intents").fetchone()
        self.assertEqual(intent["status"],"pending")
        self.assertFalse(apply_book(self.db,DAY,self.book(SIGNAL),SIGNAL+timedelta(seconds=1),SIGNAL+timedelta(seconds=1)))
        future=SIGNAL+timedelta(seconds=2)
        self.assertFalse(apply_book(self.db,DAY,self.book(future,"KRX"),future,future))
        auction={**self.book(future),"phase":"auction"}
        self.assertFalse(apply_book(self.db,DAY,auction,future,future))
        self.assertFalse(apply_book(self.db,DAY,self.book(future),future-timedelta(seconds=1),future))
        self.assertTrue(apply_book(self.db,DAY,self.book(future,size=4),future,future))
        self.assertFalse(apply_book(self.db,DAY,self.book(future,size=4),future,future+timedelta(seconds=1)))
        self.assertEqual(self.db.execute("SELECT status FROM intents").fetchone()[0],"partial")
        fill = self.db.execute("SELECT * FROM fills").fetchone()
        self.assertEqual(fill["quantity"],4)
        self.assertEqual(fill["price"],100600)
        self.assertEqual(fill["fee"],202)
        self.assertEqual(fill["slippage"],400)
        self.assertEqual(self.db.execute("SELECT cash FROM account").fetchone()[0],CAPITAL-4*100600-202)
        self.assertEqual(fill["latency"],2.0)

    def test_receipt_must_follow_commit_checkpoint(self):
        self.seed()
        step(self.db,DAY,SIGNAL)
        boundary=SIGNAL+timedelta(seconds=2)
        self.assertFalse(apply_book(self.db,DAY,self.book(boundary),boundary,boundary))
        arm_intents(self.db,DAY,boundary)
        self.assertFalse(apply_book(self.db,DAY,self.book(boundary),boundary+timedelta(seconds=1),boundary+timedelta(seconds=1)))
        valid=boundary+timedelta(seconds=1)
        self.assertTrue(apply_book(self.db,DAY,self.book(valid),valid,valid))

    def test_missing_minute_blocks_signal(self):
        self.seed(missing=8)
        step(self.db,DAY,SIGNAL)
        arm_intents(self.db,DAY,SIGNAL)
        self.assertEqual(state(self.db,DAY)["metrics"]["signals"],0)

    def test_stale_bar_blocks_signal_and_no_signal_remains_zero(self):
        self.seed()
        step(self.db,DAY,SIGNAL+timedelta(seconds=45))
        result=state(self.db,DAY)["metrics"]
        self.assertEqual(result["signals"],0)
        self.assertEqual(result["returnPct"],0)
        self.assertIsNone(result["winRate"])

    def test_expired_then_delayed_book_does_not_fill(self):
        self.seed()
        step(self.db,DAY,SIGNAL)
        arm_intents(self.db,DAY,SIGNAL)
        late=SIGNAL+timedelta(seconds=46)
        step(self.db,DAY,late)
        self.assertFalse(apply_book(self.db,DAY,self.book(late),late,late))
        self.assertEqual(state(self.db,DAY)["metrics"]["unfilled"],1)

    def test_session_ends_with_unresolved_real_paper_position(self):
        self.seed()
        step(self.db,DAY,SIGNAL)
        arm_intents(self.db,DAY,SIGNAL)
        at=SIGNAL+timedelta(seconds=1)
        self.assertTrue(apply_book(self.db,DAY,self.book(at),at,at))
        step(self.db,DAY,ANCHOR.replace(hour=15,minute=10))
        close=ANCHOR.replace(hour=15,minute=20)
        step(self.db,DAY,close)
        result=state(self.db,DAY)
        self.assertEqual(result["account"]["status"],"ended_unresolved")
        self.assertEqual(len(result["positions"]),1)
        self.assertEqual(len(result["fills"]),1)

    def test_position_may_be_closed_and_round_trip_reported(self):
        self.seed()
        step(self.db,DAY,SIGNAL)
        arm_intents(self.db,DAY,SIGNAL)
        fill=SIGNAL+timedelta(seconds=1)
        self.assertTrue(apply_book(self.db,DAY,self.book(fill),fill,fill))
        sell=fill+timedelta(minutes=21)
        step(self.db,DAY,sell)
        arm_intents(self.db,DAY,sell)
        sell += timedelta(seconds=1)
        self.assertTrue(apply_book(self.db,DAY,self.book(sell),sell,sell))
        result=state(self.db,DAY)
        self.assertEqual(result["metrics"]["roundTrips"],1)
        self.assertEqual(result["metrics"]["winRate"],0)
        self.assertGreater(result["metrics"]["tax"],0)
        self.assertFalse(result["positions"])

    def test_single_or_changed_settlement_is_not_confirmation(self):
        feed=SimpleNamespace(db=self.db,day=DAY)
        stamp=ANCHOR
        end=stamp+timedelta(minutes=1)
        vector=(100,102,99,101,15,50)
        with self.db:
            settle(feed,SYMBOL,stamp,end,end+timedelta(minutes=1),end+timedelta(seconds=70),70,vector,1)
            self.assertEqual(self.db.execute("SELECT COUNT(*) FROM confirmed_bars").fetchone()[0],0)
            settle(feed,SYMBOL,stamp,end,end+timedelta(minutes=1),end+timedelta(seconds=95),95,vector,2)
            self.assertEqual(self.db.execute("SELECT COUNT(*) FROM confirmed_bars").fetchone()[0],0)
            settle(feed,SYMBOL,stamp,end,end+timedelta(minutes=2),end+timedelta(seconds=130),130,vector,3)
            self.assertEqual(self.db.execute("SELECT COUNT(*) FROM confirmed_bars").fetchone()[0],1)
            revised=(100,102,99,102,15,50)
            settle(feed,SYMBOL,stamp,end,end+timedelta(minutes=3),end+timedelta(seconds=190),190,revised,3)
            self.assertEqual(self.db.execute("SELECT kind FROM events").fetchone()[0],"confirmed_revision")

    def test_resume_does_not_repeat_current_minute(self):
        with self.db:
            self.db.execute("INSERT INTO requests (session,kind,requested) VALUES (?,?,?)",
                            (DAY,"minute",iso(START+timedelta(seconds=10))))
        watch, _, minute=resume(self.db,DAY,6,START+timedelta(seconds=20))
        self.assertEqual(watch[0][0],SYMBOL)
        self.assertEqual(minute,START)

    def test_ohlcv_uses_consecutive_cumulative_deltas(self):
        first={"localDateTime":"20261215100000","openPrice":100,"highPrice":102,"lowPrice":99,"currentPrice":101,
               "accumulatedTradingVolume":60}
        second={**first,"localDateTime":"20261215100100","accumulatedTradingVolume":75}
        future={**first,"localDateTime":"20261215100200","accumulatedTradingVolume":90}
        data={"code":SYMBOL,"stockExchangeType":"KRX","tradeBaseAt":"20261215","hasVolume":True,
              "marketStatus":"OPEN","tradeStop":False,"localDateTimeNow":"20261215100200",
              "priceInfos":[first,second,future]}
        bars=parse_minute(data,SYMBOL,ANCHOR+timedelta(minutes=2,seconds=9))
        self.assertEqual(len(bars),1)
        self.assertEqual(bars[0][-2],15)
        self.assertFalse(parse_minute({**data,"stockExchangeType":"NXT"},SYMBOL,ANCHOR+timedelta(minutes=2,seconds=9)))

    def test_activation_only_considers_current_events_and_close(self):
        with self.db:
            self.db.execute("INSERT INTO bars (session,symbol,start) VALUES (?,?,?)",(DAY,SYMBOL,iso(ANCHOR)))
            event(self.db,DAY,"feed_outage","earlier outage",START-timedelta(minutes=2))
        window=notification_window(self.db,DAY,START)
        with self.db:
            event(self.db,DAY,"capture_crash","older event inserted later",START-timedelta(seconds=1))
            event(self.db,DAY,"feed_halted","new outage",START+timedelta(seconds=1))
        with patch("serve.deliver") as delivery:
            notifications(self.db,DAY,object(),window)
            self.assertEqual([call.args[2] for call in delivery.call_args_list],["alert-3"])
            with self.db:
                self.db.execute("UPDATE account SET status='ended',updated=? WHERE session=?",
                                (iso(START+timedelta(hours=5)),DAY))
            notifications(self.db,DAY,object(),window)
            self.assertEqual(delivery.call_args.args[2],"daily")
        self.assertIsNone(notification_window(self.db,DAY,START+timedelta(hours=5)))

    def test_pullback_arm_ignores_replay_and_shares_a_read_only_market(self):
        self.seed()
        with tempfile.TemporaryDirectory() as directory:
            market=Path(directory)/"market.sqlite3"
            with closing(sqlite3.connect(market)) as disk:
                self.db.backup(disk)
            arm=connect_arm(market)
            try:
                initialize(arm,DAY,START)
                step_arm(arm,DAY,SIGNAL)
                self.assertEqual(state(arm,DAY,arm=True)["metrics"]["signals"],0)
                self.assertEqual(latest_reviews(arm,DAY),[])
                with self.assertRaises(sqlite3.OperationalError):
                    arm.execute("INSERT INTO feed.events(session,kind) VALUES (?,?)",(DAY,"test"))
                current=START+timedelta(minutes=1)
                end=current+timedelta(minutes=1)
                receipt=end+timedelta(seconds=40)
                at=receipt+timedelta(seconds=1)
                with closing(sqlite3.connect(market)) as market_data, market_data:
                    market_data.execute("""INSERT INTO confirmed_bars
                      (session,symbol,start,end,received,published_clock,lag,open,high,low,close,volume,cumulative_volume,source,request_id)
                      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                      (DAY,SYMBOL,iso(current),iso(end),iso(receipt),iso(receipt),40,
                       100000,100700,99800,100500,4900,100000,SOURCE,88))
                    market_data.execute("UPDATE monitoring SET heartbeat=? WHERE session=?",(iso(at),DAY))
                seq=arm.execute("SELECT max(rowid) FROM confirmed_bars").fetchone()[0]
                evidence={"knownAt":iso(current-timedelta(seconds=1)),"basisTime":iso(START),"passed":True,"version":"pullback-reclaim-v1","reason":"pullback_reclaim"}
                with patch("pullback._adapter") as adapter:
                    adapter.return_value={seq:{**evidence,"seq":seq}}
                    step_arm(arm,DAY,at)
                    self.assertEqual(adapter.call_count,1)
                arm_intents(arm,DAY,at)
                result=state(arm,DAY,arm=True)
                self.assertEqual(result["strategyVersion"],"pullback-reclaim-v1")
                self.assertEqual(result["signals"][0]["trigger"],"pullback_reclaim")
                self.assertEqual(result["metrics"]["signals"],1)
                self.assertFalse(apply_book(arm,DAY,self.book(at),at,at))
                later=at+timedelta(seconds=1)
                self.assertTrue(apply_book(arm,DAY,self.book(later,size=1),later,later))
                self.assertEqual(state(arm,DAY,arm=True)["metrics"]["fills"],1)
                with closing(sqlite3.connect(market)) as unchanged:
                    self.assertEqual(unchanged.execute("SELECT COUNT(*) FROM intents").fetchone()[0],0)
                    self.assertEqual(unchanged.execute("SELECT COUNT(*) FROM fills").fetchone()[0],0)
            finally:
                arm.close()

    def test_two_arms_read_the_same_pending_symbol_once(self):
        with tempfile.TemporaryDirectory() as directory:
            market=Path(directory)/"market.sqlite3"
            with closing(sqlite3.connect(market)) as disk:
                self.db.backup(disk)
            arm=connect_arm(market)
            try:
                initialize(arm,DAY,START)
                with self.db,arm:
                    for db in (self.db,arm):
                        intent(db,DAY,SYMBOL,"BUY",SIGNAL,None,"manual-test",100500,1,100600)
                with patch("serve.subprocess.run") as process:
                    process.return_value.stdout=json.dumps([{"symbol":SYMBOL,"status":"venue_unverified",
                                                             "timestamp":iso(SIGNAL)}])
                    with patch("serve.now",return_value=SIGNAL):
                        read_books((self.db,arm),DAY)
                    self.assertEqual(process.call_count,1)
                    self.assertEqual(process.call_args.args[0].count(SYMBOL),1)
                for db in (self.db,arm):
                    status=db.execute("SELECT book_reason,book_at,book_received FROM intents").fetchone()
                    self.assertEqual(tuple(status),("venue_unverified",iso(SIGNAL),iso(SIGNAL)))
                    self.assertEqual(db.execute("SELECT COUNT(*) FROM fills").fetchone()[0],0)
            finally:
                arm.close()

    def test_market_cutover_never_arms_or_fills_an_old_pending_intent(self):
        with self.db:
            intent(self.db,DAY,SYMBOL,"BUY",SIGNAL,None,"legacy",100500,1,100600)
            self.db.execute("UPDATE intents SET execution_market=NULL")
        arm_intents(self.db,DAY,SIGNAL)
        later=SIGNAL+timedelta(seconds=1)
        self.assertFalse(apply_book(self.db,DAY,self.book(later),later,later))
        self.assertIsNone(self.db.execute("SELECT eligible_after FROM intents").fetchone()[0])
        end=SIGNAL+timedelta(seconds=46)
        step(self.db,DAY,end)
        self.assertEqual(self.db.execute("SELECT status FROM intents").fetchone()[0],"expired")
        self.assertEqual(self.db.execute("SELECT count(*) FROM fills").fetchone()[0],0)

    def test_round_against_krx_ticks(self):
        self.assertEqual(fill_price(501000,False),500000)
        self.assertEqual(fill_price(499900,True),501000)

if __name__ == "__main__":
    unittest.main()

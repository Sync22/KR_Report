from contextlib import closing
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
import sqlite3
import unittest
from unittest.mock import patch
import hypothetical

from capture import SCHEMA, iso
from engine import BOOK_SOURCE, EXECUTION_MARKET, apply_book, arm_intents, intent
from hypothetical import MODE, qualify, open_ledger, persist_ticks, EVIDENCE_SCHEMA
from engine import dt

DAY = "2026-12-16"
AT = dt(f"{DAY}T10:02:05.500+09:00")
SYMBOL = "005930"
GENERATION = "12345678-1234-1234-1234-123456789012"

class HypotheticalBookTest(unittest.TestCase):
    def setUp(self):
        self.assertEqual(hypothetical.SYMBOLS, ())
        synthetic_scope = patch.object(hypothetical,"SYMBOLS",(SYMBOL,))
        synthetic_scope.start()
        self.addCleanup(synthetic_scope.stop)
        self.directory = TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        root = Path(self.directory.name)
        self.feed = root / "market.sqlite3"
        self.out = root / "research"
        self.out.mkdir()
        with closing(sqlite3.connect(self.feed)) as capture:
            capture.executescript(SCHEMA)
        self.ledger = open_ledger(self.out,self.feed,DAY,"smoke",AT-timedelta(minutes=1))
        self.addCleanup(self.ledger.close)
        self.snapshot = {"state":"active","generation":GENERATION,"openedAt":iso(AT-timedelta(minutes=2))}
        self.packet = {"symbol":SYMBOL,"state":"fresh_collect_only","phase":"unknown",
                       "sourceAt":iso(AT-timedelta(seconds=1)),
                       "receivedAt":iso(AT-timedelta(milliseconds=700)),
                       "bid":10000,"ask":10010,"bidSize":100,"askSize":1}

    def order(self, after):
        with self.ledger:
            intent(self.ledger,DAY,SYMBOL,"BUY",after,None,"fixture",10000,4,10050)
        arm_intents(self.ledger,DAY,after)

    def quote(self, **changes):
        return qualify({**self.packet,**changes},self.snapshot,DAY,AT,8200,8500)

    def test_clock_freshness_and_generation_gate(self):
        self.assertIsNotNone(self.quote())
        self.assertIsNone(self.quote(phase="continuous"))
        self.assertIsNone(self.quote(bid=10011))
        self.assertIsNone(self.quote(askSize=0))
        self.assertIsNone(self.quote(sourceAt=iso(AT-timedelta(seconds=5))))
        self.assertIsNone(self.quote(sourceAt=iso(AT+timedelta(seconds=1))))
        self.assertIsNone(qualify(self.packet,{**self.snapshot,"state":"generation_changed"},DAY,AT,8200,8500))
        self.assertIsNone(qualify(self.packet,self.snapshot,DAY,AT,8200,9700))

    def test_phase_unknown_only_in_research_and_only_later_source(self):
        self.order(AT-timedelta(milliseconds=800))
        q=self.quote()
        self.assertFalse(apply_book(self.ledger,DAY,q,dt(q["receivedAt"]),AT,hypothetical=True))
        self.assertEqual(self.ledger.execute("SELECT book_reason FROM intents").fetchone()[0],"before_signal")
        q=self.quote(sourceAt=iso(AT-timedelta(milliseconds=750)))
        formal = {**q,"source":BOOK_SOURCE,"market":EXECUTION_MARKET}
        self.assertFalse(apply_book(self.ledger,DAY,formal,dt(q["receivedAt"]),AT))
        self.assertTrue(apply_book(self.ledger,DAY,q,dt(q["receivedAt"]),AT,hypothetical=True))
        self.assertFalse(apply_book(self.ledger,DAY,q,dt(q["receivedAt"]),AT,hypothetical=True))
        fill=self.ledger.execute("SELECT * FROM fills").fetchone()
        self.assertEqual(fill["quantity"],1)
        self.assertGreater(fill["fee"],0)
        self.assertGreater(fill["slippage"],0)
        self.assertEqual(self.ledger.execute("SELECT status FROM intents").fetchone()[0],"partial")
        with self.ledger:
            self.ledger.execute("UPDATE book_research_manifest SET mode='ordinary'")
        with self.assertRaises(ValueError):
            apply_book(self.ledger,DAY,q,dt(q["receivedAt"]),AT,hypothetical=True)

    def test_quote_ages_out_while_strategy_is_running(self):
        self.order(AT-timedelta(seconds=2))
        q=self.quote()
        later=AT+timedelta(seconds=3.3)
        self.assertLess((later-dt(q["receivedAt"])).total_seconds(),4.01)
        self.assertFalse(apply_book(self.ledger,DAY,q,dt(q["receivedAt"]),later,hypothetical=True))
        self.assertEqual(self.ledger.execute("SELECT COUNT(*) FROM fills").fetchone()[0],0)

    def test_quote_cannot_start_at_1520(self):
        close=dt(f"{DAY}T15:20:00+09:00")
        snapshot={**self.snapshot,"openedAt":iso(close-timedelta(minutes=2))}
        book={**self.packet,"sourceAt":iso(close),"receivedAt":iso(close+timedelta(seconds=0.3))}
        self.assertIsNone(qualify(book,snapshot,DAY,close+timedelta(seconds=1),8200,8500))

    def test_late_quote_expired_intent_and_deduplicated_ticks(self):
        self.order(AT-timedelta(seconds=46))
        q=self.quote()
        self.assertFalse(apply_book(self.ledger,DAY,q,dt(q["receivedAt"]),AT,hypothetical=True))
        with closing(sqlite3.connect(":memory:")) as proof:
            proof.executescript(EVIDENCE_SCHEMA)
            persist_ticks(proof,[q,q])
            self.assertEqual(proof.execute("SELECT COUNT(*) FROM ticks").fetchone()[0],1)
            self.assertLess(dt(q["receivedAt"]),dt(q["receivedUpper"]))

if __name__=="__main__":
    unittest.main()

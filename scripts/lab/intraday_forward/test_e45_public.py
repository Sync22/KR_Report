"""Synthetic E+45 capture/readback regressions; no real HTTP."""
import datetime as dt,json,sqlite3,sys,tempfile,unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parent))
import capture as c
import minute_signal_observer as obs
D="2026-12-30"; E=dt.datetime.fromisoformat(D+"T14:32:00+09:00"); SYNTHETIC_SYMBOLS=("100001","100002","100003","100004","100005","100006"); S=SYNTHETIC_SYMBOLS[-2]
def t(seconds):return E+dt.timedelta(seconds=seconds)
def payload(at, invalid=False):
    row=lambda start,total:dict(localDateTime=start.strftime("%Y%m%d%H%M%S"),openPrice=100,highPrice=105,lowPrice=99,currentPrice=101,accumulatedTradingVolume=total)
    return dict(code=S,stockExchangeType="KRX",tradeBaseAt="20261230",hasVolume=True,marketStatus="OPEN",tradeStop=False,localDateTimeNow=at.strftime("%Y%m%d%H%M%S") if not invalid else "BAD",priceInfos=[row(t(-120),1000),row(t(-60),1050)])
def add(db,delay=10,invalid=False):
    at=t(delay)
    class Response:
        status=200
        def open(self,req,timeout):assert timeout==6;return self
        def __enter__(self):return self
        def __exit__(self,*args):return False
        def read(self,n):return json.dumps(payload(at,invalid)).encode()
    f=c.Feed(db,D);f.opener=Response()
    ticks=iter([at-dt.timedelta(milliseconds=100),at])
    with patch.object(c,"now",lambda:next(ticks,at+dt.timedelta(milliseconds=25))):
        return c.capture_bars(f,S)
class Calls(unittest.TestCase):
    def setUp(self):
        self.capture_symbols=patch.object(c,"MING_SYMBOLS",SYNTHETIC_SYMBOLS);self.capture_symbols.start();self.addCleanup(self.capture_symbols.stop)
        self.observer_symbols=patch.object(obs,"MING_SYMBOLS",SYNTHETIC_SYMBOLS);self.observer_symbols.start();self.addCleanup(self.observer_symbols.stop)
        self.d=tempfile.TemporaryDirectory();self.root=Path(self.d.name)
        self.feed=self.root/"feed.db";self.receipt=self.root/"receipts.db"
        self.db=c.connect(self.feed);self.db.executescript(c.SCHEMA)
    def tearDown(self):self.db.close();self.d.cleanup()
    def read(self,seconds):
        with patch.object(c,"now",lambda:t(seconds)),patch.object(obs,"capture_now",lambda:t(seconds)):
            return obs.record_provisional_observation(self.feed,self.receipt,D,t(seconds))
    def count(self):
        if not self.receipt.exists():return 0
        with closing(sqlite3.connect(self.receipt)) as db:return db.execute("select count(*) from receipts").fetchone()[0]
    def test_actual_capture_to_independent_receipt_without_watchlist_or_ws(self):
        self.assertEqual(add(self.db),1)
        self.assertEqual(self.read(11)["stored"],1)
        self.assertEqual(self.read(44)["stored"],0)
        self.assertEqual(self.count(),1)
        with closing(sqlite3.connect(self.receipt)) as db:
            row=db.execute("select request_id,received_at,commit_completed_at,consumer_read_completed_at,e45_consumer_ready,fill_eligible,formal_ab_eligible from receipts").fetchone()
        self.assertEqual(row,(1,c.iso(t(10)),c.iso(t(10.025)),c.iso(t(11)),1,0,0))
        self.assertEqual(self.db.execute("select count(*) from confirmed_bars").fetchone()[0],0)
    def test_changed_receipt_identity_is_explicit_conflict_not_overwritten(self):
        add(self.db)
        self.assertEqual(self.read(11)["stored"],1)
        with closing(sqlite3.connect(self.receipt)) as r:
            with r:r.execute("update receipts set request_id=99")
        result=self.read(12)
        self.assertEqual(result["state"],"RECEIPT_CONFLICT")
        self.assertEqual(result["conflicts"],1)
        with closing(sqlite3.connect(self.receipt)) as r:
            self.assertEqual(r.execute("select request_id,consumer_read_completed_at from receipts").fetchone(),(99,c.iso(t(11))))
    def test_provider_clock_must_match_original_stored_bar(self):
        add(self.db)
        with self.db:self.db.execute("update minute_poll_observations set provider_clock=?",(t(9).strftime("%Y%m%d%H%M%S"),))
        self.assertEqual(self.read(11)["stored"],0)
    def test_late_consumer_read_remains_late(self):
        add(self.db)
        self.assertEqual(self.read(45.001)["stored"],1)
        with closing(sqlite3.connect(self.receipt)) as db:
            self.assertEqual(db.execute("select e45_consumer_ready,fill_eligible from receipts").fetchone(),(0,0))
    def test_legacy_without_poll_receipt_not_promoted(self):
        add(self.db)
        self.db.execute("delete from minute_poll_observations");self.db.commit()
        self.assertEqual(self.read(11)["stored"],0)
        self.assertEqual(self.count(),0)
    def test_tampered_fill_flag_rejected(self):
        add(self.db)
        self.db.execute("update minute_poll_observations set fill_eligible=1");self.db.commit()
        self.assertEqual(self.read(11)["stored"],0);self.assertEqual(self.count(),0)
    def test_faulty_provider_clock_is_rejected(self):
        add(self.db)
        self.db.execute("update minute_poll_observations set provider_clock='20991231120000'");self.db.commit()
        self.assertEqual(self.read(11)["stored"],0)
    def test_receipt_storage_failure_does_not_change_raw_or_formal(self):
        add(self.db);before=self.feed.read_bytes()
        self.receipt=self.root/"missing-folder"/"receipts.db"
        self.assertEqual(self.read(11)["state"],"RECEIPT_IO_UNAVAILABLE")
        self.assertEqual(self.feed.read_bytes(),before)
        self.assertEqual(self.db.execute("select count(*) from bars").fetchone()[0],1)

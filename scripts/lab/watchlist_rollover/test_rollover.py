from datetime import datetime
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import rollover as r

def seed(root, day="2026-12-22", symbols=None):
    data={"enabled":True,"session":day,"symbols":r.SYMBOLS if symbols is None else symbols}
    raw=(json.dumps(data, ensure_ascii=True, indent=2)+"\r\n").encode()
    (root/r.WATCH).write_bytes(raw)
    return raw

class Tests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.root=Path(self.tmp.name)
        self.clock=datetime.fromisoformat("2026-12-23T08:40:00+09:00")
        self.raw=seed(self.root)
    def tearDown(self):
        self.tmp.cleanup()
    def result(self, at=None):
        return r.apply(self.root, at or self.clock)
    def unchanged(self):
        self.assertEqual((self.root/r.WATCH).read_bytes(),self.raw)
        self.assertFalse(list(self.root.glob("*.backup")))
        self.assertFalse(list(self.root.glob("*.tmp")))
    def test_native_atomic_and_repeat(self):
        state,bak=self.result()
        self.assertEqual(state,"DATE_ROLLED")
        self.assertEqual((self.root/bak).read_bytes(),self.raw)
        self.assertEqual((self.root/r.WATCH).read_bytes(),self.raw.replace(b"2026-12-22",b"2026-12-23",1))
        self.assertEqual(self.result(),("CURRENT_DAY_ENTRY_PRESERVED",None))
        self.assertEqual(len(list(self.root.glob("*.backup"))),1)
    def test_current_day_manual_preserved(self):
        self.raw=seed(self.root,"2026-12-23",["011111"])
        self.assertEqual(self.result()[0],"MANUAL_OR_INVALID_WATCHLIST_PRESERVED")
        self.unchanged()
    def test_stale_manual_preserved(self):
        self.raw=seed(self.root,symbols=["011111"])
        self.assertEqual(self.result()[0],"MANUAL_OR_INVALID_WATCHLIST_PRESERVED")
        self.unchanged()
    def test_weekend_holiday_and_stop_preserved(self):
        for d in ("2026-12-25","2026-12-26","2026-12-31","2027-01-04"):
            self.assertEqual(self.result(datetime.fromisoformat(d+"T08:40:00+09:00"))[0],"NOT_APPROVED_SESSION")
            self.unchanged()
    def test_window_bounded(self):
        for h in ("08:34:59","08:45:01","12:04:40"):
            self.assertEqual(self.result(datetime.fromisoformat("2026-12-23T"+h+"+09:00"))[0],"OUTSIDE_PREOPEN_WINDOW")
            self.unchanged()
    def test_even_disabled_current_slot_conflict(self):
        p=self.root/r.SLOT; raw=b'{"session":"2026-12-23","enabled":false}'; p.write_bytes(raw)
        self.assertEqual(self.result()[0],"CURRENT_OR_FUTURE_SLOT")
        self.assertEqual(p.read_bytes(),raw);self.unchanged()
    def test_current_owner_conflict(self):
        p=self.root/"shadow-ws-owner-2026-12-23.json";p.write_bytes(b"{}")
        self.assertEqual(self.result()[0],"CURRENT_OWNER")
        self.assertEqual(p.read_bytes(),b"{}");self.unchanged()
    def test_current_socket_conflict(self):
        p=self.root/r.STATUS
        raw=b'{"session":"2026-12-23","subscriptions":1,"generation":"not-ours","reason":"connected"}';p.write_bytes(raw)
        self.assertEqual(self.result()[0],"WS_ACTIVE_OR_CONFLICT")
        self.assertEqual(p.read_bytes(),raw);self.unchanged()
    def test_current_auth_revoked_conflict_preserved(self):
        p=self.root/r.STATUS
        raw=b'{"session":"2026-12-23","subscriptions":0,"generation":null,"reason":"auth_revoked"}';p.write_bytes(raw)
        self.assertEqual(self.result()[0],"WS_ACTIVE_OR_CONFLICT")
        self.assertEqual(p.read_bytes(),raw);self.unchanged()
    def test_stale_slot_unchanged_and_current_idle_allowed(self):
        p=self.root/r.SLOT; raw=b'{"session":"2026-12-18","enabled":true}'; p.write_bytes(raw)
        (self.root/r.STATUS).write_text('{"session":"2026-12-23","subscriptions":0,"generation":null,"reason":"watchlist_required"}')
        self.assertEqual(self.result()[0],"DATE_ROLLED")
        self.assertEqual(p.read_bytes(),raw)
    def test_v3_midnight_current_day_outside_window_is_idle(self):
        status = dict(session="2026-12-23", reason="outside_window", http=None,
                      checkedAt="2026-12-22T23:39:59.967Z", lastPublishedAt=None,
                      subscriptions=0, generation=None, ackAt=None, pongAt=None,
                      freshSymbols=[], admissionBasis=None, pid=18468)
        (self.root/r.STATUS).write_text(json.dumps(status))
        state, backup = self.result()
        self.assertEqual(state, "DATE_ROLLED")
        self.assertEqual((self.root/backup).read_bytes(), self.raw)
        self.assertEqual((self.root/r.WATCH).read_bytes(),
                         self.raw.replace(b"2026-12-22", b"2026-12-23", 1))

    def test_v3_outside_window_label_never_overrides_active_evidence(self):
        quiet = dict(session="2026-12-23", reason="outside_window", subscriptions=0,
                     generation=None, lastPublishedAt=None)
        for mutation in (dict(subscriptions=1), dict(generation="active"),
                         dict(lastPublishedAt="2026-12-22T23:39:57Z"),
                         dict(reason="unverified_socket_close_hold")):
            with self.subTest(mutation=mutation):
                (self.root/r.STATUS).write_text(json.dumps(dict(quiet, **mutation)))
                self.assertEqual(self.result(), ("WS_ACTIVE_OR_CONFLICT", None))
                self.unchanged()

    def test_conflict_arriving_after_stage(self):
        with patch.object(r,"conflict",side_effect=[None,"CURRENT_OWNER"]):
            self.assertEqual(self.result()[0],"CURRENT_OWNER")
        self.unchanged()
    def test_manual_change_arriving_after_stage(self):
        touched=seed
        def call(root,today):
            if call.seen:
                touched(root,symbols=["111111"])
            call.seen=True
        call.seen=False
        with patch.object(r,"conflict",side_effect=call):
            self.assertEqual(self.result()[0],"WATCHLIST_CHANGED_DURING_ROLLOVER")
        self.assertIn(b"111111",(self.root/r.WATCH).read_bytes())
        self.assertFalse(list(self.root.glob("*.tmp")))
        self.assertFalse(list(self.root.glob("*.backup")))

if __name__=="__main__":
    unittest.main()

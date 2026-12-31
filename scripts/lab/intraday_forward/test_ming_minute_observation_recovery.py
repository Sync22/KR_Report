from datetime import datetime
import unittest
from ming_minute_observation_recovery import admission
T=datetime.fromisoformat("2026-12-22T12:05:20+09:00")
CAL={"sessions":[{"date":"2026-12-22","open_at":"2026-12-22T09:00:00+09:00","close_at":"2026-12-22T15:30:00+09:00"}]}
WATCH={"session":"2026-12-22","enabled":True,"symbols":["005930","000660"]}
BAD={"session":"2026-12-22","checkedAt":"2026-12-22T12:05:09+09:00","state":"PARTIAL_FAILURE","saved":0,"newBars":0}
class Test(unittest.TestCase):
    def test_fresh_failed_bucket_eligible(self):
        self.assertEqual(admission(T,CAL,WATCH,BAD),"NAVER_OBSERVATION_READY")
    def test_live_toss_saved_blocks_ballback(self):
        self.assertEqual(admission(T,CAL,WATCH,BAD|{"newBars":3}),"TOSS_ALREADY_HANDLING")
    def test_stale_toss_no_authority(self):
        self.assertEqual(admission(T,CAL,WATCH,BAD|{"checkedAt":"2026-12-22T12:00:09+09:00"}),"WAIT_TOSS_BUCKET")
    def test_unapproved_watch_blocks_data_read(self):
        self.assertEqual(admission(T,CAL,WATCH|{"symbols":["005930"]},BAD),"NOT_IN_APPROVED_WATCH")
    def test_after_cutoff(self):
        self.assertEqual(admission(datetime.fromisoformat("2026-12-22T15:20:00+09:00"),CAL,WATCH,BAD),"OUTSIDE_MARKET")
    def test_unknown_calendar(self):
        self.assertEqual(admission(T,{},WATCH,BAD),"NO_VERIFIED_SESSION")
if __name__=="__main__": unittest.main()

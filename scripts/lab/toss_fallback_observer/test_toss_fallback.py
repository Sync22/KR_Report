from datetime import date
import unittest
from toss_fallback import plan, normalize
from unittest.mock import patch
import toss_fallback as lane

class Test(unittest.TestCase):
    def test_switches_on_no_official_with_exact_prev(self):
        cal={"sessions":[{"date":"2026-12-21"},{"date":"2026-12-22"}]}
        x=plan(cal,{"reportDate":"2026-12-22","admission":{"basisDate":"2026-12-21","krxBasisProvider":{"KOSPI":{"httpStatus":401}}}},date(2026,12,22))
        self.assertEqual(x["basisDate"],"2026-12-21")
        self.assertEqual(x["state"],"TOSS_LEGACY_FORMAL_RUN_REQUIRED")
    def test_does_not_switch_with_both_official(self):
        cal={"sessions":[{"date":"2026-12-21"},{"date":"2026-12-22"}]}
        x=plan(cal,{"reportDate":"2026-12-22","admission":{"basisDate":"2026-12-21","validatedBasisMarkets":["KOSPI","KOSDAQ"]}},date(2026,12,22))
        self.assertEqual(x["state"],"OFFICIAL_KRX_AVAILABLE")
    def test_holiday_no_provider(self):
        x=plan({"sessions":[{"date":"2026-12-22"}]}, {}, date(2026,12,25))
        self.assertEqual(x["state"],"NO_VERIFIED_SESSION")
    def test_filter_date_and_bad_rows(self):
        good={"timestamp":"2026-12-21T00:00:00+09:00","currency":"KRW","openPrice":"10","highPrice":"13","lowPrice":"9","closePrice":"12","volume":"40"}
        stale={**good,"timestamp":"2026-12-20T00:00:00+09:00"}
        wrong={**good,"lowPrice":"14"}
        payload={"available":True,"adjusted":True,"items":[{"symbol":"034730","candles":[good,stale]},{"symbol":"012330","candles":[wrong]}]}
        x=normalize(200,payload,"2026-12-21")
        self.assertEqual(x["observedSymbols"],1)
        self.assertEqual(x["executionAllowed"],False)
        self.assertEqual(x["state"],"TOSS_FALLBACK_OBSERVED")
    def test_upstream_401_does_not_retry_or_hide(self):
        x=normalize(502,{"upstream_status":401},"2026-12-21")
        self.assertEqual(x["state"],"TOSS_EXISTING_SESSION_REJECTED")
        self.assertEqual(x["observedSymbols"],0)
        self.assertFalse(x["executionAllowed"])

    def test_public_executor_has_no_provider_transport(self):
        self.assertEqual(lane.fetch("2026-12-21")["state"], "TOSS_PUBLIC_EXECUTOR_UNARMED")
        self.assertFalse(lane.fetch("2026-12-21")["executionAllowed"])


if __name__=="__main__": unittest.main()

from datetime import datetime
import tempfile
import unittest
from pathlib import Path
from stock_monitor.notify.market_evidence import parse_naver_index, parse_naver_flow, parse_preliminary, save

AT=datetime.fromisoformat("2026-12-22T16:05:30+09:00")
class EvidenceTests(unittest.TestCase):
 def test_exact_index(self):
  a={"itemCode":"KOSPI","localTradedAt":"2026-12-22T16:05:00+09:00","marketStatus":"CLOSE","closePrice":"3,000","fluctuationsRatio":"-1.0"}
  self.assertEqual(parse_naver_index(a,"KOSPI",AT)["status"],"CLOSE_INDICATIVE")
  self.assertIsNone(parse_naver_index(a,"KOSDAQ",AT))
  self.assertIsNone(parse_naver_index(a,"KOSPI",AT.replace(hour=17)))
 def test_scope_not_per_market_and_no_fabricated_time(self):
  p={"isSuccess":True,"result":{"fromDate":"20261222","toDate":"20261222","items":[{"investorType":"foreigner","buyAmount":"20","sellAmount":"25","netBuyAmount":-5}]}}
  a=parse_naver_flow(p,AT);self.assertEqual(a["scope"],"KRX_AGGREGATE");self.assertIsNone(a["sourceAt"])
  p["result"]["items"][0]["netBuyAmount"]=0
  self.assertIsNone(parse_naver_flow(p,AT))
 def test_actual_phase_never_final(self):
  p={"version":1,"date":"2026-12-22","kospi":{"value":-2.2,"capturedAt":"2026-12-22T07:05:23Z"},"foreignFlow":{"value":-50,"capturedAt":"2026-12-22T07:05:24Z","sourceAt":"2026-12-22T07:04:32Z"}}
  o=parse_preliminary(p,AT)
  self.assertEqual(len(o),2)
  self.assertTrue(all(x["status"]=="PRELIMINARY" for x in o))
  self.assertFalse(parse_preliminary(p,AT.replace(day=23)))
 def test_preserve_last_verified_not_as_success(self):
  with tempfile.TemporaryDirectory() as d:
   data={"market":"KOSPI","source":"NAVER_PAY_SECURITIES"}
   p=save(Path(d),AT,[data]); self.assertTrue(p.exists())
   p=save(Path(d),AT.replace(minute=6),[]); self.assertIn("NO_VALID_EVIDENCE",p.read_text())
   self.assertTrue((Path(d)/"2026-12-22__161530.json").exists() or len(list(Path(d).glob("*.json")))==2)

class AuditRegressions(unittest.TestCase):
 def test_malformed_status_never_raises(self):
  for weird in ([], {}, ["OPEN"], {"state":"OPEN"}):
   p={"itemCode":"KOSPI","localTradedAt":"2026-12-22T16:05:00+09:00","marketStatus":weird,"closePrice":"3000","fluctuationsRatio":"-1"}
   self.assertIsNone(parse_naver_index(p,"KOSPI",AT))
 def test_prior_day_provisional_time_rejected(self):
  p={"version":1,"date":"2026-12-22","kospi":{"value":2,"capturedAt":"2026-12-22T16:05:00+09:00","sourceAt":"2026-12-21T16:04:00+09:00"}}
  self.assertEqual(parse_preliminary(p,AT),[])
 def test_failure_logging_sanitized(self):
  import ast
  s=(Path(__file__).resolve().parents[1] / "src" / "stock_monitor" / "notify" / "paper_briefing.py").read_text(encoding="utf-8")
  tree=ast.parse(s)
  calls=[n for n in ast.walk(tree) if isinstance(n,ast.Call) and getattr(n.func,"attr",None)=="warning" and isinstance(n.args[0],ast.Constant) and n.args[0].value.startswith("market_evidence_save_failed")]
  self.assertEqual(len(calls),1)
  self.assertEqual([ast.unparse(i) for i in calls[0].args[1:]],["type(exc).__name__","len(typed)"])
 def test_extreme_valid_iso_time_cannot_break_briefing(self):
  p={"itemCode":"KOSPI","localTradedAt":"9999-12-31T23:59:59Z","marketStatus":"CLOSE","closePrice":"3000","fluctuationsRatio":"-1"}
  self.assertIsNone(parse_naver_index(p,"KOSPI",AT))
  self.assertIsNotNone(parse_naver_index(dict(p,localTradedAt="2026-12-22T16:05:00+09:00"),"KOSPI",AT))

import json, os, tempfile, unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stdout
from datetime import datetime, timezone
from io import StringIO
from pathlib import Path
from threading import Event
from unittest.mock import Mock, patch
from scripts.lab import paper_watchdog

inspect = paper_watchdog.inspect

TODAY="2026-12-14"
BASIS="2026-12-11"
AM=datetime.fromisoformat(TODAY+"T09:03:00+09:00")
PM=datetime.fromisoformat(TODAY+"T15:55:00+09:00")

def run_cli(args, result, sender, *, authorized_fixture=True, user="SYNTHETIC_OPERATOR", host="SYNTHETIC_DEVELOPMENT"):
    output = StringIO()
    with patch.object(paper_watchdog, "inspect", return_value=result), \
            patch.object(paper_watchdog, "send_telegram_message", sender), \
            patch.object(paper_watchdog.socket, "gethostname", return_value=host), \
            patch.object(paper_watchdog.getpass, "getuser", return_value=user), \
            patch.object(paper_watchdog, "_authorized_sender", return_value=authorized_fixture), \
            patch.dict(os.environ, {"STOCK_MONITOR_TEST_WORKSPACE":str(Path(args[args.index("--settings") + 1]).parent)}), \
            redirect_stdout(output):
        code = paper_watchdog.main(args)
    return code, json.loads(output.getvalue())

class WatchdogTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.p=Path(self.temp.name)
        self.settings={"state_dir":str(self.p),"calendar":{"sessions":[
            {"date":BASIS,"open_at":BASIS+"T09:00:00+09:00","close_at":BASIS+"T15:30:00+09:00"},
            {"date":TODAY,"open_at":TODAY+"T09:00:00+09:00","close_at":TODAY+"T15:30:00+09:00"}],
            "closed_dates":["2026-12-25"]}}
        self.put("settings.json",self.settings)
    def put(self,name,data):
        path=self.p/name
        path.parent.mkdir(exist_ok=True,parents=True)
        path.write_text(json.dumps(data),encoding="utf-8")
    def receipt(self,phase,status=None,arms=None,day=TODAY):
        morning = phase=="morning"
        return {"schema_version":1,"date":day,"phase":phase,
                "status":status or ("FROZEN" if morning else "PENDING_OFFICIAL_PRICES"),
                "started_at":day+("T08:45:00+09:00" if morning else "T15:45:00+09:00"),
                "finished_at":day+("T08:48:00+09:00" if morning else "T15:46:00+09:00"),
                "arms":arms or {arm: "FROZEN" if morning else "PENDING" for arm in ("A","B")}}
    def ledger(self, missing=False, partial=False, *, day=TODAY, basis=BASIS, b_scheduled=True):
        def row(arm):
            return {"date":day,"strategy":arm,"frozen_at":day+"T08:47:00+09:00",
                    "entry_review":"INPUT_MISSING" if missing else ("REVIEWED" if arm=="A" or b_scheduled else "NOT_SCHEDULED"),
                    "holdings_review":"REVIEWED","basis":{"date":basis},"frozen_orders":[],"reconciliation":{"status":"PENDING"}}
        self.put("forward.json",{"mode":"FORWARD_PAPER","_paper_forward_ab":{"environment":"DESK_LOCAL_FORWARD"},"days":[row("A")]+([] if partial else [row("B")])})
        self.put(f"evidence/{day}.json",{"date":day,"basis_day":basis,"checked_at":day+"T08:46:00+09:00",
                                        "eligibility":{"000010":{"status":"CLEAR"}}})
        states = {"A":"INPUT_MISSING" if missing else "FROZEN",
                  "B":"MISSING" if partial else "INPUT_MISSING" if missing else "FROZEN" if b_scheduled else "NOT_SCHEDULED"}
        self.put(f"runs/{day}__morning.json",self.receipt("morning",arms=states,day=day))
        self.put(f"runs/{day}__after-close.json",self.receipt("after-close",day=day))
    def status(self,phase="morning",clock=AM):
        return inspect(self.p/"settings.json",phase,clock)
    def test_missing_freeze_and_evidence_are_distinct(self):
        self.assertIn("FREEZE_MISSING",self.status()["issues"])
        self.assertIn("ELIGIBILITY_MISSING",self.status()["issues"])
    def test_numeric_parser_failure_is_not_no_rows(self):
        self.put(f"attempts/{TODAY}__{BASIS}__kosdaq.receipt.json",{"market":"KOSDAQ","run_day":TODAY,"business_date":BASIS,"status":"INVALID_MARKET_ROWS"})
        self.assertIn("KRX_KOSDAQ_INVALID_MARKET_ROWS",self.status()["issues"])
    def test_normal_zero_orders_and_b_no_new_entry(self):
        self.ledger()
        self.assertEqual(self.status()["status"],"OK")
        tue="2026-12-15"
        self.settings["calendar"]["sessions"].append({"date":tue,"open_at":tue+"T09:00:00+09:00",
                                                     "close_at":tue+"T15:30:00+09:00"})
        self.put("settings.json",self.settings)
        self.ledger(day=tue,basis=TODAY,b_scheduled=False)
        self.assertEqual(self.status(clock=datetime.fromisoformat(tue+"T09:03:00+09:00"))["status"],"OK")
    def test_two_arms_partial_and_input_missing(self):
        self.ledger(missing=True,partial=True)
        self.assertIn("ARM_MISSING",self.status()["issues"])
        self.assertIn("ARM_INPUT_MISSING",self.status()["issues"])
    def test_expected_next_day_price_wait_is_not_error(self):
        self.ledger()
        self.put(f"observations/{TODAY}.json",{"date":TODAY,"status":"PENDING_OFFICIAL_PRICES","observed_at":TODAY+"T15:46:00+09:00"})
        self.assertEqual(self.status("after-close",PM)["status"],"WAIT_OFFICIAL")
    def test_missing_close_observation_is_error(self):
        self.ledger()
        self.assertIn("CLOSE_RECORD_MISSING",self.status("after-close",PM)["issues"])
    def test_holiday_is_skipped(self):
        self.assertEqual(self.status("morning",datetime.fromisoformat("2026-12-25T09:03:00+09:00"))["status"],"SKIP")
    def test_early_read_does_not_claim_missing(self):
        self.assertEqual(self.status("morning",datetime.fromisoformat(TODAY+"T08:46:00+09:00"))["status"],"TOO_EARLY")
    def test_malformed_ledger_not_no_trades(self):
        self.ledger()
        (self.p/"forward.json").write_text("{",encoding="utf-8")
        self.assertIn("LEDGER_INVALID",self.status()["issues"])

    def test_wrong_phase_or_day_receipts_are_invalid(self):
        self.ledger()
        self.put(f"runs/{TODAY}__morning.json", self.receipt("after-close"))
        self.assertIn("MORNING_JOB_INVALID", self.status()["issues"])

    def test_market_receipt_accepts_producer_business_date(self):
        self.put(f"attempts/{TODAY}__{BASIS}__kosdaq.receipt.json", {
            "market":"KOSDAQ", "run_day":TODAY, "business_date":BASIS, "status":"NO_ROWS",
        })
        issues = self.status()["issues"]
        self.assertIn("KRX_KOSDAQ_NO_ROWS", issues)
        self.assertNotIn("KRX_KOSDAQ_RECEIPT_INVALID", issues)

    def test_market_receipt_accepts_legacy_basis_day(self):
        self.put(f"attempts/{TODAY}__{BASIS}__kosdaq.receipt.json", {
            "market":"KOSDAQ", "run_day":TODAY, "basis_day":BASIS, "status":"NO_ROWS",
        })
        issues = self.status()["issues"]
        self.assertIn("KRX_KOSDAQ_NO_ROWS", issues)
        self.assertNotIn("KRX_KOSDAQ_RECEIPT_INVALID", issues)

    def test_conflicting_market_receipt_business_dates_are_invalid(self):
        self.put(f"attempts/{TODAY}__{BASIS}__kosdaq.receipt.json", {
            "market":"KOSDAQ", "run_day":TODAY, "business_date":BASIS, "basis_day":TODAY,
            "status":"NO_ROWS",
        })
        self.assertIn("KRX_KOSDAQ_RECEIPT_INVALID", self.status()["issues"])

    def test_late_and_partial_job_are_alerts_even_if_process_exit_is_zero(self):
        self.ledger(partial=True)
        job = self.receipt("morning", "FROZEN_PARTIAL")
        job["finished_at"] = TODAY+"T09:00:00+09:00"
        job["arms"]["B"] = "MISSING"
        self.put(f"runs/{TODAY}__morning.json",job)
        result = self.status()
        self.assertEqual(result["status"], "ALERT")
        self.assertIn("MORNING_JOB_OUTSIDE_WINDOW",result["issues"])
        self.assertIn("MORNING_JOB_FROZEN_PARTIAL",result["issues"])
        self.assertEqual(result["arms"]["B"],"MISSING")

    def test_after_close_execution_finishing_after_the_watchdog_deadline_is_late(self):
        self.ledger()
        job = self.receipt("after-close")
        job["finished_at"] = TODAY+"T15:56:00+09:00"
        self.put(f"runs/{TODAY}__after-close.json",job)
        self.put(f"observations/{TODAY}.json",{"date":TODAY,"status":"PENDING_OFFICIAL_PRICES",
                                              "observed_at":TODAY+"T15:56:00+09:00"})
        result = self.status("after-close",datetime.fromisoformat(TODAY+"T16:00:00+09:00"))
        self.assertIn("CLOSE_JOB_LATE",result["issues"])

    def test_after_close_no_frozen_day_reports_job_status(self):
        self.put(f"runs/{TODAY}__after-close.json", self.receipt("after-close","NO_FROZEN_DAY"))
        self.assertIn("CLOSE_JOB_NO_FROZEN_DAY",self.status("after-close",PM)["issues"])

    def test_alert_delivery_uses_one_plain_text_callback_and_skips_normal_states(self):
        from unittest.mock import Mock
        from scripts.lab.paper_watchdog import deliver_alert

        sender = Mock()
        for status in ("OK", "WAIT_OFFICIAL", "SKIP", "TOO_EARLY"):
            self.assertFalse(deliver_alert({"status":status},sender))
        sender.assert_not_called()
        result = {"status":"ALERT","date":TODAY,"phase":"morning","issues":["ARM_INPUT_MISSING"],
                  "arms":{"A":"INPUT_MISSING","B":"FROZEN"},"diagnostic":"<secret>&raw"}
        self.assertTrue(deliver_alert(result,sender))
        sender.assert_called_once_with(f"KR_Report paper | {TODAY} KST | morning\nARM_INPUT_MISSING\nA=INPUT_MISSING B=FROZEN")
        result["issues"] = ["<i>evil</i>"]
        with self.assertRaises(ValueError):
            deliver_alert(result,sender)
        self.assertEqual(sender.call_count, 1)

    def test_without_send_inspects_only(self):
        result = {"status":"ALERT","date":TODAY,"phase":"morning","issues":["ARM_INPUT_MISSING"]}
        sender = Mock()
        env = self.p / "telegram.env"
        env.write_text("STOCK_MONITOR_TELEGRAM_BOT_TOKEN=hidden-token\nSTOCK_MONITOR_TELEGRAM_CHAT_ID=hidden-chat\n")

        code, payload = run_cli(["morning", "--settings", str(self.p / "settings.json"),
                                 "--telegram-env", str(env)], result, sender)

        self.assertEqual(code, 0)
        self.assertEqual(payload["status"], "ALERT")
        sender.assert_not_called()
        self.assertEqual(sorted(path.name for path in self.p.iterdir()), ["settings.json", "telegram.env"])

    def test_send_requires_alert_and_authorized_desk_user(self):
        result = {"status":"ALERT","date":TODAY,"phase":"morning","issues":["ARM_INPUT_MISSING"]}
        sender = Mock()
        env = self.p / "telegram.env"
        env.write_text("STOCK_MONITOR_TELEGRAM_BOT_TOKEN=hidden-token\nSTOCK_MONITOR_TELEGRAM_CHAT_ID=hidden-chat\n")

        code, payload = run_cli(["morning", "--settings", str(self.p / "settings.json"),
                                 "--telegram-env", str(env), "--send"], result, sender, authorized_fixture=False, user="OTHER")

        self.assertNotEqual(code, 0)
        self.assertEqual(payload["delivery"], "SEND_SCOPE_BLOCKED")
        sender.assert_not_called()

    def test_send_alert_uses_private_sender_and_persists_duplicate_suppression(self):
        result = {"status":"ALERT","date":TODAY,"phase":"morning","issues":["ARM_INPUT_MISSING"],
                  "diagnostic":"do-not-print"}
        sender = Mock(return_value="message-id")
        env = self.p / "telegram.env"
        env.write_text("STOCK_MONITOR_TELEGRAM_BOT_TOKEN=hidden-token\nSTOCK_MONITOR_TELEGRAM_CHAT_ID=hidden-chat\n")
        args = ["morning", "--settings", str(self.p / "settings.json"), "--telegram-env", str(env), "--send"]

        code, payload = run_cli(args, result, sender)
        self.assertEqual(code, 0)
        self.assertEqual(payload["delivery"], "SENT")
        self.assertNotIn("hidden-token", json.dumps(payload))
        self.assertNotIn("hidden-chat", json.dumps(payload))
        self.assertNotIn("do-not-print", json.dumps(payload))
        sender.assert_called_once_with(
            "hidden-token", "hidden-chat",
            f"KR_Report paper | {TODAY} KST | morning\nARM_INPUT_MISSING",
            timeout_seconds=30, max_retries=1, retry_delay_seconds=0,
        )

        code, repeated = run_cli(args, result, sender)
        self.assertEqual(code, 0)
        self.assertEqual(repeated["delivery"], "ALREADY_SENT")
        self.assertEqual(sender.call_count, 1)

    def test_missing_credentials_are_saved_without_secrets_and_can_be_corrected(self):
        result = {"status":"ALERT","date":TODAY,"phase":"morning","issues":["ARM_INPUT_MISSING"]}
        sender = Mock(return_value="message-id")
        env = self.p / "telegram.env"
        args = ["morning", "--settings", str(self.p / "settings.json"), "--telegram-env", str(env), "--send"]

        with patch.dict(os.environ, {"STOCK_MONITOR_TELEGRAM_BOT_TOKEN":"", "STOCK_MONITOR_TELEGRAM_CHAT_ID":""}):
            code, payload = run_cli(args, result, sender)
        self.assertNotEqual(code, 0)
        self.assertEqual(payload["delivery"], "TELEGRAM_CONFIG_MISSING")
        sender.assert_not_called()
        record = json.loads(next(self.p.glob("**/2026-12-14__morning.json")).read_text(encoding="utf-8"))
        self.assertEqual(record["status"], "credentials_missing")
        self.assertEqual(record["issues"], ["ARM_INPUT_MISSING"])
        self.assertNotIn("token", json.dumps(record).lower())

        with patch.dict(os.environ, {"STOCK_MONITOR_TELEGRAM_BOT_TOKEN":"process-token",
                                     "STOCK_MONITOR_TELEGRAM_CHAT_ID":"process-chat"}):
            code, corrected = run_cli(args, result, sender)
        self.assertEqual(code, 0)
        self.assertEqual(corrected["delivery"], "SENT")
        sender.assert_called_once()

    def test_blank_secret_file_falls_back_to_process_environment_pair(self):
        result = {"status":"ALERT","date":TODAY,"phase":"morning","issues":["ARM_INPUT_MISSING"]}
        sender = Mock(return_value="message-id")
        env = self.p / "telegram.env"
        env.write_text("STOCK_MONITOR_TELEGRAM_BOT_TOKEN=\nSTOCK_MONITOR_TELEGRAM_CHAT_ID=\n")
        args = ["morning", "--settings", str(self.p / "settings.json"), "--telegram-env", str(env), "--send"]

        with patch.dict(os.environ, {"STOCK_MONITOR_TELEGRAM_BOT_TOKEN":"process-token",
                                     "STOCK_MONITOR_TELEGRAM_CHAT_ID":"process-chat"}):
            code, payload = run_cli(args, result, sender)

        self.assertEqual(code, 0)
        self.assertEqual(payload["delivery"], "SENT")
        sender.assert_called_once()
        self.assertEqual(sender.call_args.args[:2], ("process-token", "process-chat"))

    def test_partial_secret_file_does_not_mix_environment_credentials(self):
        result = {"status":"ALERT","date":TODAY,"phase":"morning","issues":["ARM_INPUT_MISSING"]}
        sender = Mock(return_value="message-id")
        env = self.p / "telegram.env"
        env.write_text("STOCK_MONITOR_TELEGRAM_BOT_TOKEN=file-token\n")
        args = ["morning", "--settings", str(self.p / "settings.json"), "--telegram-env", str(env), "--send"]

        with patch.dict(os.environ, {"STOCK_MONITOR_TELEGRAM_BOT_TOKEN":"process-token",
                                     "STOCK_MONITOR_TELEGRAM_CHAT_ID":"process-chat"}):
            code, payload = run_cli(args, result, sender)

        self.assertEqual(code, 1)
        self.assertEqual(payload["delivery"], "TELEGRAM_CONFIG_MISSING")
        sender.assert_not_called()

    def test_definite_telegram_rejection_is_recorded_and_explicit_retry_can_succeed(self):
        class RejectedSendError(RuntimeError):
            ambiguous = False

        result = {"status":"ALERT","date":TODAY,"phase":"morning","issues":["ARM_INPUT_MISSING"]}
        sender = Mock(side_effect=[RejectedSendError("private response"), "message-id"])
        env = self.p / "telegram.env"
        env.write_text("STOCK_MONITOR_TELEGRAM_BOT_TOKEN=hidden-token\nSTOCK_MONITOR_TELEGRAM_CHAT_ID=hidden-chat\n")
        args = ["morning", "--settings", str(self.p / "settings.json"), "--telegram-env", str(env), "--send"]

        code, payload = run_cli(args, result, sender)
        self.assertEqual(code, 1)
        self.assertEqual(payload["delivery"], "SEND_FAILED")
        record = json.loads(next(self.p.glob("**/2026-12-14__morning.json")).read_text(encoding="utf-8"))
        self.assertEqual(record["status"], "failed")
        self.assertEqual(record["issues"], ["ARM_INPUT_MISSING"])
        self.assertNotIn("private response", json.dumps(record))

        code, payload = run_cli(args, result, sender)
        self.assertEqual(code, 0)
        self.assertEqual(payload["delivery"], "SENT")
        self.assertEqual(sender.call_count, 2)

    def test_concurrent_alert_dispatch_attempts_are_suppressed(self):
        result = {"status":"ALERT","date":TODAY,"phase":"morning","issues":["ARM_INPUT_MISSING"]}
        sending = Event()
        release = Event()

        def blocking_send(*_args, **_kwargs):
            sending.set()
            if not release.wait(5):
                raise RuntimeError("test release timed out")
            return "message-id"
        sender = Mock(side_effect=blocking_send)

        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(paper_watchdog._dispatch_alert, result, self.p / "settings.json",
                                "test-token", "test-chat", sender)
            self.assertTrue(sending.wait(2))
            second = pool.submit(paper_watchdog._dispatch_alert, result, self.p / "settings.json",
                                 "test-token", "test-chat", sender)
            release.set()
            outcomes = (first.result(timeout=5), second.result(timeout=5))

        sender.assert_called_once()
        self.assertEqual(outcomes.count("SENT"), 1)
        self.assertTrue(set(outcomes) <= {"SENT", "ALREADY_SENT", "SEND_AMBIGUOUS"})

    def test_uncertain_send_is_not_retried_after_restart(self):
        class UncertainSendError(RuntimeError):
            ambiguous = True

        result = {"status":"ALERT","date":TODAY,"phase":"morning","issues":["ARM_INPUT_MISSING"]}
        sender = Mock(side_effect=UncertainSendError("secret in exception"))
        env = self.p / "telegram.env"
        env.write_text("STOCK_MONITOR_TELEGRAM_BOT_TOKEN=hidden-token\nSTOCK_MONITOR_TELEGRAM_CHAT_ID=hidden-chat\n")
        args = ["morning", "--settings", str(self.p / "settings.json"), "--telegram-env", str(env), "--send"]

        code, payload = run_cli(args, result, sender)
        self.assertNotEqual(code, 0)
        self.assertEqual(payload["delivery"], "SEND_AMBIGUOUS")
        self.assertNotIn("secret in exception", json.dumps(payload))
        code, repeated = run_cli(args, result, sender)
        self.assertEqual(code, 1)
        self.assertEqual(repeated["delivery"], "SEND_AMBIGUOUS")
        self.assertEqual(sender.call_count, 1)

    def test_skip_with_send_does_not_create_delivery_files(self):
        result = {"status":"SKIP","date":"2026-12-25","phase":"morning","issues":[]}
        sender = Mock()

        code, payload = run_cli(["morning", "--settings", str(self.p / "settings.json"), "--send"], result, sender)

        self.assertEqual(code, 0)
        self.assertEqual(payload["status"], "SKIP")
        sender.assert_not_called()
        self.assertEqual([path.name for path in self.p.iterdir()], ["settings.json"])

if __name__=="__main__":
    unittest.main()


def test_public_watchdog_sender_remains_unarmed():
    # Even matching synthetic names cannot enable a public production sender.
    with patch.object(paper_watchdog.socket, "gethostname", return_value="UNCONFIGURED_OPERATOR"), patch.object(paper_watchdog.getpass, "getuser", return_value="UNCONFIGURED_OPERATOR"):
        assert paper_watchdog._authorized_sender() is False

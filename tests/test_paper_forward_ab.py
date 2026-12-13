from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
from hashlib import sha256
import gzip
import json
from pathlib import Path
import subprocess
import sys
from threading import Thread
from urllib.request import urlopen

import pytest

from stock_monitor import paper_forward_ab
from stock_monitor.paper_forward_ab import run_forward
from stock_monitor.paper_forward_rules import fee_krw
from stock_monitor.paper_forward_source import load_forward_input
from stock_monitor.paper_ledger import load_paper_ledger_view
from stock_monitor.paper_ledger_server import create_paper_ledger_server


FIRST = "2026-12-14"
MARKETS = ("KOSPI", "KOSDAQ")
NAMES = {"000010": "Test trend one", "000020": "Test trend two",
         "000030": "Test reverse one", "000040": "Test reverse two",
         "000050": "Test reverse three", "000060": "Test reverse four"}


def _at(day, time):
    return f"{day}T{time}:00+09:00"


def _trade_sessions():
    start, end = date(2026, 11, 12), date(2026, 12, 31)
    closures = {date(2026, 12, 25), end}
    for offset in range((end - start).days + 1):
        day = start + timedelta(days=offset)
        if day.weekday() < 5 and day not in closures:
            yield day.isoformat()


class Tape:
    """Synthetic KRX shaped files under pytest's temporary directory only."""

    def __init__(self, root):
        self.root = root
        self.archive = root / "archive"
        self.archive.mkdir()
        self.ledger = root / "forward.json"
        self.sessions = list(_trade_sessions())
        self.evidence = root / "evidence.json"
        for day in self.sessions[:self.sessions.index(FIRST)]:
            self.archive_session(day)

    def market_file(self, market, day):
        return self.archive / f"stock-{market.lower()}-daily_{day}.json.gz"

    def archive_session(self, day, *, opens=None, markets=MARKETS, omit=()):
        opens = opens or {}
        index = self.sessions.index(day)
        for market in markets:
            rows = []
            for code, name in NAMES.items():
                if ("KOSDAQ" if code == "000020" else "KOSPI") != market or code in omit:
                    continue
                daily_step = 60 if code in ("000010", "000020") else -70 + int(code) // 10
                close = 12_000 + index * daily_step
                opened = opens.get(code, close)
                rows.append({
                    "ISU_CD": code, "ISU_NM": name, "MKT_NM": market, "BAS_DD": day.replace("-", ""),
                    "TDD_OPNPRC": opened, "TDD_HGPRC": max(opened, close) + 10,
                    "TDD_LWPRC": min(opened, close) - 10, "TDD_CLSPRC": close,
                    "ACC_TRDVOL": 1_000_000, "ACC_TRDVAL": 2_000_000_000 - int(code),
                    "LIST_SHRS": 1_000_000_000, "CMPPREVDD_PRC": daily_step,
                })
            body = {
                "endpoint": f"stock-{market.lower()}-daily", "business_date": day, "status": 200,
                "requested_at": _at(day, "15:43"), "received_at": _at(day, "15:45"),
                "rows": rows, "row_count": len(rows),
            }
            self.market_file(market, day).write_bytes(gzip.compress(json.dumps(body).encode("utf-8"), mtime=0))

    def prepare(self, phase, day, *, markets=MARKETS, clear=True):
        basis = self.sessions[self.sessions.index(day) - 1] if phase == "freeze" else day
        proofs = {}
        for market in markets:
            path = self.market_file(market, basis)
            digest = sha256(path.read_bytes()).hexdigest() if path.is_file() else "0" * 64
            proofs[market] = {"reference": f"TEST FIXTURE {market} {basis}", "archive_sha256": digest,
                              "basis": "raw_krx", "session": "krx_regular", "coverage": "market_wide", "final": True}
        evidence = {
            "schema_version": 1, "mode": "TEST_FIXTURE", "date": day,
            "calendar": {"reference": "TEST FIXTURE calendar", "from": self.sessions[0],
                         "through": "2026-12-31", "closed_dates": self.closed_dates(), "sessions": [
                {"date": session, "open_at": _at(session, "09:00"), "close_at": _at(session, "15:30")}
                for session in self.sessions
            ]},
            "markets": proofs,
            "eligibility": {code: {"status": "CLEAR" if clear else "BLOCKED", "reference": "TEST FIXTURE check"}
                            for code in NAMES},
        }
        self.evidence.write_text(json.dumps(evidence), encoding="utf-8")

    def closed_dates(self):
        starts, through = date.fromisoformat(self.sessions[0]), date(2026, 12, 31)
        all_dates = {(starts + timedelta(days=offset)).isoformat() for offset in range((through - starts).days + 1)}
        return sorted(all_dates.difference(self.sessions))

    def run(self, phase, day, *, at=None, clock_day=None):
        stamp = at or ("08:45" if phase == "freeze" else "16:05")
        return run_forward(
            phase=phase, input_path=self.evidence, archive_dir=self.archive, ledger_path=self.ledger,
            clock=lambda: datetime.fromisoformat(_at(clock_day or day, stamp)), allow_test=True,
        )

    def read(self, day, strategy):
        export = json.loads(self.ledger.read_text(encoding="utf-8"))
        return next(item for item in export["days"] if (item["date"], item["strategy"]) == (day, strategy))


def test_frozen_ab_writes_v1_and_isolates_after_close_gaps_until_evidence_arrives(tmp_path):
    tape = Tape(tmp_path)
    tape.prepare("freeze", FIRST)
    # Both workers see the same inputs and cutoff. Only one valid decision can be published per account.
    with ThreadPoolExecutor(max_workers=2) as workers:
        list(workers.map(lambda _: tape.run("freeze", FIRST), range(2)))
    frozen = tape.ledger.read_bytes()
    tape.run("freeze", FIRST)
    assert tape.ledger.read_bytes() == frozen

    book = json.loads(frozen)
    assert book["accounts"]["A"]["id"] != book["accounts"]["B"]["id"]
    assert all(book["accounts"][arm]["initial_cash_krw"] == 10_000_000 for arm in ("A", "B"))
    assert len(book["days"]) == 2
    assert len(tape.read(FIRST, "A")["trades"]) == 2
    assert len(tape.read(FIRST, "B")["trades"]) == 4
    for arm in ("A", "B"):
        row = tape.read(FIRST, arm)
        assert row["basis"]["bar_count"] == 21
        assert row["basis"]["date"] == "2026-12-11"
        assert row["frozen_at"] == _at(FIRST, "08:45")
        assert all(trade["status"] == "PENDING" for trade in row["trades"])

    prev = tape.sessions[tape.sessions.index(FIRST) - 1]
    with gzip.open(tape.market_file("KOSDAQ", prev), "rt", encoding="utf-8") as stream:
        ref = json.load(stream)["rows"][0]["TDD_CLSPRC"]
    # A's KOSDAQ order trades exactly at the rounded bid and must stay unfilled.
    raw_limit = ref * 104 // 100
    step = 10 if raw_limit < 20_000 else 50
    limit = raw_limit // step * step
    tape.archive_session(FIRST, opens={"000020": limit})
    tape.prepare("settle", FIRST, markets=("KOSPI",))
    tape.run("settle", FIRST)
    incomplete_a = tape.read(FIRST, "A")
    completed_b = tape.read(FIRST, "B")
    assert incomplete_a["reconciliation"]["status"] != "RECONCILED"
    assert incomplete_a["balance"] is None
    assert all(row["fill_quantity"] is None for row in incomplete_a["trades"])
    assert completed_b["reconciliation"]["status"] == "RECONCILED"

    tape.prepare("settle", FIRST)
    tape.run("settle", FIRST, at="18:10")
    resolved = tape.ledger.read_bytes()
    tape.run("settle", FIRST, at="18:11")
    assert tape.ledger.read_bytes() == resolved
    assert tape.read(FIRST, "B") == completed_b
    completed_a = tape.read(FIRST, "A")
    by_code = {row["stock_code"]: row for row in completed_a["trades"]}
    assert by_code["000010"]["status"] == "FILLED"
    assert by_code["000020"]["status"] == "UNFILLED"
    fill = by_code["000010"]
    gross = fill["fill_quantity"] * fill["fill_price_krw"]
    expected_cash = 10_000_000 - gross - fee_krw(gross)
    assert completed_a["balance"]["cash_krw"] == expected_cash
    assert all(row["stock_code"] != "000010" for row in completed_b["balance"]["positions"])

    next_day = "2026-12-15"
    tape.prepare("freeze", next_day, clear=False)
    tape.run("freeze", next_day)
    assert tape.read(next_day, "B")["entry_review"] == "NOT_SCHEDULED"
    assert tape.read(next_day, "B")["holdings_review"] == "REVIEWED"
    tape.archive_session(next_day)
    tape.prepare("settle", next_day)
    tape.run("settle", next_day)
    assert tape.read(next_day, "A")["balance"]["cash_krw"] == expected_cash
    assert tape.read(next_day, "B")["balance"]["cash_krw"] == completed_b["balance"]["cash_krw"]

    excluded = load_paper_ledger_view(tape.ledger, date.fromisoformat(next_day), today=date.fromisoformat(next_day))
    assert excluded["excluded_mode"] == "TEST_FIXTURE" and excluded["month_trades"] == []
    view = load_paper_ledger_view(
        tape.ledger, date.fromisoformat(next_day), today=date.fromisoformat(next_day), allow_test=True,
    )
    assert view["state"] == "ready"
    assert [view["strategies"][arm]["day_status"] for arm in ("A", "B")] == ["no_trades", "no_trades"]
    assert view["day_audits"]["A"]["state"] == "matched"
    assert view["month_audits"]["A"]["state"] == "matched"
    assert {row["id"] for row in view["month_trades"]} == {row["id"] for row in completed_a["trades"] + completed_b["trades"]}
    before = tape.ledger.read_bytes(), tape.ledger.stat().st_mtime_ns
    with create_paper_ledger_server(tape.ledger, port=0, today=date.fromisoformat(next_day), allow_test=True) as server:
        server_thread = Thread(target=server.serve_forever, daemon=True)
        server_thread.start()
        try:
            url = f"http://127.0.0.1:{server.server_port}/paper?date={next_day}&scope=month"
            for _ in range(2):
                with urlopen(url, timeout=5) as result:
                    body = result.read().decode("utf-8")
                    assert result.status == 200
                    assert "저장 원장 연결" in body and "12월 누적 원장 검산" in body
                    assert fill["id"] in body and by_code["000020"]["id"] in body
                    assert "계산 일치" in body and f"{expected_cash:,}원" in body
        finally:
            server.shutdown()
            server_thread.join(5)
    assert (tape.ledger.read_bytes(), tape.ledger.stat().st_mtime_ns) == before


def test_daily_holdings_review_uses_five_and_ten_actual_session_exit_dates(tmp_path):
    tape = Tape(tmp_path)
    december = tape.sessions[tape.sessions.index(FIRST):tape.sessions.index("2026-12-29") + 1]
    exit_counts = {"A": {}, "B": {}}
    for day in december:
        tape.prepare("freeze", day, clear=day == FIRST)
        tape.run("freeze", day)
        tape.archive_session(day)
        tape.prepare("settle", day)
        tape.run("settle", day)
        for arm in exit_counts:
            record = tape.read(day, arm)
            assert record["holdings_review"] == "REVIEWED"
            fills = [row for row in record["trades"] if row["side"] == "EXIT" and row["status"] == "FILLED"]
            if fills:
                exit_counts[arm][day] = len(fills)
    assert exit_counts == {"A": {"2026-12-29": 2}, "B": {"2026-12-21": 4}}
    for arm in exit_counts:
        assert tape.read("2026-12-29", arm)["balance"]["positions"] == []


def test_next_day_close_archive_can_settle_yesterday_before_freezing_today(tmp_path):
    tape = Tape(tmp_path)
    tape.prepare("freeze", FIRST)
    tape.run("freeze", FIRST)
    tape.archive_session(FIRST)

    # The T+1 publication is requested and validated after the next session opened.
    tape.prepare("settle", FIRST)
    tape.run("settle", FIRST, at="08:45", clock_day="2026-12-15")
    first = {arm: tape.read(FIRST, arm) for arm in ("A", "B")}
    assert all(day["reconciliation"]["status"] == "RECONCILED" for day in first.values())

    next_day = "2026-12-15"
    tape.prepare("freeze", next_day)
    tape.run("freeze", next_day)
    for arm in ("A", "B"):
        day = tape.read(next_day, arm)
        assert day["paper_forward_opening_day"] == FIRST
        assert day["opening_balance"] == first[arm]["balance"]
        assert day["frozen_at"] == _at(next_day, "08:45")


def test_skipped_actual_date_carries_last_confirmed_cash_and_revalues_holdings(tmp_path):
    tape = Tape(tmp_path)
    tape.prepare("freeze", FIRST)
    tape.run("freeze", FIRST)
    tape.archive_session(FIRST)
    tape.prepare("settle", FIRST)
    tape.run("settle", FIRST)
    book = json.loads(tape.ledger.read_text(encoding="utf-8"))
    prior_a = next(row for row in book["days"] if row["date"] == FIRST and row["strategy"] == "A")
    assert prior_a["balance"]["positions"]
    for position in prior_a["balance"]["positions"]:
        position["market"] = "STALE_METADATA"
    tape.ledger.write_text(json.dumps(book), encoding="utf-8")
    saved = {arm: tape.read(FIRST, arm) for arm in ("A", "B")}
    assert all(day["reconciliation"]["status"] == "RECONCILED" for day in saved.values())

    # There is a valid Dec 15 raw close but no operator freeze or settlement row for that date.
    tape.archive_session("2026-12-15")
    third = "2026-12-16"
    tape.prepare("freeze", third)
    tape.run("freeze", third)
    export = json.loads(tape.ledger.read_text(encoding="utf-8"))
    assert not any(day["date"] == "2026-12-15" for day in export["days"])
    for arm in ("A", "B"):
        opening = tape.read(third, arm)["opening_balance"]
        assert tape.read(third, arm)["paper_forward_opening_day"] == FIRST
        assert opening["cash_krw"] == saved[arm]["balance"]["cash_krw"]
        expected = {row["stock_code"]: row for row in saved[arm]["balance"]["positions"]}
        actual = {row["stock_code"]: row for row in opening["positions"]}
        assert actual.keys() == expected.keys()
        for code, position in actual.items():
            assert position["quantity"] == expected[code]["quantity"]
            assert position["cost_basis_krw"] == expected[code]["cost_basis_krw"]
            assert position["market"] == ("KOSDAQ" if code == "000020" else "KOSPI")
            close_ref = position["close_source_ref"]
            assert "2026-12-15" in close_ref
            assert position["close_observed_at"].startswith("2026-12-15T")


def test_missing_gap_mark_keeps_position_and_blocks_new_slot_sizing(tmp_path):
    tape = Tape(tmp_path)
    tape.prepare("freeze", FIRST)
    tape.run("freeze", FIRST)
    tape.archive_session(FIRST)
    tape.prepare("settle", FIRST)
    tape.run("settle", FIRST)

    tape.archive_session("2026-12-15", omit=("000010",))
    third = "2026-12-16"
    tape.prepare("freeze", third)
    tape.run("freeze", third)

    day = tape.read(third, "A")
    holding = next(row for row in day["opening_balance"]["positions"] if row["stock_code"] == "000010")
    assert holding["quantity"] > 0
    assert holding["close_price_krw"] is None
    assert day["entry_review"] == "INPUT_MISSING"
    assert not any(row["side"] == "ENTRY" for row in day["trades"])


def test_reconciliation_difference_does_not_publish_a_confirmed_balance(tmp_path, monkeypatch):
    tape = Tape(tmp_path)
    tape.prepare("freeze", FIRST)
    tape.run("freeze", FIRST)
    tape.archive_session(FIRST)
    tape.prepare("settle", FIRST)
    original = paper_forward_ab.audit_saved_balances

    def audit(opening, closing, fills):
        if any(trade["id"].startswith("A:") for trade in fills):
            return {"state": "difference"}
        return original(opening, closing, fills)

    monkeypatch.setattr(paper_forward_ab, "audit_saved_balances", audit)
    tape.run("settle", FIRST)

    saved = tape.read(FIRST, "A")
    assert saved["reconciliation"]["status"] != "RECONCILED"
    assert saved["balance"] is None
    assert all(row["fill_quantity"] is None for row in saved["trades"])
    assert tape.read(FIRST, "B")["reconciliation"]["status"] == "RECONCILED"


def test_missing_official_december_11_files_cannot_start_forward_books(tmp_path):
    tape = Tape(tmp_path)
    empty = tmp_path / "empty-archive"
    empty.mkdir()
    tape.archive = empty
    tape.prepare("freeze", FIRST)
    with pytest.raises((RuntimeError, ValueError)):
        tape.run("freeze", FIRST)
    assert not tape.ledger.exists()


def test_small_roster_cannot_qualify_even_with_a_market_wide_attestation(tmp_path):
    tape = Tape(tmp_path)
    tape.prepare("freeze", FIRST)
    evidence = json.loads(tape.evidence.read_text(encoding="utf-8"))
    evidence["mode"] = "FORWARD_PAPER"
    tape.evidence.write_text(json.dumps(evidence), encoding="utf-8")
    now = datetime.fromisoformat(_at(FIRST, "08:45"))
    loaded = load_forward_input(tape.evidence, tape.archive, phase="freeze", now=now)
    assert not loaded["available_markets"]
    assert all("incomplete KRX response" in loaded["market_errors"][market] for market in MARKETS)
    with pytest.raises(ValueError, match="no verified KRX daily archive"):
        run_forward(phase="freeze", input_path=tape.evidence, archive_dir=tape.archive,
                    ledger_path=tape.ledger, clock=lambda: now)
    assert not tape.ledger.exists()


def test_unreviewed_top_turnover_code_is_an_input_gap_not_a_no_signal(tmp_path):
    tape = Tape(tmp_path)
    tape.prepare("freeze", FIRST)
    evidence = json.loads(tape.evidence.read_text(encoding="utf-8"))
    del evidence["eligibility"]["000010"]
    tape.evidence.write_text(json.dumps(evidence), encoding="utf-8")
    loaded = load_forward_input(
        tape.evidence, tape.archive, phase="freeze",
        now=datetime.fromisoformat(_at(FIRST, "08:45")), allow_test=True,
    )
    assert loaded["entry_ready_markets"] == {"KOSPI", "KOSDAQ"}
    assert "000010" in loaded["entry_checks"]["A"]
    assert "000010" in loaded["entry_checks"]["B"]


def test_monday_absence_cannot_relabel_tuesday_without_a_verified_closure(tmp_path):
    tape = Tape(tmp_path)
    tuesday = "2026-12-22"
    tape.prepare("freeze", tuesday)
    evidence = json.loads(tape.evidence.read_text(encoding="utf-8"))
    calendar = evidence["calendar"]
    calendar["sessions"] = [session for session in calendar["sessions"] if session["date"] != "2026-12-21"]
    tape.evidence.write_text(json.dumps(evidence), encoding="utf-8")
    with pytest.raises(ValueError, match="incomplete KRX calendar"):
        tape.run("freeze", tuesday)
    assert not tape.ledger.exists()
    calendar["closed_dates"].append("2026-12-21")
    tape.evidence.write_text(json.dumps(evidence), encoding="utf-8")
    loaded = load_forward_input(
        tape.evidence, tape.archive, phase="freeze",
        now=datetime.fromisoformat(_at(tuesday, "08:45")), allow_test=True,
    )
    assert loaded["session"]["first_session_of_week"] is True


def test_kospi_only_freezes_b_without_promoting_a_to_a_reviewed_day(tmp_path):
    tape = Tape(tmp_path)
    tape.prepare("freeze", FIRST, markets=("KOSPI",))
    frozen = tape.run("freeze", FIRST)
    assert frozen["status"] == "FROZEN_PARTIAL"
    assert frozen["input_missing"] == ["A"]

    repeated = tape.run("freeze", FIRST)
    assert repeated["status"] == "FROZEN_PARTIAL"
    assert repeated["new_decisions"] == 0
    assert repeated["input_missing"] == ["A"]
    assert tape.read(FIRST, "A")["entry_review"] == "INPUT_MISSING"
    assert tape.read(FIRST, "A")["trades"] == []
    assert tape.read(FIRST, "B")["entry_review"] == "REVIEWED"
    assert len(tape.read(FIRST, "B")["trades"]) == 4


def test_both_missing_reviews_keep_input_missing_status_across_retries(tmp_path):
    tape = Tape(tmp_path)
    tape.prepare("freeze", FIRST)
    evidence = json.loads(tape.evidence.read_text(encoding="utf-8"))
    del evidence["eligibility"]["000010"]
    tape.evidence.write_text(json.dumps(evidence), encoding="utf-8")

    frozen = tape.run("freeze", FIRST)
    assert frozen["status"] == "INPUT_MISSING"
    assert frozen["input_missing"] == ["A", "B"]
    assert frozen["new_decisions"] == 2

    saved = tape.ledger.read_bytes()
    repeated = tape.run("freeze", FIRST)
    assert repeated["status"] == "INPUT_MISSING"
    assert repeated["input_missing"] == ["A", "B"]
    assert repeated["new_decisions"] == 0
    assert tape.ledger.read_bytes() == saved


def test_settlement_rejects_a_trade_row_missing_from_the_frozen_orders(tmp_path):
    tape = Tape(tmp_path)
    tape.prepare("freeze", FIRST)
    tape.run("freeze", FIRST)
    book = json.loads(tape.ledger.read_text(encoding="utf-8"))
    day = next(row for row in book["days"] if row["date"] == FIRST and row["strategy"] == "A")
    assert len(day["frozen_orders"]) > 1
    day["trades"].pop()
    tape.ledger.write_text(json.dumps(book), encoding="utf-8")
    corrupted = tape.ledger.read_bytes()

    tape.archive_session(FIRST)
    tape.prepare("settle", FIRST)
    with pytest.raises(ValueError, match="frozen order"):
        tape.run("settle", FIRST)
    assert tape.ledger.read_bytes() == corrupted


def test_settlement_rejects_changed_intended_quantity_with_the_same_order_id(tmp_path):
    tape = Tape(tmp_path)
    tape.prepare("freeze", FIRST)
    tape.run("freeze", FIRST)
    book = json.loads(tape.ledger.read_text(encoding="utf-8"))
    day = next(row for row in book["days"] if row["date"] == FIRST and row["strategy"] == "A")
    order = day["frozen_orders"][0]
    trade = next(row for row in day["trades"] if row["id"] == order["id"])
    order["intended_quantity"], trade["intended_quantity"] = 20, 10
    tape.ledger.write_text(json.dumps(book), encoding="utf-8")
    corrupted = tape.ledger.read_bytes()

    tape.archive_session(FIRST)
    tape.prepare("settle", FIRST)
    with pytest.raises(ValueError, match="frozen order"):
        tape.run("settle", FIRST)
    assert tape.ledger.read_bytes() == corrupted


def test_settlement_rechecks_integrity_after_book_load(tmp_path):
    tape = Tape(tmp_path)
    tape.prepare("freeze", FIRST)
    tape.run("freeze", FIRST)
    tape.archive_session(FIRST)
    tape.prepare("settle", FIRST)
    now = datetime.fromisoformat(_at(FIRST, "16:05"))
    source = load_forward_input(tape.evidence, tape.archive, phase="settle", now=now, allow_test=True)
    book = json.loads(tape.ledger.read_text(encoding="utf-8"))
    day = next(row for row in book["days"] if row["date"] == FIRST and row["strategy"] == "A")
    trade = day["trades"][0]
    trade["intended_quantity"] += 1

    with pytest.raises(ValueError, match="frozen order"):
        paper_forward_ab._settle_strategy(book, "A", day, source, now)


@pytest.mark.parametrize("drift", ("account", "opening"))
def test_initial_cash_must_remain_10m_krw(tmp_path, drift):
    tape = Tape(tmp_path)
    tape.prepare("freeze", FIRST)
    tape.run("freeze", FIRST)
    book = json.loads(tape.ledger.read_text(encoding="utf-8"))
    if drift == "account":
        book["accounts"]["A"]["initial_cash_krw"] = 11_000_000
    else:
        day = next(row for row in book["days"] if row["date"] == FIRST and row["strategy"] == "A")
        day["opening_balance"]["cash_krw"] = 11_000_000
    tape.ledger.write_text(json.dumps(book), encoding="utf-8")
    corrupted = tape.ledger.read_bytes()

    with pytest.raises(ValueError, match="initial cash|opening balance"):
        tape.run("freeze", FIRST)
    assert tape.ledger.read_bytes() == corrupted


@pytest.mark.parametrize("drift", ("cash", "position"))
def test_settlement_rejects_opening_balance_drift_from_prior_confirmation(tmp_path, drift):
    tape = Tape(tmp_path)
    tape.prepare("freeze", FIRST)
    tape.run("freeze", FIRST)
    tape.archive_session(FIRST)
    tape.prepare("settle", FIRST)
    tape.run("settle", FIRST)

    next_day = "2026-12-15"
    tape.prepare("freeze", next_day)
    tape.run("freeze", next_day)
    book = json.loads(tape.ledger.read_text(encoding="utf-8"))
    day = next(row for row in book["days"] if row["date"] == next_day and row["strategy"] == "A")
    if drift == "cash":
        day["opening_balance"]["cash_krw"] += 1_000_000
    else:
        assert day["opening_balance"]["positions"]
        day["opening_balance"]["positions"][0]["quantity"] += 1
    tape.ledger.write_text(json.dumps(book), encoding="utf-8")
    corrupted = tape.ledger.read_bytes()

    tape.archive_session(next_day)
    tape.prepare("settle", next_day)
    with pytest.raises(ValueError, match="opening balance"):
        tape.run("settle", next_day)
    assert tape.ledger.read_bytes() == corrupted


def test_kospi_b_rolls_to_next_session_while_a_still_lacks_a_balance(tmp_path):
    tape = Tape(tmp_path)
    tape.prepare("freeze", FIRST, markets=("KOSPI",))
    tape.run("freeze", FIRST)
    tape.archive_session(FIRST, markets=("KOSPI",))
    tape.prepare("settle", FIRST, markets=("KOSPI",))
    tape.run("settle", FIRST)
    assert tape.read(FIRST, "A")["balance"] is None
    cash_b = tape.read(FIRST, "B")["balance"]["cash_krw"]

    second = "2026-12-15"
    tape.prepare("freeze", second, markets=("KOSPI",))
    tape.run("freeze", second)
    assert tape.read(second, "B")["entry_review"] == "NOT_SCHEDULED"
    tape.archive_session(second, markets=("KOSPI",))
    tape.prepare("settle", second, markets=("KOSPI",))
    tape.run("settle", second)
    assert tape.read(second, "B")["balance"]["cash_krw"] == cash_b
    assert not any(row["date"] == second and row["strategy"] == "A"
                   for row in json.loads(tape.ledger.read_text(encoding="utf-8"))["days"])


def test_late_freeze_and_settlement_without_freeze_do_not_create_a_ledger(tmp_path):
    tape = Tape(tmp_path)
    tape.prepare("freeze", FIRST)
    with pytest.raises((RuntimeError, ValueError)):
        tape.run("freeze", FIRST, at="09:00")
    assert not tape.ledger.exists()

    tape.archive_session(FIRST)
    tape.prepare("settle", FIRST)
    with pytest.raises((RuntimeError, ValueError)):
        tape.run("settle", FIRST)
    assert not tape.ledger.exists()


def test_open_reached_during_export_validation_aborts_publication(tmp_path, monkeypatch):
    tape = Tape(tmp_path)
    tape.prepare("freeze", FIRST)
    current = datetime.fromisoformat(_at(FIRST, "08:45"))
    original = paper_forward_ab.load_paper_ledger_view

    def validation(*args, **kwargs):
        nonlocal current
        view = original(*args, **kwargs)
        current = datetime.fromisoformat(_at(FIRST, "09:00"))
        return view

    monkeypatch.setattr(paper_forward_ab, "load_paper_ledger_view", validation)
    with pytest.raises((RuntimeError, ValueError)):
        run_forward(
            phase="freeze", input_path=tape.evidence, archive_dir=tape.archive, ledger_path=tape.ledger,
            clock=lambda: current, allow_test=True,
        )
    assert not tape.ledger.exists()


def test_cli_cannot_accept_test_fixture_as_forward_evidence(tmp_path):
    tape = Tape(tmp_path)
    tape.prepare("freeze", FIRST)
    repository = Path(__file__).resolve().parents[1]
    proc = subprocess.run(
        [sys.executable, "-B", str(repository / "scripts/lab/run_paper_forward_ab.py"), "freeze",
         "--input", str(tape.evidence), "--archive", str(tape.archive), "--ledger", str(tape.ledger)],
        cwd=repository, capture_output=True, text=True, timeout=15,
    )
    assert proc.returncode != 0
    assert "forward-paper evidence manifest" in proc.stdout + proc.stderr
    assert not tape.ledger.exists()

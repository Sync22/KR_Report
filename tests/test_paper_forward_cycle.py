from datetime import datetime
import gzip
import json
import pytest

from stock_monitor import paper_forward_cycle
from stock_monitor.paper_forward_ab import run_forward
from stock_monitor.paper_forward_cycle import run_cycle
from test_paper_forward_ab import FIRST, MARKETS, Tape, _at


def _clock(day, hhmm):
    return lambda: datetime.fromisoformat(_at(day, hhmm))


def _settings(tmp_path, tape):
    tape.prepare("freeze", FIRST)
    rehearsal = json.loads(tape.evidence.read_text(encoding="utf-8"))
    apr = tmp_path / "apr.toml"
    apr.write_text('id = "kr-report-krx-morning-capture-08-45-kst-desk-pc"\n'
                   'execution_environment = "local"\nstatus = "ACTIVE"\n', encoding="utf-8")
    state = tmp_path / "cycle"
    apr_attempts = tmp_path / "apr-attempts"
    apr_attempts.mkdir()
    settings = tmp_path / "settings.json"
    settings.write_text(json.dumps({
        "schema_version": 1, "state_dir": str(state), "history_archive": str(tape.archive),
        "apr_automation": str(apr), "apr_attempt_archive": str(apr_attempts),
        "market_approvals": {market: "TEST market scope" for market in MARKETS},
        "calendar": rehearsal["calendar"],
    }), encoding="utf-8")
    return settings, state, rehearsal["eligibility"]


def _fixture_writer(monkeypatch):
    # The production cycle has no test flag. Only let this test's injected writer see fixture input.
    def read_test_days(state):
        path = state / "forward.json"
        if not path.is_file():
            return []
        book = json.loads(path.read_text(encoding="utf-8"))
        assert book["_paper_forward_ab"]["environment"] == "TEST_FIXTURE"
        return book["days"]

    def write_test_book(**kwargs):
        path = kwargs["input_path"]
        document = json.loads(path.read_text(encoding="utf-8"))
        document["mode"] = "TEST_FIXTURE"
        path.write_text(json.dumps(document), encoding="utf-8")
        return run_forward(**kwargs, allow_test=True)

    monkeypatch.setattr(paper_forward_cycle, "_ledger_days", read_test_days)
    return write_test_book


def test_morning_settles_previous_book_before_freezing_with_next_day_price(tmp_path, monkeypatch):
    research = tmp_path / "research"
    research.mkdir()
    tape = Tape(research)
    settings, state, eligibility = _settings(tmp_path, tape)
    writer = _fixture_writer(monkeypatch)
    second = "2026-12-15"
    evidence_dir = state / "evidence"
    evidence_dir.mkdir(parents=True)
    for day in (FIRST, second):
        (evidence_dir / f"{day}.json").write_text(json.dumps({"eligibility": eligibility}), encoding="utf-8")

    initial_status = run_cycle("status", settings, clock=_clock("2026-12-11", "23:00"))
    assert initial_status["basis_day"] == "2026-12-11"
    assert initial_status["local_prior_bars_by_market"] == {"KOSPI": 20, "KOSDAQ": 20}
    first = run_cycle("morning", settings, clock=_clock(FIRST, "08:45"), writer=writer)
    assert first["status"] == "FROZEN"
    assert first["settlements"] == []
    ledger = state / "forward.json"
    before = ledger.read_bytes()
    close = run_cycle("after-close", settings, clock=_clock(FIRST, "16:00"), writer=writer)
    assert close["status"] == "PENDING_OFFICIAL_PRICES"
    assert ledger.read_bytes() == before
    assert json.loads((state / "observations" / f"{FIRST}.json").read_text())["status"] == "PENDING_OFFICIAL_PRICES"

    tape.archive_session(FIRST)
    for market in MARKETS:
        path = tape.market_file(market, FIRST)
        original = json.loads(gzip.decompress(path.read_bytes()))
        original["requested_at"] = _at(second, "08:45")
        original["received_at"] = _at(second, "08:46")
        path.write_bytes(gzip.compress(json.dumps(original).encode("utf-8"), mtime=0))

    next_run = run_cycle("morning", settings, clock=_clock(second, "08:50"), writer=writer)
    assert next_run["status"] == "FROZEN"
    assert next_run["settlements"][0]["status"] == "SETTLED"
    days = {(day["date"], day["strategy"]): day for day in json.loads(ledger.read_bytes())["days"]}
    assert all(days[date, arm]["balance"] is not None for date in (FIRST,) for arm in ("A", "B"))
    assert days[second, "A"]["opening_balance"] == days[FIRST, "A"]["balance"]
    assert days[second, "B"]["opening_balance"] == days[FIRST, "B"]["balance"]
    assert days[second, "B"]["entry_review"] == "NOT_SCHEDULED"

    before = ledger.read_bytes()
    repeated = run_cycle("morning", settings, clock=_clock(second, "08:51"), writer=writer)
    assert repeated["status"] == "ALREADY_FROZEN"
    assert ledger.read_bytes() == before


def test_active_apr_reservation_blocks_new_kospi_request_before_loading_credentials(tmp_path):
    research = tmp_path / "research"
    research.mkdir()
    tape = Tape(research)
    settings, state, _ = _settings(tmp_path, tape)
    empty = tmp_path / "empty"
    empty.mkdir()
    config = json.loads(settings.read_text(encoding="utf-8"))
    config["history_archive"] = str(empty)
    settings.write_text(json.dumps(config), encoding="utf-8")

    def unexpected(*_args, **_kwargs):
        pytest.fail("the active APR schedule must block overlapping KOSPI capture")

    result = run_cycle("morning", settings, collect=True, clock=_clock(FIRST, "08:45"),
                       capture=unexpected, writer=unexpected, load_credentials=unexpected)
    assert result["captures"][0]["status"] == "BLOCKED_KOSPI_REQUEST_OWNERSHIP"
    assert not (state / "forward.json").exists()


def test_preopen_cutoff_and_holiday_do_not_create_state(tmp_path):
    research = tmp_path / "research"
    research.mkdir()
    tape = Tape(research)
    settings, state, _ = _settings(tmp_path, tape)
    assert run_cycle("morning", settings, clock=_clock(FIRST, "08:44"))["status"] == "OUTSIDE_PREOPEN_WINDOW"
    assert run_cycle("morning", settings, clock=_clock(FIRST, "09:00"))["status"] == "OUTSIDE_PREOPEN_WINDOW"
    assert run_cycle("morning", settings, clock=_clock("2026-12-25", "08:45"))["status"] == "SKIPPED_HOLIDAY"
    weekend_status = run_cycle("status", settings, clock=_clock("2026-12-19", "10:00"))
    assert weekend_status["trade_day"] == "2026-12-21"
    assert not state.exists()


def test_only_two_previous_session_calls_are_planned_when_scope_and_ownership_are_clear(tmp_path):
    research = tmp_path / "research"
    research.mkdir()
    settings, state, _ = _settings(tmp_path, Tape(research))
    empty = tmp_path / "empty"
    empty.mkdir()
    config = json.loads(settings.read_text(encoding="utf-8"))
    config["history_archive"] = str(empty)
    settings.write_text(json.dumps(config), encoding="utf-8")
    (tmp_path / "apr.toml").write_text('id = "kr-report-krx-morning-capture-08-45-kst-desk-pc"\n'
                                     'execution_environment = "local"\nstatus = "PAUSED"\n', encoding="utf-8")
    apr_attempt = tmp_path / "apr-attempts" / "2026-12-11-attempt.json"
    apr_attempt.write_text(json.dumps({"business_date": "2026-12-11",
                                      "reserved_at": _at("2026-12-11", "20:25")}), encoding="utf-8")
    calls = []

    def capture(**request):
        calls.append((request["market"], str(request["run_day"]), str(request["basis_day"])))
        return {"status": "NO_ROWS", "market": request["market"], "requests": 1}

    result = run_cycle("morning", settings, collect=True, clock=_clock(FIRST, "08:45"),
                       capture=capture, load_credentials=lambda _: ("https://data-dbg.krx.co.kr", "unused", 5))
    assert calls == [(market, FIRST, "2026-12-11") for market in MARKETS]
    assert result["status"] == "INPUT_MISSING"
    assert not (state / "forward.json").exists()
    apr_attempt.write_text(json.dumps({"business_date": "2026-12-11",
                                      "reserved_at": _at(FIRST, "08:45")}), encoding="utf-8")
    result = run_cycle("morning", settings, collect=True, clock=_clock(FIRST, "08:46"),
                       capture=capture, load_credentials=lambda _: ("https://data-dbg.krx.co.kr", "unused", 5))
    assert result["captures"][0]["status"] == "APR_KOSPI_ALREADY_ATTEMPTED"
    assert len(calls) == 2


def test_final_settlement_window_without_a_frozen_december_30_never_captures(tmp_path):
    research = tmp_path / "research"
    research.mkdir()
    settings, state, _ = _settings(tmp_path, Tape(research))
    config = json.loads(settings.read_text(encoding="utf-8"))
    calendar = config["calendar"]
    calendar["through"] = "2027-01-04"
    calendar["closed_dates"].extend(["2027-01-01", "2027-01-02", "2027-01-03"])
    calendar["sessions"].append({"date": "2027-01-04", "open_at": _at("2027-01-04", "10:00"),
                                 "close_at": _at("2027-01-04", "15:30")})
    settings.write_text(json.dumps(config), encoding="utf-8")

    def unexpected(*_args, **_kwargs):
        pytest.fail("no final capture or freeze without a December 30 ledger")

    result = run_cycle("final-settle", settings, collect=True, clock=_clock("2027-01-04", "08:45"),
                       capture=unexpected, writer=unexpected, load_credentials=unexpected)
    assert result["status"] == "FINAL_SETTLEMENT_CHECKED"
    assert result["basis_day"] == "2026-12-30"
    assert not result["captures"] and not result["settlements"]
    assert not (state / "forward.json").exists()

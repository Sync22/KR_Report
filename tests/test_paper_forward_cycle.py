from datetime import datetime
import gzip
import json
import pytest

from stock_monitor import paper_forward_cycle
from stock_monitor import paper_forward_source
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
        (evidence_dir / f"{day}.json").write_text(json.dumps({"eligibility": eligibility, "date": day, "basis_day": "2026-12-11" if day == FIRST else FIRST, "checked_at": _at(day, "08:45")}), encoding="utf-8")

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


def test_recover_december_11_only_archives_source_and_never_invokes_ledger(tmp_path):
    research = tmp_path / "research"
    research.mkdir()
    settings, state, _ = _settings(tmp_path, Tape(research))
    apr = tmp_path / "apr.toml"
    apr.write_text(apr.read_text().replace("ACTIVE", "PAUSED"))
    for path in (research / "archive").glob("*_2026-12-11.json.gz"):
        path.unlink()
    calls = []

    def capture(**kwargs):
        calls.append((kwargs["market"], str(kwargs["run_day"]), str(kwargs["basis_day"])))
        assert kwargs["recover_basis"] is True
        return {"status": "NO_ROWS", "market": kwargs["market"], "requests": 1,
                "response_body_evidence": {"body": "must stay in the private receipt"}}

    def forbidden(*args, **kwargs):
        pytest.fail("an archive-only recovery cannot settle, freeze or query KIND")

    options = dict(clock=_clock("2026-12-13", "18:10"), capture=capture, writer=forbidden,
                   collect_notices=forbidden, load_credentials=lambda _: ("https://data-dbg.krx.co.kr", "test", 5))
    with pytest.raises(ValueError, match="collect"):
        run_cycle("recover-basis", settings, **options)
    result = run_cycle("recover-basis", settings, collect=True, **options)
    assert result["status"] == "INPUT_MISSING"
    assert calls == [(market, "2026-12-13", "2026-12-11") for market in MARKETS]
    assert "response_body_evidence" not in json.dumps(result)
    assert not (state / "forward.json").exists() and not (state / "evidence").exists()
    assert not (state / "runs").exists()


def test_recovery_rechecks_saved_basis_without_overwriting_invalid_data(tmp_path, monkeypatch):
    research = tmp_path / "research"
    research.mkdir()
    settings, state, _ = _settings(tmp_path, Tape(research))
    monkeypatch.setattr(paper_forward_source, "_MINIMUM_MARKET_ROWS", 1)
    args = dict(collect=True, clock=_clock("2026-12-13", "18:10"),
                load_credentials=lambda _: pytest.fail("unexpected KRX call"))
    assert run_cycle("recover-basis", settings, **args)["status"] == "BASIS_ARCHIVED"
    saved = state / "archive" / "stock-kosdaq-daily_2026-12-11.json.gz"
    saved.write_bytes(b"invalid")
    result = run_cycle("recover-basis", settings, **args)
    assert result["status"] == "INPUT_MISSING"
    assert result["invalid_markets"] == ["KOSDAQ"]
    assert saved.read_bytes() == b"invalid"
    assert not (state / "forward.json").exists()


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


def test_scheduled_morning_records_current_pool_without_treating_missing_official_checks_as_clear(
    tmp_path, monkeypatch,
):
    research = tmp_path / "research"
    research.mkdir()
    tape = Tape(research)
    settings, state, _ = _settings(tmp_path, tape)
    monkeypatch.setattr(paper_forward_source, "_MINIMUM_MARKET_ROWS", 1)
    basis = tape.market_file("KOSPI", "2026-12-11")
    payload = json.loads(gzip.decompress(basis.read_bytes()))
    payload["rows"][0]["CMPPREVDD_PRC"] = 5_000
    basis.write_bytes(gzip.compress(json.dumps(payload).encode("utf-8"), mtime=0))

    def unexpected(*_args, **_kwargs):
        pytest.fail("complete local archives require no request and incomplete proof cannot freeze a first decision")

    before_open = run_cycle("morning", settings, collect=True, clock=_clock(FIRST, "08:45"),
                            capture=unexpected, writer=unexpected, load_credentials=unexpected,
                            collect_notices=_notice_fixture(offline=True)[0])
    path = state / "evidence" / f"{FIRST}.json"
    original = path.read_bytes()
    evidence = json.loads(original)
    assert before_open["status"] == "INPUT_MISSING"
    assert evidence["basis_day"] == "2026-12-11"
    assert evidence["checked_at"] == _at(FIRST, "08:45")
    assert set(evidence["pools"]["A"]) == {"000010", "000020", "000030", "000040", "000050", "000060"}
    assert set(evidence["pools"]["B"]) == set(evidence["pools"]["A"]) - {"000020"}
    assert set(evidence["eligibility"]) == {"000010"}
    assert evidence["eligibility"]["000010"]["status"] == "BLOCKED"
    assert "sha256:" in evidence["eligibility"]["000010"]["reference"]
    assert set(evidence["unresolved"]) == set(evidence["pools"]["A"]) - {"000010"}
    assert evidence["unresolved"]["000020"] == "KIND_COVERAGE_UNVERIFIED"
    assert not (state / "forward.json").exists()

    rerun = run_cycle("morning", settings, collect=True, clock=_clock(FIRST, "08:50"),
                      capture=unexpected, writer=unexpected, load_credentials=unexpected,
                      collect_notices=unexpected)
    assert rerun["status"] == "INPUT_MISSING"
    assert path.read_bytes() == original


def test_scheduled_morning_uses_existing_dated_official_evidence(tmp_path, monkeypatch):
    research = tmp_path / "research"
    research.mkdir()
    settings, state, eligibility = _settings(tmp_path, Tape(research))
    path = state / "evidence" / f"{FIRST}.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({"eligibility": eligibility, "date": FIRST, "basis_day": "2026-12-11", "checked_at": _at(FIRST, "08:45")}), encoding="utf-8")
    before = path.read_bytes()
    writer = _fixture_writer(monkeypatch)

    result = run_cycle("morning", settings, collect=True, clock=_clock(FIRST, "08:45"), writer=writer)

    assert result["status"] == "FROZEN"
    assert result["freeze"]["orders"] == 6
    assert result["freeze"]["input_missing"] == []
    assert path.read_bytes() == before


def test_scheduled_morning_refreshes_archive_proof_if_the_second_market_becomes_available(
    tmp_path, monkeypatch,
):
    research = tmp_path / "research"
    research.mkdir()
    tape = Tape(research)
    settings, state, _ = _settings(tmp_path, tape)
    monkeypatch.setattr(paper_forward_source, "_MINIMUM_MARKET_ROWS", 1)
    missing = tape.market_file("KOSDAQ", "2026-12-11")
    saved = missing.read_bytes()
    missing.unlink()
    attempts = []

    def record_unavailable(**values):
        attempts.append(values["market"])
        return {"status": "NO_ROWS", "market": values["market"], "requests": 1}

    kwargs = {"collect": True, "capture": record_unavailable,
              "load_credentials": lambda _: ("https://data-dbg.krx.co.kr", "unused", 5),
              "collect_notices": _notice_fixture(offline=True)[0]}
    first = run_cycle("morning", settings, clock=_clock(FIRST, "08:45"), **kwargs)
    evidence_path = state / "evidence" / f"{FIRST}.json"
    partial = json.loads(evidence_path.read_bytes())
    assert first["status"] == "INPUT_MISSING"
    assert set(partial["pools"]) == {"B"}
    assert set(partial["basis_hashes"]) == {"KOSPI"}

    missing.write_bytes(saved)
    second = run_cycle("morning", settings, clock=_clock(FIRST, "08:50"), **kwargs)
    updated = json.loads(evidence_path.read_bytes())
    assert second["status"] == "INPUT_MISSING"
    assert set(updated["pools"]) == {"A", "B"}
    assert set(updated["basis_hashes"]) == {"KOSPI", "KOSDAQ"}
    assert updated["checked_at"] == _at(FIRST, "08:50")
    assert attempts == ["KOSDAQ"]


def test_scheduled_morning_does_not_publish_evidence_completed_at_the_open(tmp_path, monkeypatch):
    research = tmp_path / "research"
    research.mkdir()
    settings, state, _ = _settings(tmp_path, Tape(research))
    monkeypatch.setattr(paper_forward_source, "_MINIMUM_MARKET_ROWS", 1)
    current_time = _at(FIRST, "08:59")

    def load_then_open(*args, **kwargs):
        nonlocal current_time
        source = paper_forward_source.load_forward_input(*args, **kwargs)
        current_time = _at(FIRST, "09:00")
        return source

    monkeypatch.setattr(paper_forward_cycle, "load_forward_input", load_then_open)
    result = run_cycle("morning", settings, collect=True, clock=lambda: datetime.fromisoformat(current_time))

    assert result["status"] == "PREOPEN_WINDOW_MISSED"
    assert not (state / "evidence" / f"{FIRST}.json").exists()
    assert not (state / "forward.json").exists()

def _notice_fixture(*, halt_market=None, halt_name=None, notice=None, offline=False,
                    wrong_day=False, finish=None):
    from html import escape
    from stock_monitor.paper_forward_notices import _HALTS, collect_candidate_notices

    calls = []

    def check(candidates, first, day, cutoff, clock):
        def request(path, params):
            calls.append((path, params))
            if finish is not None:
                finish()
            at = clock()
            if params is None:
                raise OSError("no attachment in this fixture")
            if path == _HALTS:
                stamp = "2026년 12월 13일 현재" if wrong_day else "2026년 12월 14일 현재"
                prefix = f"<em>{stamp}</em>"
                rows = [] if halt_name is None else [
                    f'<tr><td>1</td><td><img alt="{halt_market}">{escape(halt_name)}</td><td>거래정지</td></tr>']
            else:
                if offline:
                    raise OSError("fixture unavailable")
                prefix = ""
                rows = []
                if notice and params["reportNm"] == "":
                    name, issuer, title = notice
                    rows = [f"""<tr><td>1</td><td>2026-12-11 15:40</td>
                     <td><img alt="코스닥"><a onclick="companysummary_open('{issuer}')">{escape(name)}</a></td>
                     <td><a onclick="openDisclsViewer('20261211000123','')">{escape(title)}</a></td>
                     <td>코스닥시장본부</td><td></td></tr>"""]
            total = len(rows)
            body = "".join(rows) or '<tr><td colspan="6">조회된 결과값이 없습니다.</td></tr>'
            return (f"{prefix}<table><tbody>{body}</tbody></table>"
                    f"전체 <em>{total}</em>건 : <strong>1</strong>/1").encode(), at

        return collect_candidate_notices(candidates, first, day, cutoff, clock, request=request)

    return check, calls


def test_scheduled_notice_coverage_creates_exact_day_evidence_and_is_idempotent(tmp_path, monkeypatch):
    research = tmp_path / "research"
    research.mkdir()
    tape = Tape(research)
    settings, state, _ = _settings(tmp_path, tape)
    monkeypatch.setattr(paper_forward_source, "_MINIMUM_MARKET_ROWS", 1)
    loader, calls = _notice_fixture()
    path = state / "evidence" / f"{FIRST}.json"
    assert not path.exists()
    writer = _fixture_writer(monkeypatch)
    result = run_cycle("morning", settings, collect=True, clock=_clock(FIRST, "08:45"), writer=writer,
                       collect_notices=loader)
    assert result["status"] == "FROZEN"
    assert result["freeze"]["input_missing"] == []
    body = path.read_bytes()
    proof = json.loads(body)
    assert proof["date"] == FIRST
    assert proof["basis_day"] == "2026-12-11"
    assert all(item["status"] == "CLEAR" for item in proof["eligibility"].values())
    assert not proof["unresolved"]
    assert len(calls) == 3
    assert {row["status"] for row in proof["notices"]["sources"].values()} == {"VERIFIED_COMPLETE"}
    assert all(len(row["pages"][0]["sha256"]) == 64 for row in proof["notices"]["sources"].values())
    previous = (state / "forward.json").read_bytes()
    result = run_cycle("morning", settings, collect=True, clock=_clock(FIRST, "08:50"), writer=writer,
                       collect_notices=loader)
    assert result["status"] == "ALREADY_FROZEN"
    assert len(calls) == 3
    assert path.read_bytes() == body
    assert (state / "forward.json").read_bytes() == previous


@pytest.mark.parametrize("fixture, expected", [
    ({"offline": True}, "KIND_COVERAGE_UNVERIFIED"),
    ({"wrong_day": True}, "KIND_COVERAGE_UNVERIFIED"),
])
def test_incomplete_official_coverage_cannot_clear_any_candidate(tmp_path, monkeypatch, fixture, expected):
    research = tmp_path / "research"
    research.mkdir()
    settings, state, _ = _settings(tmp_path, Tape(research))
    monkeypatch.setattr(paper_forward_source, "_MINIMUM_MARKET_ROWS", 1)
    result = run_cycle("morning", settings, collect=True, clock=_clock(FIRST, "08:45"),
                       collect_notices=_notice_fixture(**fixture)[0])
    assert result["status"] == "INPUT_MISSING"
    assert set(result["freeze"]["unresolved"].values()) == {expected}
    assert not (state / "forward.json").exists()


def test_halt_and_target_dated_corporate_action_block_only_matching_candidates(tmp_path, monkeypatch):
    research = tmp_path / "research"
    research.mkdir()
    tape = Tape(research)
    settings, state, _ = _settings(tmp_path, tape)
    monkeypatch.setattr(paper_forward_source, "_MINIMUM_MARKET_ROWS", 1)
    market_rows = {market: json.loads(gzip.decompress(tape.market_file(market, "2026-12-11").read_bytes()))["rows"]
                   for market in MARKETS}
    kospi, kosdaq = market_rows["KOSPI"][0], market_rows["KOSDAQ"][0]
    loader, _ = _notice_fixture(halt_market="유가증권", halt_name=kospi["ISU_NM"],
                                notice=(kosdaq["ISU_NM"], kosdaq["ISU_CD"][:5], "권리락(권리락일: 2026.12.14)"))
    result = run_cycle("morning", settings, collect=True, clock=_clock(FIRST, "08:45"),
                       collect_notices=loader, writer=_fixture_writer(monkeypatch))
    assert result["status"] == "FROZEN"
    evidence = json.loads((state / "evidence" / f"{FIRST}.json").read_bytes())
    candidates = evidence["notices"]["candidates"]
    assert candidates[kospi["ISU_CD"]]["reason"] == "KIND_ACTIVE_HALT"
    assert candidates[kosdaq["ISU_CD"]]["reason"] == "KIND_DATED_EVENT"
    assert "20261211000123" in evidence["eligibility"][kosdaq["ISU_CD"]]["reference"]
    assert sum(item["status"] == "BLOCKED" for item in evidence["eligibility"].values()) == 2


def test_kosdaq_unresolved_is_visible_while_first_session_b_has_complete_inputs(tmp_path, monkeypatch):
    research = tmp_path / "research"
    research.mkdir()
    tape = Tape(research)
    settings, state, _ = _settings(tmp_path, tape)
    monkeypatch.setattr(paper_forward_source, "_MINIMUM_MARKET_ROWS", 1)
    kosdaq = json.loads(gzip.decompress(tape.market_file("KOSDAQ", "2026-12-11").read_bytes()))["rows"][0]
    loader, _ = _notice_fixture(notice=(kosdaq["ISU_NM"], kosdaq["ISU_CD"][:5], "주식병합결정"))
    result = run_cycle("morning", settings, collect=True, clock=_clock(FIRST, "08:45"),
                       collect_notices=loader, writer=_fixture_writer(monkeypatch))
    assert result["freeze"]["input_missing"] == ["A"]
    assert result["status"] == "FROZEN_PARTIAL"
    evidence = json.loads((state / "evidence" / f"{FIRST}.json").read_bytes())
    assert evidence["unresolved"] == {kosdaq["ISU_CD"]: "KIND_NOTICE_EFFECTIVE_DAY_UNVERIFIED"}
    rows = {row["strategy"]: row for row in json.loads((state / "forward.json").read_bytes())["days"]}
    assert rows["A"]["entry_review"] == "INPUT_MISSING"
    assert rows["B"]["entry_review"] == "REVIEWED"


def test_wrong_day_saved_proof_cannot_freeze(tmp_path):
    research = tmp_path / "research"
    research.mkdir()
    settings, state, eligibility = _settings(tmp_path, Tape(research))
    path = state / "evidence" / f"{FIRST}.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({"date": "2026-12-13", "basis_day": "2026-12-11",
                                "checked_at": _at("2026-12-13", "08:45"), "eligibility": eligibility}))
    result = run_cycle("morning", settings, collect=True, clock=_clock(FIRST, "08:45"))
    assert result["freeze"]["reason"] == "DATED_ELIGIBILITY_INVALID"
    assert not (state / "forward.json").exists()


def test_notice_response_finishing_at_open_cannot_publish(tmp_path, monkeypatch):
    research = tmp_path / "research"
    research.mkdir()
    settings, state, _ = _settings(tmp_path, Tape(research))
    monkeypatch.setattr(paper_forward_source, "_MINIMUM_MARKET_ROWS", 1)
    current = datetime.fromisoformat(_at(FIRST, "08:59"))

    def finish():
        nonlocal current
        current = datetime.fromisoformat(_at(FIRST, "09:00"))

    loader, calls = _notice_fixture(finish=finish)
    result = run_cycle("morning", settings, collect=True, clock=lambda: current, collect_notices=loader)
    assert result["status"] == "PREOPEN_WINDOW_MISSED"
    assert len(calls) == 1
    assert not (state / "evidence" / f"{FIRST}.json").exists()
    assert not (state / "forward.json").exists()


def test_phase_receipt_survives_late_retry_and_has_separate_close_outcome(tmp_path):
    settings = tmp_path / "settings.json"
    settings.write_text(json.dumps({"state_dir": str(tmp_path), "calendar": {"sessions": [{"date": FIRST}]}}))
    (tmp_path / "forward.json").write_text(json.dumps({
        "mode": "FORWARD_PAPER", "_paper_forward_ab": {"environment": "DESK_LOCAL_FORWARD"},
        "days": [{"date": FIRST, "strategy": arm, "entry_review": "REVIEWED",
                  "holdings_review": "REVIEWED", "reconciliation": {"status": "PENDING"}} for arm in ("A", "B")],
    }))
    def record(phase, status, start, finish):
        paper_forward_cycle.record_phase(settings, phase, {"status": status, "date": FIRST},
                                         _clock(FIRST, start)(), _clock(FIRST, finish)())

    record("morning", "FROZEN", "08:45", "08:48")
    path = tmp_path / "runs" / f"{FIRST}__morning.json"
    initial = path.read_bytes()
    record("morning", "OUTSIDE_PREOPEN_WINDOW", "09:01", "09:02")
    assert path.read_bytes() == initial
    record("after-close", "PENDING_OFFICIAL_PRICES", "15:45", "15:46")
    close = json.loads((tmp_path / "runs" / f"{FIRST}__after-close.json").read_bytes())
    assert close["arms"] == {"A": "PENDING", "B": "PENDING"}
    assert close["phase"] == "after-close"



def test_official_date_only_blocks_target_session_and_unverified_empty_is_never_clear():
    from stock_monitor.paper_forward_notices import _DISCLOSURES, collect_candidate_notices

    now = _clock(FIRST, "08:46")
    cutoff = _clock(FIRST, "09:00")()
    candidates = {"000020": {"market": "KOSDAQ", "stock_name": "테스트"}}
    fixture, _ = _notice_fixture(notice=("테스트", "00002", "중간배당락(배당락일: 2026.12.15)"))
    evidence = fixture(candidates, "2026-11-16", FIRST, cutoff, now)
    assert evidence["candidates"]["000020"]["status"] == "CLEAR"
    assert evidence["candidates"]["000020"]["notices"][0]["effective_days"] == ["2026-12-15"]

    def request(path, params):
        before_table = "<em>2026년 12월 14일 현재</em>" if path != _DISCLOSURES else ""
        body = '<tr><td>조회된 결과값이 없습니다.</td></tr>' if path != _DISCLOSURES else ""
        page = f"{before_table}<table><tbody>{body}</tbody></table>전체 <em>0</em>건 : <strong>1</strong>/1"
        return page.encode(), now()

    evidence = collect_candidate_notices(candidates, "2026-11-16", FIRST, cutoff, now, request=request)
    assert evidence["candidates"]["000020"]["status"] == "UNRESOLVED"
    assert evidence["sources"]["market_notices"]["reason"] == "UNVERIFIED_EMPTY_RESULT"


def test_published_attachment_links_are_bound_to_the_notice_and_provide_effective_day():
    from stock_monitor.paper_forward_notices import _document

    clock = _clock(FIRST, "08:46")
    body = {
        "/common/disclsviewer.do?method=search&acptno=20261211000123":
            "<select><option value='20261211009999|Y'selected='selected'>안내</option></select>",
        "/common/disclsviewer.do?method=searchContents&docNo=20261211009999":
            "parent.setPath('','https://kind.krx.co.kr/external/2026/12/11/000123/20261211009999/99321.htm')",
        "/external/2026/12/11/000123/20261211009999/99321.htm":
            "<table><tr><td>4. 적용일</td><td>2026-12-14</td></tr></table>",
    }

    def request(path, params):
        assert params is None
        return body[path].encode(), clock()

    evidence = _document({"receipt": "20261211000123"}, _clock(FIRST, "09:00")(), clock, request)
    assert evidence["effective_days"] == [FIRST]
    assert len(evidence["artifact_pages"]) == 3
    assert all(len(page["sha256"]) == 64 for page in evidence["artifact_pages"])

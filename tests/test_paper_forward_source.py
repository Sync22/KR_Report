from datetime import datetime
import json

import pytest

from stock_monitor import paper_forward_source
from stock_monitor.paper_forward_source import load_forward_input, validate_market_roster
from test_paper_forward_ab import FIRST, Tape


@pytest.mark.parametrize(("previous_count", "current_count"), [(935, 801), (1835, 801)])
def test_rejects_a_large_drop_from_the_previous_market_roster(previous_count, current_count):
    previous = {f"{code:06}" for code in range(previous_count)}
    current = set(sorted(previous)[:current_count])

    with pytest.raises(ValueError, match=f"{current_count}/{previous_count}"):
        validate_market_roster(previous, current)


@pytest.mark.parametrize(("previous_count", "missing_count"), [(935, 99), (1835, 135)])
def test_allows_small_or_substantial_but_non_abnormal_listing_changes(previous_count, missing_count):
    previous = {f"{code:06}" for code in range(previous_count)}
    current = set(sorted(previous)[missing_count:])

    validate_market_roster(previous, current)


def test_missing_previous_roster_does_not_block_admission():
    validate_market_roster(set(), {"005930"})


@pytest.mark.parametrize("phase", ("freeze", "settle"))
def test_large_roster_drop_blocks_only_the_affected_market(tmp_path, monkeypatch, phase):
    tape = Tape(tmp_path)
    truncated_codes = ("000030", "000040", "000050")
    if phase == "freeze":
        tape.archive_session("2026-12-10", omit=truncated_codes)
    else:
        tape.archive_session(FIRST, omit=truncated_codes)
    tape.prepare(phase, FIRST)
    evidence = json.loads(tape.evidence.read_text(encoding="utf-8"))
    evidence["mode"] = "FORWARD_PAPER"
    tape.evidence.write_text(json.dumps(evidence), encoding="utf-8")
    monkeypatch.setattr(paper_forward_source, "_MINIMUM_MARKET_ROWS", 1)
    monkeypatch.setattr(paper_forward_source, "_MINIMUM_ROSTER_MISSING", 1)

    loaded = load_forward_input(
        tape.evidence, tape.archive, phase=phase,
        now=datetime.fromisoformat(f"{FIRST}T{'08:45' if phase == 'freeze' else '16:05'}:00+09:00"),
    )

    assert "market roster overlap 2/5; 3 prior codes missing" in loaded["market_errors"]["KOSPI"]
    if phase == "freeze":
        assert loaded["available_markets"] == {"KOSPI", "KOSDAQ"}
        assert loaded["entry_ready_markets"] == {"KOSDAQ"}
    else:
        assert loaded["available_markets"] == {"KOSDAQ"}
        assert {row["market"] for row in loaded["observations"].values()} == {"KOSDAQ"}

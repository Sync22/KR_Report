import copy
import json
import math
from pathlib import Path

import pytest

from stock_monitor.analysis.target_observation import (
    evaluate_target_observation,
    target_window_end,
)


FIXTURE_PATH = Path(__file__).parent / "fixtures" / "target_observation_contract.json"
FIXTURE = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", FIXTURE["cases"], ids=lambda case: case["name"])
def test_evaluate_target_observation_matches_shared_contract(case: dict) -> None:
    result = evaluate_target_observation(case["input"])

    for field, expected in case["expected"].items():
        assert result[field] == expected

    input_value = case["input"]
    if input_value.get("horizon_days") is not None:
        assert result["expected_end"] == target_window_end(
            input_value["report_business_date"], input_value["horizon_days"]
        )


def test_target_window_end_counts_confirmed_2026_market_sessions() -> None:
    assert target_window_end("2026-08-14", 1) == "2026-08-18"
    assert target_window_end("2026-08-14", 20) == "2026-09-14"


def test_target_calendar_coverage_and_year_end_boundary() -> None:
    assert target_window_end("2024-04-09", 1) == "2024-04-11"
    assert target_window_end("2025-01-24", 1) == "2025-01-31"
    assert target_window_end("2026-12-30", 0) == "2026-12-30"
    assert target_window_end("2026-12-30", 1) is None
    assert target_window_end("2027-01-04", 0) is None


def test_retrospective_bar_can_be_fetched_after_its_session() -> None:
    case = copy.deepcopy(next(case for case in FIXTURE["cases"] if case["name"] == "D2"))
    case["input"]["prices"][1]["price_fetched_at"] = "2026-10-01T18:00:00+09:00"

    result = evaluate_target_observation(case["input"])

    assert result["status"] == "HIT"
    assert result["evidence_level"] == "VERIFIED"
    assert result["first_hit_date"] == "2026-08-12"


@pytest.mark.parametrize(
    "timestamp",
    ["2026-08-12T18:00:00.1234567+09:00", "2026-08-12T18:00:00"],
)
def test_non_offset_or_overprecision_price_timestamp_is_not_verified(timestamp: str) -> None:
    case = copy.deepcopy(next(case for case in FIXTURE["cases"] if case["name"] == "D2"))
    case["input"]["prices"][2]["price_fetched_at"] = timestamp

    result = evaluate_target_observation(case["input"])

    assert result["status"] == "INSUFFICIENT_DATA"
    assert result["evidence_level"] == "PROVISIONAL"
    assert result["observed_crossing_date"] == "2026-08-12"
    assert result["first_hit_date"] is None


def test_non_finite_target_or_price_is_not_accepted() -> None:
    target_case = copy.deepcopy(next(case for case in FIXTURE["cases"] if case["name"] == "D2"))
    target_case["input"]["target_price"] = math.inf
    assert evaluate_target_observation(target_case["input"])["status"] == "INSUFFICIENT_DATA"

    price_case = copy.deepcopy(next(case for case in FIXTURE["cases"] if case["name"] == "D2"))
    price_case["input"]["prices"][2]["high_price"] = math.inf
    result = evaluate_target_observation(price_case["input"])
    assert result["status"] == "INSUFFICIENT_DATA"
    assert result["observed_crossing_date"] is None

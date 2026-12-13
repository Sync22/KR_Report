from __future__ import annotations

from datetime import date, datetime, timezone
from gzip import open as gzip_open
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
from urllib.error import URLError
from urllib.request import Request

import pytest

from stock_monitor.paper_forward_capture import (
    CAPTURE_START,
    KST,
    MAX_RESPONSE_BYTES,
    capture_previous_market,
)


RUN_DAY = date(2026, 12, 14)
BASIS_DAY = date(2026, 12, 11)
AUTH_KEY = "mock-test-auth-secret"


class FakeResponse(BytesIO):
    def __init__(self, body: bytes, status: int = 200):
        super().__init__(body)
        self.status = status

    def getcode(self) -> int:
        return self.status

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()


def _rows(market: str = "KOSPI", count: int = 801) -> list[dict[str, str]]:
    rows = []
    for index in range(count):
        rows.append({
            "BAS_DD": BASIS_DAY.strftime("%Y%m%d"),
            "ISU_CD": f"{100000 + index:06d}",
            "ISU_NM": f"종목{index}",
            "MKT_NM": market,
            "TDD_OPNPRC": "10000",
            "TDD_HGPRC": "10500",
            "TDD_LWPRC": "9500",
            "TDD_CLSPRC": "10300",
            "ACC_TRDVOL": "100",
            "ACC_TRDVAL": "1030000",
            "LIST_SHRS": "1000000",
            "CMPPREVDD_PRC": "0",
        })
    return rows


def _capture_args(tmp_path: Path, *, market: str = "KOSPI") -> dict:
    return {
        "market": market,
        "run_day": RUN_DAY,
        "basis_day": BASIS_DAY,
        "opens_at": datetime(2026, 12, 14, 9, tzinfo=KST),
        "archive_dir": tmp_path / "archive",
        "attempts_dir": tmp_path / "attempts",
        "auth_key": AUTH_KEY,
        "base_url": "https://data-dbg.krx.co.kr/",
        "timeout_seconds": 12,
        "clock": lambda: datetime(2026, 12, 14, 8, 45, tzinfo=KST),
    }


def _write_prior_empty_attempt(attempts: Path, market: str) -> None:
    key = f"2026-12-11__2026-12-11__{market.lower()}"
    attempts.mkdir(parents=True, exist_ok=True)
    (attempts / f"{key}.attempt.json").write_text(
        json.dumps({"status": "IN_FLIGHT", "run_day": "2026-12-11", "business_date": "2026-12-11"}),
        encoding="utf-8",
    )
    response = b'{"OutBlock_1":[]}'
    (attempts / f"{key}.receipt.json").write_text(json.dumps({
        "status": "NO_ROWS", "market": market, "run_day": "2026-12-11", "business_date": "2026-12-11",
        "http_status": 200, "row_count": 0, "response_body_sha256": sha256(response).hexdigest(),
    }), encoding="utf-8")


def test_success_persists_legacy_market_archive_and_raw_hash_without_auth_value(tmp_path):
    request_rows = _rows()
    response_body = json.dumps({"token": AUTH_KEY, "OutBlock_1": request_rows}, separators=(",", ":")).encode()
    requests = []

    def open_request(http_request: Request, *, timeout: float):
        requests.append(http_request)
        assert http_request.get_method() == "POST"
        assert http_request.full_url == "https://data-dbg.krx.co.kr/svc/apis/sto/stk_bydd_trd"
        assert json.loads(http_request.data) == {"basDd": "20261211"}
        assert http_request.get_header("Auth_key") == AUTH_KEY
        assert timeout == 12
        return FakeResponse(response_body)

    result = capture_previous_market(**(_capture_args(tmp_path) | {"open_request": open_request}))

    assert result["status"] == "CAPTURED"
    assert result["market"] == "KOSPI"
    assert result["business_date"] == "2026-12-11"
    assert result["run_day"] == "2026-12-14"
    assert result["requests"] == 1
    assert result["row_count"] == 801
    assert result["response_body_sha256"] == sha256(response_body).hexdigest()
    assert "receipt_path" in result and "attempt_path" in result

    saved_receipt = Path(result["receipt_path"]).read_text(encoding="utf-8")
    assert AUTH_KEY not in saved_receipt
    assert "[REDACTED]" in saved_receipt
    assert len(requests) == 1

    archive_path = Path(result["archive_path"])
    with gzip_open(archive_path, "rt", encoding="utf-8") as stream:
        archive = json.load(stream)
    assert set(archive) == {"endpoint", "business_date", "requested_at", "received_at", "status", "row_count", "rows"}
    assert archive["endpoint"] == "stock-kospi-daily"
    assert archive["business_date"] == "2026-12-11"
    assert archive["status"] == 200
    assert archive["row_count"] == 801
    assert result["archive_sha256"] == sha256(archive_path.read_bytes()).hexdigest()

    repeated = capture_previous_market(**(
        _capture_args(tmp_path) | {"open_request": lambda *_args, **_kwargs: pytest.fail("archive reuse sent HTTP")}
    ))
    assert repeated["status"] == "REUSED"
    assert repeated["requests"] == 0
    assert repeated["archive_sha256"] == result["archive_sha256"]
    assert [path.name for path in (tmp_path / "archive").iterdir()] == ["stock-kospi-daily_2026-12-11.json.gz"]


@pytest.mark.parametrize("stock_code", ["00104K", "0099X0"])
def test_official_six_character_alphanumeric_stock_codes_are_accepted(tmp_path, stock_code):
    request_rows = _rows()
    request_rows[0]["ISU_CD"] = stock_code
    response_body = json.dumps({"OutBlock_1": request_rows}, separators=(",", ":")).encode()

    result = capture_previous_market(**(
        _capture_args(tmp_path) | {"open_request": lambda *_args, **_kwargs: FakeResponse(response_body)}
    ))

    assert result["status"] == "CAPTURED"
    assert result["row_count"] == len(request_rows)


def test_prior_empty_attempt_does_not_block_a_distinct_next_morning_basis_capture(tmp_path):
    args = _capture_args(tmp_path)
    _write_prior_empty_attempt(args["attempts_dir"], "KOSPI")
    requests = []

    def open_request(http_request, *, timeout):
        requests.append(http_request)
        return FakeResponse(json.dumps({"OutBlock_1": _rows()}, separators=(",", ":")).encode())

    result = capture_previous_market(**(args | {"open_request": open_request}))
    assert result["status"] == "CAPTURED"
    assert result["business_date"] == "2026-12-11"
    assert result["run_day"] == "2026-12-14"
    assert len(requests) == 1
    assert (args["attempts_dir"] / "2026-12-11__2026-12-11__kospi.receipt.json").exists()
    assert (args["attempts_dir"] / "2026-12-14__2026-12-11__kospi.receipt.json").exists()


def test_no_rows_response_is_retained_and_same_run_is_never_retried(tmp_path):
    args = _capture_args(tmp_path, market="KOSDAQ")
    calls = []

    def open_request(http_request, *, timeout):
        calls.append(http_request)
        return FakeResponse(b'{"OutBlock_1":[]}')

    result = capture_previous_market(**(args | {"open_request": open_request}))
    assert result["status"] == "NO_ROWS"
    assert result["http_status"] == 200
    assert result["response_body_sha256"] == sha256(b'{"OutBlock_1":[]}').hexdigest()
    assert result["response_metadata"] == {}
    assert result["requests"] == 1
    assert not (args["archive_dir"] / "stock-kosdaq-daily_2026-12-11.json.gz").exists()

    duplicate = capture_previous_market(**(args | {"open_request": lambda *_a, **_k: pytest.fail("duplicate sent HTTP")}))
    assert duplicate["status"] == "ALREADY_ATTEMPTED"
    assert duplicate["previous_status"] == "NO_ROWS"
    assert duplicate["requests"] == 0
    assert len(calls) == 1


@pytest.mark.parametrize(
    ("run_day", "basis_day", "now", "base_url", "expected"),
    [
        (date(2026, 12, 11), BASIS_DAY, datetime(2026, 12, 11, 8, 45, tzinfo=KST),
         "https://data-dbg.krx.co.kr", "earlier date"),
        (RUN_DAY, BASIS_DAY, datetime(2026, 12, 14, 8, 44, 59, tzinfo=KST),
         "https://data-dbg.krx.co.kr", "08:45"),
        (RUN_DAY, BASIS_DAY, datetime(2026, 12, 14, 9, 0, tzinfo=KST),
         "https://data-dbg.krx.co.kr", "08:45"),
        (RUN_DAY, BASIS_DAY, datetime(2026, 12, 14, 8, 45, tzinfo=KST),
         "https://example.com", "restricted to https"),
    ],
)
def test_invalid_day_window_or_endpoint_fails_before_any_request(tmp_path, run_day, basis_day, now, base_url, expected):
    args = _capture_args(tmp_path) | {"run_day": run_day, "basis_day": basis_day, "clock": lambda: now,
                                     "base_url": base_url}
    calls = []

    def open_request(*request_args, **kwargs):
        calls.append(request_args)
        return FakeResponse(b"{}")

    with pytest.raises(ValueError, match=expected):
        capture_previous_market(**(args | {"open_request": open_request}))
    assert calls == []
    assert not list(args["attempts_dir"].glob("*.attempt.json")) if args["attempts_dir"].exists() else True


def test_invalid_existing_archive_is_preserved_without_network_or_overwrite(tmp_path):
    args = _capture_args(tmp_path)
    args["archive_dir"].mkdir()
    path = args["archive_dir"] / "stock-kospi-daily_2026-12-11.json.gz"
    path.write_bytes(b"existing malformed archive")
    before = path.read_bytes()

    with pytest.raises(ValueError, match="existing KRX archive"):
        capture_previous_market(**(args | {"open_request": lambda *_a, **_k: pytest.fail("invalid archive was refetched")}))

    assert path.read_bytes() == before


def test_archive_only_recovery_preserves_real_clock_and_one_attempt_per_day(tmp_path):
    actual = datetime(2026, 12, 13, 18, 20, tzinfo=KST)
    args = _capture_args(tmp_path) | {
        "run_day": actual.date(), "clock": lambda: actual, "recover_basis": True,
        "open_request": lambda *_a, **_k: FakeResponse(json.dumps({"OutBlock_1": _rows()}).encode()),
    }
    with pytest.raises(ValueError, match="December 11"):
        capture_previous_market(**(args | {"basis_day": date(2026, 12, 10)}))
    result = capture_previous_market(**args)
    assert result["requested_at"] == actual.isoformat() == result["received_at"]
    assert result["status"] == "CAPTURED"
    assert result["business_date"] == "2026-12-11"
    assert capture_previous_market(**args)["requests"] == 0


def test_truncated_roster_never_becomes_an_official_archive(tmp_path):
    args = _capture_args(tmp_path)
    prior = date(2026, 12, 10)
    args["archive_dir"].mkdir()
    previous_file = args["archive_dir"] / "stock-kospi-daily_2026-12-10.json.gz"
    previous_rows = [row | {"BAS_DD": "20261210"} for row in _rows(count=935)]
    with gzip_open(previous_file, "wt", encoding="utf-8") as stream:
        json.dump({"endpoint": "stock-kospi-daily", "business_date": prior.isoformat(),
                   "requested_at": "2026-12-11T08:45:00+09:00", "received_at": "2026-12-11T08:45:01+09:00",
                   "status": 200, "row_count": len(previous_rows), "rows": previous_rows}, stream)
    result = capture_previous_market(**args, previous_day=prior, open_request=lambda *_a, **_k:
                                     FakeResponse(json.dumps({"OutBlock_1": _rows()}).encode()))
    assert result["status"] == "INCOMPLETE_MARKET_ROWS"
    assert not (args["archive_dir"] / "stock-kospi-daily_2026-12-11.json.gz").exists()
    assert Path(result["receipt_path"]).is_file()


def test_final_settlement_uses_the_verified_later_open(tmp_path):
    actual = datetime(2027, 1, 4, 8, 45, tzinfo=KST)
    args = _capture_args(tmp_path) | {
        "run_day": actual.date(), "basis_day": date(2026, 12, 30),
        "opens_at": actual.replace(hour=10, minute=0), "clock": lambda: actual,
        "open_request": lambda *_a, **_k: FakeResponse(b'{"OutBlock_1":[]}'),
    }
    assert capture_previous_market(**args)["status"] == "NO_ROWS"


def test_unreadable_prior_does_not_destroy_a_valid_new_response(tmp_path):
    args = _capture_args(tmp_path)
    args["archive_dir"].mkdir()
    prior_file = args["archive_dir"] / "stock-kospi-daily_2026-12-10.json.gz"
    prior_file.write_bytes(b"broken prior")
    result = capture_previous_market(
        **args, previous_day=date(2026, 12, 10),
        open_request=lambda *_a, **_k: FakeResponse(json.dumps({"OutBlock_1": _rows()}).encode()),
    )
    assert result["status"] == "CAPTURED"
    assert result["response_metadata"]["roster_check"] == "PRIOR_UNAVAILABLE"
    assert prior_file.read_bytes() == b"broken prior"

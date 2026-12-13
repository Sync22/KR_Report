"""One-shot local KRX capture for a dated December A/B forward observation."""

from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
from typing import Callable
from urllib import error, request
from urllib.parse import urlsplit

from stock_monitor.fetch.krx_api import KrxEndpoint, resolve_krx_endpoints
from stock_monitor.file_lock import exclusive_file_lock
from stock_monitor.paper_forward_source import validate_market_roster
from stock_monitor.paper_ledger import FIRST_BASIS_DATE, PAPER_START


KST = timezone(timedelta(hours=9))
CAPTURE_START = time(8, 45)
MAX_RESPONSE_BYTES = 8 * 1024 * 1024
MINIMUM_MARKET_ROWS = 801
_MARKETS = {"KOSPI": "stock-kospi-daily", "KOSDAQ": "stock-kosdaq-daily"}
_CODE_PATTERN = re.compile(r"^[0-9A-Z]{6}$")
_FIELDS = (
    "BAS_DD", "ISU_CD", "ISU_NM", "MKT_NM", "TDD_OPNPRC", "TDD_HGPRC", "TDD_LWPRC",
    "TDD_CLSPRC", "ACC_TRDVOL", "ACC_TRDVAL", "LIST_SHRS", "CMPPREVDD_PRC",
)


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def _aware(value: datetime, *, label: str) -> datetime:
    if not isinstance(value, datetime) or value.utcoffset() is None:
        raise ValueError(f"{label} must include a UTC offset")
    return value.astimezone(KST)


def _market_endpoint(market: str) -> KrxEndpoint:
    if market not in _MARKETS:
        raise ValueError("market must be KOSPI or KOSDAQ")
    return resolve_krx_endpoints(_MARKETS[market])[0]


def _official_origin(value: str) -> str:
    if not isinstance(value, str):
        raise ValueError("KRX base URL must be the official HTTPS origin")
    parts = urlsplit(value.strip())
    try:
        port = parts.port
    except ValueError as exc:
        raise ValueError("invalid KRX base URL port") from exc
    if (
        parts.scheme != "https" or parts.hostname != "data-dbg.krx.co.kr"
        or port not in (None, 443) or parts.username is not None or parts.password is not None
        or parts.path not in ("", "/") or parts.query or parts.fragment
    ):
        raise ValueError("KRX capture is restricted to https://data-dbg.krx.co.kr")
    return "https://data-dbg.krx.co.kr"


def _write_exclusive_json(path: Path, value: dict) -> None:
    encoded = (json.dumps(value, ensure_ascii=False, sort_keys=True, allow_nan=False) + "\n").encode("utf-8")
    with path.open("xb") as stream:
        stream.write(encoded)
        stream.flush()
        os.fsync(stream.fileno())


def _archive_rows(market: str, day: date, rows: object) -> list[dict]:
    if not isinstance(rows, list) or len(rows) < MINIMUM_MARKET_ROWS:
        raise ValueError("market-wide daily response has fewer than 801 rows")
    result, stock_codes = [], set()
    for row in rows:
        if not isinstance(row, dict) or not set(_FIELDS).issubset(row):
            raise ValueError("daily response has missing stock fields")
        code = row["ISU_CD"]
        if (
            not isinstance(code, str) or not _CODE_PATTERN.fullmatch(code) or code in stock_codes
            or not isinstance(row["ISU_NM"], str) or not row["ISU_NM"].strip()
            or row["MKT_NM"] != market or row["BAS_DD"] != day.strftime("%Y%m%d")
        ):
            raise ValueError("daily response has a duplicate or mismatched market row")
        stock_codes.add(code)
        try:
            opening, high, low, close, volume, turnover, shares = (
                int(str(row[key]).replace(",", "")) for key in (
                    "TDD_OPNPRC", "TDD_HGPRC", "TDD_LWPRC", "TDD_CLSPRC",
                    "ACC_TRDVOL", "ACC_TRDVAL", "LIST_SHRS",
                )
            )
            previous_change = int(str(row["CMPPREVDD_PRC"]).replace(",", ""))
        except (ValueError, TypeError) as exc:
            raise ValueError("daily response has a non-integer stock value") from exc
        if min(opening, high, low, volume, turnover) < 0 or close <= 0 or shares <= 0:
            raise ValueError("daily response has an out-of-range stock value")
        inactive = opening == high == low == volume == turnover == 0
        if not inactive and (min(opening, high, low, volume, turnover) <= 0
                             or not low <= min(opening, close) <= max(opening, close) <= high):
            raise ValueError("daily response has inconsistent OHLCV values")
        result.append(row)
    return result


def _valid_archive(path: Path, endpoint: KrxEndpoint, market: str, day: date) -> dict:
    if path.is_symlink():
        raise ValueError("refusing to reuse a linked KRX archive file")
    try:
        with gzip.open(path, "rb") as stream:
            raw = stream.read(MAX_RESPONSE_BYTES + 1)
        if len(raw) > MAX_RESPONSE_BYTES:
            raise ValueError("saved KRX archive exceeds the maximum daily response size")
        stored = json.loads(raw.decode("utf-8-sig"))
        _require(isinstance(stored, dict), "saved KRX archive must be an object")
        requested_at = _aware(datetime.fromisoformat(stored["requested_at"]), label="archive request time")
        received_at = _aware(datetime.fromisoformat(stored["received_at"]), label="archive receipt time")
        if (
            stored["endpoint"] != endpoint.key or stored["business_date"] != day.isoformat()
            or requested_at.date() < day or received_at < requested_at
            or type(stored["status"]) is not int or stored["status"] != 200
            or type(stored["row_count"]) is not int or stored["row_count"] <= 0
            or stored["row_count"] != len(stored["rows"])
        ):
            raise ValueError("saved KRX archive does not match the requested market and date")
        rows = _archive_rows(market, day, stored["rows"])
    except (EOFError, OSError, UnicodeDecodeError, json.JSONDecodeError, KeyError, TypeError, gzip.BadGzipFile) as exc:
        raise ValueError("existing KRX archive is unreadable or invalid and will not be overwritten") from exc
    return stored | {"rows": rows}


def _response_evidence(body: bytes, auth_key: str) -> dict:
    redacted = body.replace(auth_key.encode("utf-8"), b"[REDACTED]")
    try:
        text = redacted.decode("utf-8")
    except UnicodeDecodeError:
        return {"encoding": "base64", "body_b64": _base64(redacted), "truncated": False}
    return {"encoding": "utf-8", "body": text, "truncated": False}


def _base64(value: bytes) -> str:
    import base64

    return base64.b64encode(value).decode("ascii")


def _read_response(response) -> tuple[int, bytes, bool]:
    status = response.getcode()
    body = response.read(MAX_RESPONSE_BYTES + 1)
    if not isinstance(status, int):
        raise ValueError("KRX response did not include an HTTP status")
    if not isinstance(body, bytes):
        raise ValueError("KRX response body was not bytes")
    return status, body[:MAX_RESPONSE_BYTES], len(body) > MAX_RESPONSE_BYTES


def _response_metadata(body: bytes, auth_key: str) -> dict:
    try:
        payload = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return {}
    if not isinstance(payload, dict):
        return {}
    metadata = {}
    for key in ("respCode", "respMsg"):
        value = payload.get(key)
        if isinstance(value, (str, int)) and len(str(value)) <= 512:
            metadata[key] = str(value).replace(auth_key, "[REDACTED]") if isinstance(value, str) else value
    return metadata


def _classify_http_response(
    market: str, day: date, status: int, body: bytes, auth_key: str,
) -> tuple[str, list[dict] | None, dict]:
    if status != 200:
        return "HTTP_ERROR", None, _response_metadata(body, auth_key)
    try:
        payload = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return "INVALID_JSON", None, {}
    if not isinstance(payload, dict) or not isinstance(payload.get("OutBlock_1"), list):
        return "INVALID_RESPONSE_SHAPE", None, _response_metadata(body, auth_key)
    rows = payload["OutBlock_1"]
    if len(rows) == 0:
        return "NO_ROWS", None, _response_metadata(body, auth_key)
    try:
        rows = _archive_rows(market, day, rows)
    except (TypeError, ValueError) as exc:
        return "INVALID_MARKET_ROWS", None, {
            **_response_metadata(body, auth_key), "validation_reason": str(exc),
        }
    if len(rows) < MINIMUM_MARKET_ROWS:
        return "INCOMPLETE_MARKET_ROWS", None, _response_metadata(body, auth_key)
    return "CAPTURED", rows, _response_metadata(body, auth_key)


def _capture_result_path(attempt_path: Path) -> Path:
    return attempt_path.with_name(attempt_path.name.replace(".attempt.json", ".receipt.json"))


def _read_saved_result(receipt_path: Path, market: str, run_day: date, basis_day: date) -> dict:
    try:
        result = json.loads(receipt_path.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError("the immutable capture receipt is unreadable; it will not be repeated") from exc
    if (
        result.get("market") != market or result.get("run_day") != run_day.isoformat()
        or result.get("business_date") != basis_day.isoformat()
    ):
        raise ValueError("the existing immutable capture receipt does not match this capture key")
    return result


def _open_market_request(http_request: request.Request, *, timeout: float, open_request=None):
    if open_request is not None:
        return open_request(http_request, timeout=timeout)
    return request.build_opener(_NoRedirect()).open(http_request, timeout=timeout)


class _NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def capture_previous_market(
    *,
    market: str,
    run_day: date,
    basis_day: date,
    opens_at: datetime | None,
    archive_dir: Path,
    attempts_dir: Path,
    auth_key: str,
    base_url: str = "https://data-dbg.krx.co.kr",
    timeout_seconds: float = 15.0,
    previous_day: date | None = None,
    recover_basis: bool = False,
    clock: Callable[[], datetime] = lambda: datetime.now(KST),
    open_request=None,
) -> dict:
    """Capture and retain at most one explicit previous-day whole-market KRX POST per run."""
    endpoint = _market_endpoint(market)
    if not isinstance(run_day, date) or isinstance(run_day, datetime):
        raise ValueError("run_day must be a date")
    if not isinstance(basis_day, date) or isinstance(basis_day, datetime) or basis_day >= run_day:
        raise ValueError("basis_day must be an earlier date than run_day")
    if not isinstance(auth_key, str) or not auth_key.strip():
        raise ValueError("the approved KRX authentication setting is unavailable")
    if type(timeout_seconds) not in (int, float) or not 1 <= timeout_seconds <= 60:
        raise ValueError("KRX request timeout must be between 1 and 60 seconds")
    origin = _official_origin(base_url)
    open_time = None
    if recover_basis:
        if basis_day != FIRST_BASIS_DATE:
            raise ValueError("archive recovery is limited to the December 11 basis")
        if run_day == PAPER_START:
            raise ValueError("use the scheduled morning capture on the first session")
    else:
        open_time = _aware(opens_at, label="official open")
        if open_time.date() != run_day or open_time.time() <= CAPTURE_START:
            raise ValueError("verified KRX opening time must follow the capture start on the run day")

    archives = Path(archive_dir).expanduser().absolute()
    attempts = Path(attempts_dir).expanduser().absolute()
    archive_path = archives / f"{endpoint.key}_{basis_day.isoformat()}.json.gz"
    key = f"{run_day.isoformat()}__{basis_day.isoformat()}__{market.lower()}"
    attempt_path = attempts / f"{key}.attempt.json"
    receipt_path = _capture_result_path(attempt_path)
    archive_lock_path = attempts / f".{endpoint.key}_{basis_day.isoformat()}.archive.lock"
    request_url = origin + endpoint.path

    with exclusive_file_lock(attempt_path.with_suffix(".lock")):
        current = _aware(clock(), label="local capture clock")
        if current.date() != run_day or (open_time is not None and not CAPTURE_START <= current.time() < open_time.time()):
            raise ValueError("a new KRX capture is allowed only from 08:45 KST through the verified pre-open window")

        if archive_path.exists():
            if archive_path.is_symlink():
                raise ValueError("refusing to reuse a linked KRX archive file")
            with exclusive_file_lock(archive_lock_path):
                stored = _valid_archive(archive_path, endpoint, market, basis_day)
            return {
                "status": "REUSED", "market": market, "run_day": run_day.isoformat(),
                "business_date": basis_day.isoformat(), "archive_path": str(archive_path),
                "archive_sha256": hashlib.sha256(archive_path.read_bytes()).hexdigest(),
                "row_count": len(stored["rows"]), "requests": 0,
            }

        if attempt_path.exists():
            prior = _read_saved_result(receipt_path, market, run_day, basis_day) if receipt_path.exists() else None
            return {
                "status": "ALREADY_ATTEMPTED", "market": market, "run_day": run_day.isoformat(),
                "business_date": basis_day.isoformat(), "attempt_path": str(attempt_path),
                "receipt_path": str(receipt_path) if prior is not None else None,
                "previous_status": prior["status"] if prior is not None else "INCOMPLETE_ATTEMPT",
                "requests": 0,
            }

        request_time = current.isoformat()
        http_request = request.Request(
            request_url,
            data=json.dumps({"basDd": basis_day.strftime("%Y%m%d")}, separators=(",", ":")).encode("utf-8"),
            method="POST",
            headers={"AUTH_KEY": auth_key.strip(), "Content-Type": "application/json", "User-Agent": "stock-monitor/0.1"},
        )
        reservation = {
            "market": market, "run_day": run_day.isoformat(), "business_date": basis_day.isoformat(),
            "requested_at": request_time, "request_url": request_url, "request_method": "POST",
            "request_parameters": {"basDd": basis_day.strftime("%Y%m%d")}, "status": "IN_FLIGHT",
        }
        attempts.mkdir(parents=True, exist_ok=True)
        _write_exclusive_json(attempt_path, reservation)

        body = b""
        body_truncated = False
        received_at = _aware(clock(), label="local capture clock").isoformat()
        http_status = None
        exception_type = None
        response_metadata = {}
        try:
            response = _open_market_request(http_request, timeout=float(timeout_seconds), open_request=open_request)
            with response as active_response:
                http_status, body, body_truncated = _read_response(active_response)
            received_at = _aware(clock(), label="local capture clock").isoformat()
            if body_truncated:
                status, rows, response_metadata = "RESPONSE_TOO_LARGE", None, {}
            else:
                status, rows, response_metadata = _classify_http_response(
                    market, basis_day, http_status, body, auth_key.strip(),
                )
        except error.HTTPError as exc:
            http_status = int(exc.code)
            try:
                body = exc.read(MAX_RESPONSE_BYTES + 1)
                if not isinstance(body, bytes):
                    body = b""
            finally:
                exc.close()
            received_at = _aware(clock(), label="local capture clock").isoformat()
            body_truncated = len(body) > MAX_RESPONSE_BYTES
            body = body[:MAX_RESPONSE_BYTES]
            status, rows = "HTTP_ERROR", None
            response_metadata = {} if body_truncated else _response_metadata(body, auth_key.strip())
        except Exception as exc:
            status, rows = "TRANSPORT_ERROR", None
            exception_type = type(exc).__name__
            received_at = _aware(clock(), label="local capture clock").isoformat()

        if rows is not None and previous_day:
            previous_path = archives / f"{endpoint.key}_{previous_day.isoformat()}.json.gz"
            try:
                previous = _valid_archive(previous_path, endpoint, market, previous_day)
            except ValueError:
                # Retain the new source. Freeze independently checks every required session.
                response_metadata["roster_check"] = "PRIOR_UNAVAILABLE"
            else:
                try:
                    validate_market_roster(
                        {row["ISU_CD"] for row in previous["rows"]}, {row["ISU_CD"] for row in rows},
                    )
                except ValueError as exc:
                    status, rows = "INCOMPLETE_MARKET_ROWS", None
                    response_metadata["validation_reason"] = str(exc)
        raw_digest = hashlib.sha256(body).hexdigest() if body else None
        result = {
            **reservation, "received_at": received_at, "http_status": http_status, "status": status,
            "attempt_path": str(attempt_path), "receipt_path": str(receipt_path),
            "response_body_bytes": len(body), "response_body_sha256": raw_digest,
            "response_body_sha256_scope": (
                f"captured_prefix_{MAX_RESPONSE_BYTES}_bytes" if body_truncated
                else "complete_body" if body else "none"
            ),
            "response_body_evidence": (
                _response_evidence(body, auth_key.strip()) | {"truncated": True} if body_truncated
                else _response_evidence(body, auth_key.strip()) if body else None
            ),
            "response_metadata": response_metadata, "exception_type": exception_type,
            "requests": 1,
        }
        if rows is not None:
            stored = {
                "endpoint": endpoint.key, "business_date": basis_day.isoformat(),
                "requested_at": request_time, "received_at": received_at,
                "status": http_status, "row_count": len(rows), "rows": rows,
            }
            archive_payload = gzip.compress(
                (json.dumps(stored, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8"),
                mtime=0,
            )
            archives.mkdir(parents=True, exist_ok=True)
            with exclusive_file_lock(archive_lock_path):
                if archive_path.exists():
                    existing = _valid_archive(archive_path, endpoint, market, basis_day)
                    result.update(status="REUSED", row_count=len(existing["rows"]), requests=1)
                else:
                    with archive_path.open("xb") as stream:
                        stream.write(archive_payload)
                        stream.flush()
                        os.fsync(stream.fileno())
                    result.update(
                        status="CAPTURED", archive_path=str(archive_path),
                        archive_sha256=hashlib.sha256(archive_payload).hexdigest(), row_count=len(rows),
                    )
        _write_exclusive_json(receipt_path, result)
        return result

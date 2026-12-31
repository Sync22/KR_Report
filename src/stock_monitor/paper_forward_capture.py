"""One-shot local KRX capture for a dated December A/B forward observation."""

from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone
from email.utils import parsedate_to_datetime
import gzip
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import re
import stat
import time as time_module
from typing import Callable
from urllib import error, request
from urllib.parse import urlsplit

from stock_monitor.fetch.krx_api import (
    KRX_OPENAPI_RETIRED,
    KrxEndpoint,
    KrxOpenApiRetiredError,
    resolve_krx_endpoints,
)
from stock_monitor.file_lock import exclusive_file_lock
from stock_monitor.paper_forward_source import validate_market_roster
from stock_monitor.paper_ledger import FIRST_BASIS_DATE, PAPER_START


KST = timezone(timedelta(hours=9))
CAPTURE_START = time(8, 45)
MAX_RESPONSE_BYTES = 8 * 1024 * 1024
MINIMUM_MARKET_ROWS = 801
_MARKETS = {"KOSPI": "stock-kospi-daily", "KOSDAQ": "stock-kosdaq-daily"}
_CODE_PATTERN = re.compile(r"^[0-9A-Z]{6}$")
_HASH_PATTERN = re.compile(r"^[a-f0-9]{64}$")
_TRANSIENT_HTTP_STATUSES = frozenset({408, 425, 429, 500, 502, 503, 504})
_MAX_ATTEMPTS = 3
_MAX_RETRY_DELAY_SECONDS = 30.0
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


def _read_regular_file(path: Path, maximum: int, label: str) -> bytes:
    if path.is_symlink():
        raise ValueError(f"refusing to read a linked {label} file")
    try:
        before = path.lstat()
        if not stat.S_ISREG(before.st_mode) or before.st_size > maximum:
            raise ValueError(f"{label} file is not a bounded regular file")
        with path.open("rb") as stream:
            opened = os.fstat(stream.fileno())
            if not stat.S_ISREG(opened.st_mode) or (opened.st_dev, opened.st_ino) != (before.st_dev, before.st_ino):
                raise ValueError(f"{label} file changed during open")
            raw = stream.read(maximum + 1)
        after = path.lstat()
        if len(raw) > maximum or (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns) != (
            before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns,
        ):
            raise ValueError(f"{label} file changed during read")
        return raw
    except (OSError, PermissionError) as exc:
        raise ValueError(f"{label} file is unreadable") from exc


def _archive_bytes(raw_archive: bytes, endpoint: KrxEndpoint, market: str, day: date) -> dict:
    try:
        with gzip.GzipFile(fileobj=BytesIO(raw_archive), mode="rb") as stream:
            raw = stream.read(MAX_RESPONSE_BYTES + 1)
        if len(raw) > MAX_RESPONSE_BYTES:
            raise ValueError("saved KRX archive exceeds the maximum daily response size")
        stored = json.loads(raw.decode("utf-8-sig"))
        _require(isinstance(stored, dict), "saved KRX archive must be an object")
        requested_at = _aware(datetime.fromisoformat(stored["requested_at"]), label="archive request time")
        received_at = _aware(datetime.fromisoformat(stored["received_at"]), label="archive receipt time")
        _require(
            stored["endpoint"] == endpoint.key and stored["business_date"] == day.isoformat()
            and requested_at.date() >= day and received_at >= requested_at
            and type(stored["status"]) is int and stored["status"] == 200
            and type(stored["row_count"]) is int and stored["row_count"] > 0
            and stored["row_count"] == len(stored["rows"]),
            "saved KRX archive does not match the requested market and date",
        )
        return stored | {"rows": _archive_rows(market, day, stored["rows"])}
    except (EOFError, UnicodeDecodeError, json.JSONDecodeError, KeyError, TypeError, gzip.BadGzipFile) as exc:
        raise ValueError("saved KRX archive is unreadable or invalid") from exc


def _valid_archive(path: Path, endpoint: KrxEndpoint, market: str, day: date) -> dict:
    try:
        return _archive_bytes(_read_regular_file(path, MAX_RESPONSE_BYTES * 2, "KRX archive"), endpoint, market, day)
    except ValueError as exc:
        raise ValueError("existing KRX archive is unreadable or invalid and will not be overwritten") from exc


def read_verified_alternate(
    manifest_path: Path,
    manifest_sha256: str,
    *,
    market: str,
    session: dict,
    now: datetime,
) -> tuple[dict, bytes]:
    """Validate the external manifest and source without staging or publishing anything."""
    endpoint = _market_endpoint(market)
    _require(isinstance(session, dict), "verified KRX session is required")
    try:
        basis_day = date.fromisoformat(session["date"])
        opened = _aware(datetime.fromisoformat(session["open_at"]), label="official open")
        closed = _aware(datetime.fromisoformat(session["close_at"]), label="official close")
        current = _aware(now, label="alternate admission clock")
    except (KeyError, TypeError, ValueError) as exc:
        raise ValueError("verified KRX session has an invalid day or boundaries") from exc
    _require(opened.date() == basis_day and closed.date() == basis_day and opened < closed,
             "verified KRX session boundaries do not match the archive day")
    _require(opened.time() == time(9) and closed.time() == time(15, 30),
             "alternate archive requires a verified 09:00-15:30 regular session")
    _require(current >= closed, "a KRX alternate is only eligible after the verified final close")
    _require(isinstance(manifest_sha256, str) and _HASH_PATTERN.fullmatch(manifest_sha256.lower()),
             "approved KRX alternate manifest pin is invalid")
    manifest_path = Path(manifest_path).expanduser().absolute()
    manifest_raw = _read_regular_file(manifest_path, 32 * 1024, "approved KRX alternate manifest")
    actual_manifest_hash = hashlib.sha256(manifest_raw).hexdigest()
    _require(actual_manifest_hash == manifest_sha256.lower(), "approved KRX alternate manifest pin does not match")
    try:
        manifest = json.loads(manifest_raw.decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError("approved KRX alternate manifest is unreadable") from exc
    _require(isinstance(manifest, dict), "approved KRX alternate manifest must be an object")
    expected_name = f"{endpoint.key}_{basis_day.isoformat()}.json.gz"
    reference = manifest.get("reference")
    archive_hash = manifest.get("archive_sha256")
    _require(
        manifest.get("schema_version") == 1
        and manifest.get("source") == "approved_official_krx_raw_daily_archive"
        and manifest.get("provider_origin") == "https://data-dbg.krx.co.kr"
        and manifest.get("basis") == "raw_krx" and manifest.get("session") == "krx_regular"
        and manifest.get("coverage") == "market_wide" and manifest.get("final") is True
        and manifest.get("market") == market and manifest.get("business_date") == basis_day.isoformat()
        and manifest.get("archive_file") == expected_name
        and type(manifest.get("row_count")) is int and manifest["row_count"] >= MINIMUM_MARKET_ROWS
        and isinstance(reference, str) and 0 < len(reference.strip()) <= 512
        and isinstance(archive_hash, str) and _HASH_PATTERN.fullmatch(archive_hash),
        "approved KRX alternate manifest has mismatched source, market, date, or scope",
    )
    try:
        requested_at = _aware(datetime.fromisoformat(manifest["requested_at"]), label="alternate request time")
        received_at = _aware(datetime.fromisoformat(manifest["received_at"]), label="alternate receipt time")
    except (KeyError, TypeError, ValueError) as exc:
        raise ValueError("approved KRX alternate timestamps are invalid") from exc
    _require(closed <= requested_at <= received_at <= current,
             "approved KRX alternate was not requested after the verified final close")
    source_path = manifest_path.parent / expected_name
    source_bytes = _read_regular_file(source_path, MAX_RESPONSE_BYTES * 2, "approved KRX alternate archive")
    actual_archive_hash = hashlib.sha256(source_bytes).hexdigest()
    _require(actual_archive_hash == archive_hash, "approved KRX alternate archive pin does not match")
    stored = _archive_bytes(source_bytes, endpoint, market, basis_day)
    _require(stored["requested_at"] == requested_at.isoformat() and stored["received_at"] == received_at.isoformat()
             and stored["row_count"] == manifest.get("row_count"),
             "approved KRX alternate timestamps or row count do not match archive")
    return manifest, source_bytes


def use_verified_alternate(
    manifest_path: Path,
    manifest_sha256: str,
    *,
    market: str,
    session: dict,
    archive_dir: Path,
    now: datetime,
) -> dict:
    """Admit only an externally pinned, final, market-wide official KRX raw archive."""
    manifest, source_bytes = read_verified_alternate(
        manifest_path, manifest_sha256, market=market, session=session, now=now,
    )
    current = _aware(now, label="alternate admission clock")
    expected_name = manifest["archive_file"]
    actual_archive_hash = manifest["archive_sha256"]

    archives = Path(archive_dir).expanduser().absolute()
    archive_path = archives / expected_name
    receipt_path = archive_path.with_suffix(archive_path.suffix + ".approved.json")
    lock_path = archives / f".{expected_name}.lock"
    provenance = {
        "status": "ALTERNATE_ARCHIVED", "market": market, "business_date": manifest["business_date"],
        "run_day": current.date().isoformat(),
        "archive_path": str(archive_path), "archive_sha256": actual_archive_hash,
        "manifest_sha256": manifest_sha256.lower(), "reference": manifest["reference"].strip(),
        "row_count": manifest["row_count"], "requests": 0,
    }
    archives.mkdir(parents=True, exist_ok=True)
    with exclusive_file_lock(lock_path):
        if archive_path.exists():
            existing_bytes = _read_regular_file(archive_path, MAX_RESPONSE_BYTES * 2, "local KRX archive")
            if hashlib.sha256(existing_bytes).hexdigest() != actual_archive_hash:
                raise ValueError("the destination KRX archive already contains a different source")
        else:
            with archive_path.open("xb") as stream:
                stream.write(source_bytes)
                stream.flush()
                os.fsync(stream.fileno())
        if receipt_path.exists():
            try:
                existing = json.loads(_read_regular_file(receipt_path, 32 * 1024, "alternate receipt").decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise ValueError("existing alternate receipt is unreadable and will not be overwritten") from exc
            if existing != provenance:
                raise ValueError("existing alternate receipt records different provenance")
        else:
            _write_exclusive_json(receipt_path, provenance)
    return provenance | {"receipt_path": str(receipt_path)}


def _retry_after_seconds(exc: error.HTTPError, now: datetime) -> float | None:
    headers = getattr(exc, "headers", None)
    value = headers.get("Retry-After") if headers is not None else None
    if not isinstance(value, str) or not value.strip():
        return None
    value = value.strip()
    if value.isascii() and value.isdecimal():
        digits = value.lstrip("0")
        if len(digits) > 2:
            return _MAX_RETRY_DELAY_SECONDS + 1
        seconds = int(digits or "0")
        return float(max(0, seconds)) if seconds <= _MAX_RETRY_DELAY_SECONDS else _MAX_RETRY_DELAY_SECONDS + 1
    try:
        retry_time = parsedate_to_datetime(value)
    except (TypeError, ValueError, OverflowError):
        return None
    if retry_time.tzinfo is None:
        retry_time = retry_time.replace(tzinfo=timezone.utc)
    return max(0.0, (retry_time.astimezone(KST) - now).total_seconds())


def _retryable_transport(exc: Exception) -> bool:
    if isinstance(exc, (TimeoutError, ConnectionError)):
        return True
    if isinstance(exc, error.URLError):
        return isinstance(exc.reason, OSError)
    return False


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
    raise KrxOpenApiRetiredError(KRX_OPENAPI_RETIRED)


def capture_previous_market(
    *,
    market: str,
    run_day: date,
    basis_day: date,
    opens_at: datetime | None,
    archive_dir: Path,
    attempts_dir: Path,
    auth_key: str | None = None,
    base_url: str = "https://data-dbg.krx.co.kr",
    timeout_seconds: float = 15.0,
    previous_day: date | None = None,
    recover_basis: bool = False,
    clock: Callable[[], datetime] = lambda: datetime.now(KST),
    sleep: Callable[[float], None] = time_module.sleep,
    open_request=None,
) -> dict:
    """Reserve one capture per market and date, with bounded transient retries before open."""
    endpoint = _market_endpoint(market)
    if not isinstance(run_day, date) or isinstance(run_day, datetime):
        raise ValueError("run_day must be a date")
    if not isinstance(basis_day, date) or isinstance(basis_day, datetime) or basis_day >= run_day:
        raise ValueError("basis_day must be an earlier date than run_day")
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

    if open_request is None and not archive_path.exists() and not attempt_path.exists():
        raise KrxOpenApiRetiredError(KRX_OPENAPI_RETIRED)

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
                "previous_http_status": prior.get("http_status") if prior is not None else None,
                "requests": 0,
            }

        if open_request is None:
            raise KrxOpenApiRetiredError(KRX_OPENAPI_RETIRED)
        if not isinstance(auth_key, str) or not auth_key.strip():
            raise ValueError("an authentication value is required for an explicit fixture transport")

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
        received_at = current.isoformat()
        archive_requested_at = request_time
        http_status = None
        exception_type = None
        response_metadata = {}
        rows = None
        status = "PREOPEN_WINDOW_CLOSED"
        attempt_records = []
        requests = 0
        for attempt_number in range(1, _MAX_ATTEMPTS + 1):
            current = _aware(clock(), label="local capture clock")
            if current.date() != run_day or (open_time is not None and not CAPTURE_START <= current.time() < open_time.time()):
                if attempt_records:
                    attempt_records[-1]["retry_suppressed"] = "PREOPEN_WINDOW_CLOSED"
                break
            archive_requested_at = current.isoformat()
            request_status = "TRANSPORT_ERROR"
            request_body = b""
            request_truncated = False
            request_http_status = None
            request_exception = None
            retry_delay = None
            retry_suppressed = None
            request_metadata = {}
            requests += 1
            try:
                response = _open_market_request(http_request, timeout=float(timeout_seconds), open_request=open_request)
                with response as active_response:
                    request_http_status, request_body, request_truncated = _read_response(active_response)
                if request_truncated:
                    request_status, rows = "RESPONSE_TOO_LARGE", None
                else:
                    request_status, rows, request_metadata = _classify_http_response(
                        market, basis_day, request_http_status, request_body, auth_key.strip(),
                    )
                if request_http_status in _TRANSIENT_HTTP_STATUSES:
                    retry_delay = 0.5 * attempt_number
            except error.HTTPError as exc:
                request_http_status = int(exc.code)
                retry_after = _retry_after_seconds(exc, current) if request_http_status in _TRANSIENT_HTTP_STATUSES else None
                try:
                    request_body = exc.read(MAX_RESPONSE_BYTES + 1)
                    if not isinstance(request_body, bytes):
                        request_body = b""
                finally:
                    exc.close()
                request_truncated = len(request_body) > MAX_RESPONSE_BYTES
                request_body = request_body[:MAX_RESPONSE_BYTES]
                request_status, rows = "HTTP_ERROR", None
                request_metadata = {} if request_truncated else _response_metadata(request_body, auth_key.strip())
                if request_http_status in _TRANSIENT_HTTP_STATUSES:
                    retry_delay = retry_after
                    if retry_delay is None:
                        retry_delay = 0.5 * attempt_number
                    if retry_delay > _MAX_RETRY_DELAY_SECONDS:
                        retry_suppressed = "RETRY_AFTER_EXCEEDS_LIMIT"
                        retry_delay = None
            except Exception as exc:
                request_status, rows = "TRANSPORT_ERROR", None
                request_exception = type(exc).__name__
                if _retryable_transport(exc):
                    retry_delay = 0.5 * attempt_number

            received_at = _aware(clock(), label="local capture clock").isoformat()
            body, body_truncated = request_body, request_truncated
            http_status, exception_type = request_http_status, request_exception
            response_metadata = request_metadata
            status = request_status
            attempt_records.append({
                "attempt": attempt_number, "requested_at": archive_requested_at,
                "received_at": received_at, "status": request_status,
                "http_status": request_http_status, "exception_type": request_exception,
                "response_body_bytes": len(request_body),
                "response_body_sha256": hashlib.sha256(request_body).hexdigest() if request_body else None,
                **({"retry_suppressed": retry_suppressed} if retry_suppressed else {}),
            })
            if rows is not None or retry_delay is None or attempt_number == _MAX_ATTEMPTS:
                break
            after_wait = _aware(clock(), label="local capture clock") + timedelta(seconds=retry_delay)
            if after_wait.date() != run_day or (open_time is not None and after_wait.time() >= open_time.time()):
                attempt_records[-1]["retry_suppressed"] = "PREOPEN_WINDOW_CLOSED"
                break
            attempt_records[-1]["retry_delay_seconds"] = retry_delay
            sleep(retry_delay)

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
            "requested_at": archive_requested_at,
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
            "request_attempts": attempt_records, "requests": requests,
        }
        if rows is not None:
            stored = {
                "endpoint": endpoint.key, "business_date": basis_day.isoformat(),
                "requested_at": archive_requested_at, "received_at": received_at,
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

"""Scheduled, read-only Toss collection with a separate provisional Main snapshot."""
from __future__ import annotations

import argparse
import json
import math
import os
import socket
import sqlite3
from collections.abc import Callable
from contextlib import closing
from datetime import date, datetime, time, timedelta
from email.utils import parsedate_to_datetime
from pathlib import Path
from tempfile import NamedTemporaryFile
from zoneinfo import ZoneInfo

from .business_day import is_business_day, previous_business_day
from .config import DEFAULT_MARKET_HOLIDAY_COVERAGE_YEARS, RuntimeConfig
from .fetch.toss_openapi import (
    TossOpenApiHttpError, TossOpenApiLabConfig, fetch_toss_readonly_endpoint,
    issue_toss_access_token, resolve_toss_market_context_endpoint,
)

SEOUL = ZoneInfo("Asia/Seoul")
SLOTS = (16, 17, 18, 19)
DELAYED_CLOSES = {date(2024, 11, 14), date(2025, 11, 13), date(2026, 11, 19)}
ENDPOINTS = {
    "kospi": "market-indicator-kospi-daily-candles",
    "kosdaq": "market-indicator-kosdaq-daily-candles",
    "foreignFlow": "market-investor-kospi",
}
SNAPSHOT_FILE = "main-preliminary-close.json"


def eligible_slot(now: datetime, holidays: set[date] | frozenset[date]) -> bool:
    local = now.astimezone(SEOUL)
    day = local.date()
    return (day.year in DEFAULT_MARKET_HOLIDAY_COVERAGE_YEARS and is_business_day(day, holidays)
            and local.hour in SLOTS and 5 <= local.minute < 10
            and not (day in DELAYED_CLOSES and local.hour == 16))


def _object(raw: object) -> dict:
    return raw if isinstance(raw, dict) else {}


def _time(raw: object) -> datetime | None:
    if not isinstance(raw, str):
        return None
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        return parsed.astimezone(SEOUL) if parsed.tzinfo is not None else None
    except (ValueError, OverflowError):
        return None


def _number(raw: object) -> float | None:
    if isinstance(raw, bool) or not isinstance(raw, (str, float, int)):
        return None
    try:
        value = float(raw)
        return value if math.isfinite(value) else None
    except (ValueError, OverflowError):
        return None


def _project(metric: str, raw: object, day: date, previous: date, now: datetime) -> dict | None:
    key = "records" if metric == "foreignFlow" else "candles"
    rows = _object(raw).get(key)
    if not isinstance(rows, list):
        return None
    if metric == "foreignFlow":
        same_day = [row for row in map(_object, rows) if row.get("date") == str(day)]
        if len(same_day) != 1:
            return None
        source = _time(same_day[0].get("updatedAt"))
        close = time(16, 30) if day in DELAYED_CLOSES else time(15, 30)
        foreign = _object(same_day[0].get("foreigner"))
        buy, sell = _number(foreign.get("buyAmount")), _number(foreign.get("sellAmount"))
        if (source is None or source.date() != day or source.time() < close or source > now
                or buy is None or sell is None or not (buy.is_integer() and sell.is_integer())
                or min(buy, sell) < 0 or max(buy, sell) > 2**53 - 1):
            return None
        return {"value": buy - sell, "capturedAt": now.isoformat(), "sourceAt": source.isoformat()}
    prices: dict[date, list[float]] = {day: [], previous: []}
    for row in map(_object, rows):
        bar, value = _time(row.get("timestamp")), _number(row.get("closePrice"))
        if bar is not None and bar <= now and bar.date() in prices and value is not None and value > 0:
            prices[bar.date()].append(value)
    if len(prices[day]) != 1 or len(prices[previous]) != 1:
        return None
    change = (prices[day][0] / prices[previous][0] - 1) * 100
    return {"value": round(change, 8), "capturedAt": now.isoformat()} if math.isfinite(change) else None


def _retry_at(error: TossOpenApiHttpError, now: datetime) -> datetime | None:
    retry = error.retry_after
    if error.status_code != 429 or not retry:
        return None
    try:
        return now + timedelta(seconds=int(retry)) if retry.isdecimal() else parsedate_to_datetime(retry).astimezone(SEOUL)
    except (OverflowError, ValueError, TypeError):
        return None


def capture_missing(path: Path, day: date, previous: date, now: datetime, fetch: Callable[[str], object]) -> dict:
    payload = {"version": 1, "date": str(day), **dict.fromkeys(ENDPOINTS)}
    try:
        saved = _object(json.loads(path.read_text(encoding="utf-8"))) if path.stat().st_size <= 4096 else {}
    except (OSError, ValueError):
        saved = {}
    now = now.astimezone(SEOUL)
    if saved.get("version") == 1 and saved.get("date") == str(day):
        for metric in ENDPOINTS:
            value = _object(saved.get(metric))
            at = _time(value.get("capturedAt"))
            if not (at and at.date() == day and at <= now and eligible_slot(at, set())):
                continue
            stored_value = value.get("value")
            if type(stored_value) not in (float, int) or _number(stored_value) is None:
                continue
            if metric == "foreignFlow":
                source = _time(value.get("sourceAt"))
                close = time(16, 30) if day in DELAYED_CLOSES else time(15, 30)
                if not source or source.date() != day or source.time() < close or source > now:
                    continue
            payload[metric] = value
        retry_at = _time(saved.get("retryAfter"))
        if retry_at and retry_at > now:
            return {**payload, "retryAfter": retry_at.isoformat()}
    initial = payload.copy()
    for metric in ENDPOINTS:
        if payload[metric] is not None:
            continue
        try:
            payload[metric] = _project(metric, fetch(metric), day, previous, now)
        except TossOpenApiHttpError as exc:
            print(f"preliminary-close {ENDPOINTS[metric]} HTTP {exc.status_code}")
            retry_at = _retry_at(exc, now)
            if retry_at and retry_at > now:
                payload["retryAfter"] = retry_at.isoformat()
            if exc.status_code in (401, 403, 429):
                break
        except RuntimeError as exc:
            print(f"preliminary-close {ENDPOINTS[metric]} {type(exc).__name__}")
    if payload != initial:
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = None
        try:
            with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as handle:
                temporary = Path(handle.name)
                json.dump(payload, handle, allow_nan=False, separators=(",", ":"))
            os.replace(temporary, path)
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)
    return payload


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--scheduled", action="store_true", required=True)
    parser.add_argument("--confirm-token-reissue", action="store_true", required=True)
    parser.parse_args()
    if socket.gethostname().split(".", 1)[0].upper() == "UNCONFIGURED_OPERATOR":
        print("MING preliminary close belongs to the shared Next owner.")
        return 4
    config = RuntimeConfig.from_env()
    now = datetime.now(SEOUL)
    day = now.date()
    if not eligible_slot(now, config.holiday_overrides) or day in config.run_suppressed_dates:
        print("preliminary-close skipped: outside eligible market slot")
        return 0
    path = (config.root_dir / config.db_path).resolve()
    with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as connection:
        connection.execute("PRAGMA query_only=ON")
        if connection.execute(
            "SELECT 1 FROM operator_controls WHERE control_key IN (?, ?) AND control_value = 'true' LIMIT 1",
            ("schedule_pause", f"run_suppressed_date:{day}"),
        ).fetchone():
            print("preliminary-close skipped: operator control")
            return 0
    toss = TossOpenApiLabConfig.from_env(config.root_dir)
    token = None
    token_attempted = False

    def fetch(metric: str) -> object:
        nonlocal token, token_attempted
        endpoint = resolve_toss_market_context_endpoint(ENDPOINTS[metric])
        if token is None:
            if token_attempted:
                raise RuntimeError("Token issuance already attempted in this slot.")
            token_attempted = True
            token = issue_toss_access_token(base_url=toss.base_url, client_id=toss.client_id or "",
                                            client_secret=toss.client_secret or "", timeout_seconds=toss.timeout_seconds,
                                            live_enabled=toss.live_enabled, confirm_token_reissue=True)
        params = dict(endpoint.fixed_params)
        if metric == "foreignFlow":
            params["until"] = str(day)
        return fetch_toss_readonly_endpoint(base_url=toss.base_url, access_token=token.access_token,
                                            endpoint=endpoint, params=params, timeout_seconds=toss.timeout_seconds,
                                            live_enabled=toss.live_enabled).result

    values = capture_missing(config.data_dir / SNAPSHOT_FILE, day, previous_business_day(day, config.holiday_overrides),
                             now, fetch)
    missing = [key for key in ENDPOINTS if values[key] is None]
    print(f"preliminary-close {day}: missing={','.join(missing) or 'none'}")
    return 0 if not missing else 2


if __name__ == "__main__":
    raise SystemExit(main())

"""Read locally archived KRX inputs for the frozen December forward policies."""

from __future__ import annotations

import gzip
import hashlib
import json
import re
from datetime import datetime
from pathlib import Path

from stock_monitor.paper_forward_rules import MINIMUM_CLOSE_KRW, turnover_pool
from stock_monitor.paper_ledger import FIRST_BASIS_DATE, PAPER_END, PAPER_START, _date, _integer, _text, _timestamp

MARKETS = ("KOSPI", "KOSDAQ")
_BAR_FIELDS = ("TDD_OPNPRC", "TDD_HGPRC", "TDD_LWPRC", "TDD_CLSPRC", "ACC_TRDVOL", "ACC_TRDVAL")
# The archived research admitted only complete market rosters with more than 800 rows.
_MINIMUM_MARKET_ROWS = 801
_MINIMUM_ROSTER_MISSING = 100
_MINIMUM_ROSTER_DECLINE_PERCENT = 10


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def validate_market_roster(previous_codes: set[str], current_codes: set[str]) -> None:
    """Reject an abnormal one-day loss from a comparable market roster."""
    missing = len(previous_codes - current_codes)
    if (
        missing >= _MINIMUM_ROSTER_MISSING
        and missing * 100 >= len(previous_codes) * _MINIMUM_ROSTER_DECLINE_PERCENT
    ):
        shared = len(previous_codes) - missing
        raise ValueError(f"market roster overlap {shared}/{len(previous_codes)}; {missing} prior codes missing")


def _amount(value: str | int) -> int:
    return int(str(value).replace(",", ""))


def _calendar(data: dict, day: str) -> tuple[str, list[dict], int]:
    starts = _date(data["from"])
    through = _date(data["through"])
    reference = data["reference"]
    _require(_text(reference) and starts <= _date(day) <= through and isinstance(data["sessions"], list)
             and isinstance(data["closed_dates"], list),
             "verified KRX calendar coverage is required")
    closures = {_date(value) for value in data["closed_dates"]}
    _require(len(closures) == len(data["closed_dates"]) and all(starts <= day_ <= through for day_ in closures),
             "invalid recorded KRX closure dates")
    sessions, previous, week = [], None, None
    for item in data["sessions"]:
        session_date = _date(item["date"])
        opened, closed = _timestamp(item["open_at"]), _timestamp(item["close_at"])
        _require(
            starts <= session_date <= through and session_date not in closures
            and (previous is None or previous < session_date)
            and opened.date() == closed.date() == session_date and opened < closed,
            "invalid KRX calendar session or ordering",
        )
        current_week = session_date.isocalendar()[:2]
        sessions.append({
            "date": item["date"], "open_at": opened.isoformat(), "close_at": closed.isoformat(),
            "calendar_ref": reference, "first_session_of_week": current_week != week,
        })
        previous, week = session_date, current_week
    _require(len(sessions) + len(closures) == (through - starts).days + 1,
             "incomplete KRX calendar; every date needs a verified session or explicit closure")
    index = next((index for index, session in enumerate(sessions) if session["date"] == day), -1)
    _require(index >= 21, "verified trading day and 21 preceding sessions are required")
    first = next(session for session in sessions if _date(session["date"]) >= PAPER_START)
    first_index = sessions.index(first)
    _require(_date(sessions[first_index - 1]["date"]) == FIRST_BASIS_DATE,
             "first observation requires the December 11 KRX calendar baseline")
    return through.isoformat(), sessions, index


def _archived_day(
    folder: Path, market: str, session: dict, now: datetime, minimum_rows: int,
    expected_hash: str | None = None,
    *, strict_archive: bool = False,
) -> tuple[dict[str, dict], str, str]:
    day = session["date"]
    endpoint = f"stock-{market.lower()}-daily"
    path = folder / f"{endpoint}_{day}.json.gz"
    raw = path.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    _require(expected_hash is None or digest == expected_hash, f"archive digest mismatch for {path.name}")
    data = json.loads(gzip.decompress(raw))
    rows = data["rows"]
    _require(
        data["endpoint"] == endpoint and data["business_date"] == day and data["status"] == 200
        and isinstance(rows, list) and _integer(data["row_count"], minimum_rows) and data["row_count"] == len(rows),
        f"incomplete KRX response in {path.name}",
    )
    if strict_archive:
        from stock_monitor.paper_forward_capture import _archive_rows
        rows = _archive_rows(market, _date(day), rows)
    received = _timestamp(data["received_at"])
    requested = _timestamp(data["requested_at"])
    _require(_timestamp(session["close_at"]) <= requested <= received <= now,
             f"KRX after-close acquisition not usable for {path.name}")
    verified_rows = {}
    for row in rows:
        code = row["ISU_CD"]
        _require(
            _text(code) and code not in verified_rows and row["BAS_DD"] == day.replace("-", "")
            and row["MKT_NM"] == market and _text(row["ISU_NM"]) and _amount(row["ACC_TRDVAL"]) >= 0,
            f"invalid or repeated KRX market row in {path.name}",
        )
        verified_rows[code] = row
    return verified_rows, received.isoformat(), f"{path.name} sha256:{digest}"


def archived_market_codes(archive_dir: Path, market: str, session: dict, now: datetime, *,
                          strict_archive: bool = False) -> set[str]:
    """Return validated stock codes from a complete archived market response."""
    rows, _, _ = _archived_day(
        archive_dir, market, session, now, _MINIMUM_MARKET_ROWS, strict_archive=strict_archive,
    )
    return set(rows)


def _ohlc(row: dict) -> tuple[int, int, int, int] | None:
    try:
        op, high, low, close, volume, turnover = (_amount(row[key]) for key in _BAR_FIELDS)
    except (ValueError, TypeError, KeyError):
        return None
    if min(low, volume, turnover) <= 0 or not low <= min(op, close) <= max(op, close) <= high:
        return None
    return op, high, low, close


def _history(lane: list[dict[str, dict]], code: str) -> tuple[list[int] | None, str | None]:
    closes = []
    old_shares = 0
    for rows in lane:
        row = rows.get(code)
        bar = _ohlc(row) if row is not None else None
        if bar is None:
            return None, None
        close = bar[3]
        try:
            shares = _amount(row["LIST_SHRS"])
            delta = _amount(row["CMPPREVDD_PRC"])
        except (ValueError, TypeError, KeyError):
            return None, None
        if closes and (
            abs(close - delta - closes[-1]) * 100 > max(300, closes[-1] * 4)
            or (shares > 0 and old_shares > 0 and abs(shares - old_shares) * 100 > old_shares * 15)
        ):
            return None, row["BAS_DD"]
        closes.append(close)
        old_shares = shares
    return closes, None


def _market_attestation(attestation: dict) -> None:
    _require(
        attestation["basis"] == "raw_krx" and attestation["session"] == "krx_regular"
        and attestation["coverage"] == "market_wide"
        and attestation["final"] is True and _text(attestation["reference"])
        and _text(attestation["archive_sha256"]),
        "verified market-wide raw KRX regular-session and final archive evidence required",
    )


def eligibility_pool(strategy: str, market_rows: list[dict]) -> list[dict]:
    return [
        row for row in turnover_pool(strategy, market_rows)
        if not 0 < row["close_price_krw"] < MINIMUM_CLOSE_KRW
    ]


def _entry_checks(market_rows: list[dict], histories: dict, proofs: dict, ready: set[str], errors: dict) -> dict:
    checks = {}
    for arm, needs in (("A", set(MARKETS)), ("B", {"KOSPI"})):
        missing_markets = needs - ready
        if missing_markets:
            checks[arm] = "; ".join(f"{market}: {errors[market]}" for market in sorted(missing_markets))
            continue
        missing_codes = []
        for row in eligibility_pool(arm, market_rows):
            code = row["stock_code"]
            if code not in proofs or (proofs[code] == "CLEAR" and code not in histories):
                missing_codes.append(code)
        checks[arm] = (
            "21봉 또는 거래 상태 근거 미확인 " + ", ".join(missing_codes) if missing_codes else None
        )
    return checks


def load_forward_input(
    input_path: Path, archive_dir: Path, *, phase: str, now: datetime, allow_test: bool = False,
    environment: str | None = None,
) -> dict:
    """Admit raw archived files using an operator's explicit KRX evidence and the wall clock."""
    try:
        return _load_forward_input(input_path, archive_dir, phase, now, allow_test, environment)
    except (TypeError, AttributeError, KeyError) as exc:
        raise ValueError("invalid calendar, market, or eligibility evidence format") from exc


def _load_forward_input(
    input_path: Path, archive_dir: Path, phase: str, now: datetime, allow_test: bool,
    environment: str | None = None,
) -> dict:
    evidence = json.loads(input_path.read_text(encoding="utf-8-sig"))
    day = evidence["date"]
    mode = evidence["mode"]
    test = mode == "TEST_FIXTURE"
    _require(
        phase in {"freeze", "settle"} and now.utcoffset() is not None
        and _integer(evidence["schema_version"]) and evidence["schema_version"] == 1
        and (mode == "FORWARD_PAPER" or (allow_test and test))
        and PAPER_START <= _date(day) <= PAPER_END,
        "expected a supported forward-paper evidence manifest and observation date",
    )
    through, sessions, index = _calendar(evidence["calendar"], day)
    session, previous = sessions[index], sessions[index - 1]
    basis_session = previous if phase == "freeze" else session
    minimum_rows = 1 if test else _MINIMUM_MARKET_ROWS
    markets = evidence["markets"]
    strict_archive = environment == "MING_LOCAL_FORWARD"
    available, entry_ready, errors, refs = set(), set(), {}, {}
    market_rows, histories, observations, prior_codes, prior_marks = [], {}, {}, set(), {}
    history_breaks = {}
    for market in MARKETS:
        if market not in markets:
            errors[market] = "no validated market attestation"
            continue
        try:
            attestation = markets[market]
            _market_attestation(attestation)
            rows, received, ref = _archived_day(
                archive_dir, market, basis_session, now, minimum_rows, attestation["archive_sha256"],
                strict_archive=strict_archive,
            )
            if not test and phase == "settle":
                try:
                    prior_codes = archived_market_codes(
                        archive_dir, market, previous, now, strict_archive=strict_archive,
                    )
                except (KeyError, OSError, TypeError, ValueError):
                    pass
                else:
                    validate_market_roster(prior_codes, set(rows))
        except (KeyError, OSError, TypeError, ValueError) as exc:
            errors[market] = str(exc)
            continue
        available.add(market)
        refs[market] = [attestation["reference"], ref]
        if phase == "freeze":
            for code, row in rows.items():
                bar = _ohlc(row)
                if bar is not None:
                    _require(code not in prior_marks, "stock code is recorded in both markets")
                    prior_marks[code] = {
                        "price_krw": bar[3], "market": market,
                        "observed_at": received, "source_ref": ref,
                    }
        if phase == "settle":
            _collect_observations(evidence.get("halts", {}), observations, rows, market, received, ref, day)
            continue
        try:
            lookback = [_archived_day(archive_dir, market, older, now, minimum_rows, strict_archive=strict_archive)
                        for older in sessions[index - 21:index - 1]]
            if not test:
                if index > 21:
                    try:
                        first_prior_codes = archived_market_codes(
                            archive_dir, market, sessions[index - 22], now, strict_archive=strict_archive,
                        )
                    except (KeyError, OSError, TypeError, ValueError):
                        pass
                    else:
                        validate_market_roster(first_prior_codes, set(lookback[0][0]))
                roster_history = [older_rows for older_rows, _, _ in lookback] + [rows]
                for prior_rows, current_rows in zip(roster_history, roster_history[1:]):
                    validate_market_roster(set(prior_rows), set(current_rows))
        except (KeyError, OSError, TypeError, ValueError) as exc:
            errors[market] = str(exc)
            continue
        entry_ready.add(market)
        refs[market].extend(earlier_ref for _, _, earlier_ref in lookback)
        lane = [earlier_rows for earlier_rows, _, _ in lookback] + [rows]
        for code, row in rows.items():
            _require(code not in prior_codes, "stock code is recorded in both markets")
            prior_codes.add(code)
            market_rows.append({
                "stock_code": code, "stock_name": row["ISU_NM"], "market": market,
                "turnover_krw": _amount(row["ACC_TRDVAL"]), "close_price_krw": _nonnegative_close(row),
            })
            closes, break_day = _history(lane, code)
            if closes is not None:
                histories[code] = closes
            elif break_day is not None:
                history_breaks[code] = break_day
    proofs = {
        code: proof["status"] for code, proof in evidence.get("eligibility", {}).items()
        if proof["status"] in {"CLEAR", "BLOCKED"} and _text(proof["reference"])
    }
    entry_checks = _entry_checks(market_rows, histories, proofs, entry_ready, errors) if phase == "freeze" else {}
    source = {
        "date": day, "session": session, "calendar_through": through, "sessions": sessions,
        "previous_date": previous["date"], "test": test,
        "environment": evidence.get("environment"),
        "ordinary_codes": evidence.get("ordinary_codes"),
        "ordinary_reference": evidence.get("ordinary_reference"),
        "ordinary_basis_day": evidence.get("ordinary_basis_day"),
        "ordinary_sha256": evidence.get("ordinary_sha256"),
        "prior_marks": prior_marks,
        "available_markets": available, "entry_ready_markets": entry_ready, "market_refs": refs,
        "market_rows": market_rows, "histories": histories, "history_breaks": history_breaks,
        "market_errors": errors, "entry_checks": entry_checks,
        "eligible_codes": {code for code, status in proofs.items() if status == "CLEAR"},
        "eligibility_proofs": proofs,
        "observations": observations,
    }
    if environment == "MING_LOCAL_FORWARD":
        _require(not test and evidence.get("environment") == environment,
                 "MING forward-paper evidence environment is missing or incompatible")
        if phase == "freeze":
            restrict_to_ordinary_roster(source)
    return source


def restrict_to_ordinary_roster(source: dict) -> dict:
    """Limit MING pre-open ranking to its separately pinned previous-session common-share roster."""
    if source.get("test") is True or source.get("environment") != "MING_LOCAL_FORWARD":
        raise ValueError("ordinary-share roster is restricted to the MING production lane")
    if source.get("available_markets") != set(MARKETS) or source.get("entry_ready_markets") != set(MARKETS):
        raise ValueError("both complete KRX markets and 21-session histories are required")
    ordinary = source.get("ordinary_codes")
    if not isinstance(ordinary, dict) or set(ordinary) != set(MARKETS):
        raise ValueError("the pinned ordinary-share roster must cover both KRX markets")
    normalized: dict[str, list[str]] = {}
    all_codes: set[str] = set()
    for market in MARKETS:
        values = ordinary[market]
        if not isinstance(values, list) or not values:
            raise ValueError(f"the pinned ordinary-share roster is empty for {market}")
        if (any(not isinstance(code, str) or not re.fullmatch(r"\d{6}", code) for code in values)
                or len(values) != len(set(values)) or all_codes.intersection(values)):
            raise ValueError(f"the pinned ordinary-share roster has invalid or duplicate codes for {market}")
        normalized[market] = sorted(values)
        all_codes.update(values)
    reference = source.get("ordinary_reference")
    basis_day = source.get("ordinary_basis_day")
    pinned_hash = source.get("ordinary_sha256")
    if not isinstance(reference, str) or not reference.strip() or basis_day != source["previous_date"]:
        raise ValueError("the ordinary-share roster must name the exact previous KRX session")
    if not isinstance(pinned_hash, str) or not re.fullmatch(r"[0-9a-f]{64}", pinned_hash):
        raise ValueError("the ordinary-share roster digest is missing")
    canonical = json.dumps(normalized, sort_keys=True, separators=(",", ":")).encode("utf-8")
    digest = hashlib.sha256(canonical).hexdigest()
    if digest != pinned_hash:
        raise ValueError("the ordinary-share roster digest does not match its codes")
    raw_by_market: dict[str, set[str]] = {market: set() for market in MARKETS}
    for row in source["market_rows"]:
        raw_by_market[row["market"]].add(row["stock_code"])
    for market in MARKETS:
        if not set(normalized[market]) <= raw_by_market[market]:
            raise ValueError(f"the ordinary-share roster exceeds the raw {market} archive")
        source["market_refs"][market].append(f"{reference.strip()} sha256:{digest}")
    source["ordinary_codes"] = normalized
    source["market_rows"] = [row for row in source["market_rows"] if row["stock_code"] in all_codes]
    source["histories"] = {code: closes for code, closes in source["histories"].items() if code in all_codes}
    source["eligible_codes"].intersection_update(all_codes)
    source["entry_checks"] = _entry_checks(
        source["market_rows"], source["histories"], source["eligibility_proofs"],
        source["entry_ready_markets"], source["market_errors"],
    )
    return source


def _nonnegative_close(row: dict) -> int:
    try:
        return max(0, _amount(row["TDD_CLSPRC"]))
    except (ValueError, KeyError, TypeError):
        return 0


def _collect_observations(
    halts: dict, observations: dict, rows: dict[str, dict], market: str, received: str, ref: str, day: str,
) -> None:
    for code, row in rows.items():
        halt = halts.get(code)
        if halt is not None and halt["market"] == market:
            continue
        bar = _ohlc(row)
        if bar is not None:
            _require(code not in observations, "stock code is recorded in both markets")
            observations[code] = {
                "market": market, "status": "TRADABLE", "open_price_krw": bar[0], "close_price_krw": bar[3],
                "observed_at": received, "observed_source_ref": ref,
            }
    for code, halt in halts.items():
        if halt["market"] != market:
            continue
        _require(_text(halt["reference"]) and halt["date"] == day and code not in observations,
                 "dated official evidence is required for a halt")
        observations[code] = {
            "market": market, "status": "HALTED", "open_price_krw": None, "close_price_krw": None,
            "observed_at": received, "observed_source_ref": f'{halt["reference"]} · {ref}',
        }

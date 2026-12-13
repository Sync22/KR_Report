"""Pure candidate-ranking and pre-open reservation rules for A/B Paper v1."""

from __future__ import annotations

import re
import statistics
from collections.abc import Iterable, Mapping, Sequence


STRATEGY_SLOTS = {"A": 2, "B": 4}
STRATEGY_HOLD_SESSIONS = {"A": 10, "B": 5}
TURNOVER_FLOOR_KRW = 1_000_000_000
MINIMUM_CLOSE_KRW = 2_000
FEE_BASIS_POINTS = 75
RESERVATION_ALLOCATION_PERCENT = 60

_STOCK_CODE = re.compile(r"^\d{6}$")
_EXCLUDED_NAME_PARTS = ("스팩", "spac", "리츠", "맥쿼리", "인프라", "투자회사")


def _stock_code(value: object) -> str:
    if type(value) is int:
        value = f"{value:06d}"
    if not isinstance(value, str):
        return ""
    code = value.strip()
    return code if _STOCK_CODE.fullmatch(code) else ""


def _positive_integer(value: object) -> bool:
    return type(value) is int and value > 0


def _eligible_listing(row: Mapping[str, object]) -> bool:
    code = _stock_code(row["stock_code"])
    name = row["stock_name"]
    if not code or not code.endswith("0") or not isinstance(name, str) or not name.strip():
        return False
    normalized_name = name.upper()
    return not name.endswith("우") and not any(part.upper() in normalized_name for part in _EXCLUDED_NAME_PARTS)


def turnover_pool(
    strategy: str, market_rows: Iterable[Mapping[str, object]],
) -> list[dict[str, object]]:
    if strategy not in STRATEGY_SLOTS:
        raise ValueError("strategy must be A or B")
    markets = {"KOSPI", "KOSDAQ"} if strategy == "A" else {"KOSPI"}
    limit = 10 if strategy == "A" else 20
    rows = []
    seen_codes: set[str] = set()
    for source in market_rows:
        row = dict(source)
        code = _stock_code(row.get("stock_code"))
        market = row.get("market")
        turnover = row.get("turnover_krw")
        close = row.get("close_price_krw")
        if market not in markets or not _eligible_listing(row):
            continue
        if type(turnover) is not int or turnover < 0 or type(close) is not int or close < 0:
            raise ValueError("market rows require nonnegative integer turnover and close values")
        if code in seen_codes:
            raise ValueError(f"duplicate market row for stock {code}")
        seen_codes.add(code)
        if turnover >= TURNOVER_FLOOR_KRW:
            rows.append(row | {"stock_code": code})
    rows.sort(key=lambda row: (-int(row["turnover_krw"]), str(row["stock_code"])))
    return rows[:limit]


def _valid_history(value: object) -> list[int] | None:
    if not isinstance(value, Sequence) or isinstance(value, (str, bytes)) or len(value) != 21:
        return None
    if not all(_positive_integer(close) for close in value):
        return None
    return list(value)


def rank_entries(
    strategy: str,
    market_rows: Iterable[Mapping[str, object]],
    histories: Mapping[str, Sequence[int]],
    eligible_codes: set[str],
) -> list[dict[str, object]]:
    """Rank eligible signals inside the frozen turnover universe.

    The turnover universe is cut before indicator qualification, matching the
    archived quality20-v1 and weekly-rev5-v1 evaluation order. `histories`
    contains exactly the latest 21 validated closes for each available code.
    """
    if strategy not in STRATEGY_SLOTS:
        raise ValueError("strategy must be A or B")
    if not isinstance(histories, Mapping):
        raise TypeError("histories must map stock codes to 21 closing prices")
    if not isinstance(eligible_codes, set):
        raise TypeError("eligible_codes must be a set of currently restriction-eligible codes")
    allowed_codes = {_stock_code(code) for code in eligible_codes}
    allowed_codes.discard("")

    qualified: list[tuple[float, dict[str, object]]] = []
    for row in turnover_pool(strategy, market_rows):
        code = str(row["stock_code"])
        if code not in allowed_codes:
            continue
        closes = _valid_history(histories.get(code))
        if closes is None or closes[-1] != row["close_price_krw"] or closes[-1] < MINIMUM_CLOSE_KRW:
            continue

        if strategy == "A":
            daily_returns = [current / prior - 1 for prior, current in zip(closes, closes[1:])]
            score = (closes[-1] / closes[0] - 1) / max(0.008, statistics.pstdev(daily_returns))
            if score <= 0:
                continue
            reason = (
                "양시장 거래대금 상위 10 안에서 20일 수익률/일간 변동성 기준 적격, "
                f"동점 순위는 거래대금 뒤 코드로 정렬 (기준 {score:.6f})"
            )
        else:
            score = closes[-1] / closes[-6] - 1
            if score >= 0:
                continue
            reason = (
                "KOSPI 거래대금 상위 20 안에서 5일 수익률 하락폭 기준, "
                f"하락폭 동점은 거래대금 뒤 코드로 정렬 (5일 {score:+.4%})"
            )
        qualified.append((score, row | {"reason": reason}))

    if strategy == "A":
        qualified.sort(key=lambda pair: (-pair[0], -int(pair[1]["turnover_krw"]), str(pair[1]["stock_code"])))
    else:
        qualified.sort(key=lambda pair: (pair[0], -int(pair[1]["turnover_krw"]), str(pair[1]["stock_code"])))
    return [row | {"rank": rank} for rank, (_, row) in enumerate(qualified, start=1)]


def krx_tick_size(price_krw: int) -> int:
    if type(price_krw) is not int or price_krw <= 0:
        raise ValueError("KRX price must be a positive integer")
    if price_krw < 2_000:
        return 1
    if price_krw < 5_000:
        return 5
    if price_krw < 20_000:
        return 10
    if price_krw < 50_000:
        return 50
    if price_krw < 200_000:
        return 100
    if price_krw < 500_000:
        return 500
    return 1_000


def krx_tick_down(price_krw: int) -> int:
    tick = krx_tick_size(price_krw)
    return price_krw // tick * tick


def fee_krw(gross_krw: int) -> int:
    if type(gross_krw) is not int or gross_krw < 0:
        raise ValueError("gross trade value must be a non-negative integer")
    return (gross_krw * FEE_BASIS_POINTS + 19_999) // 20_000


def reserve_entries(
    strategy: str,
    cash_krw: int,
    positions: Sequence[Mapping[str, object]],
    ranked: Sequence[Mapping[str, object]],
) -> list[dict[str, object]]:
    """Reserve next-open entries using the frozen prior-close cash and slots."""
    if strategy not in STRATEGY_SLOTS:
        raise ValueError("strategy must be A or B")
    if type(cash_krw) is not int or cash_krw < 0:
        raise ValueError("cash_krw must be a non-negative integer")
    if not isinstance(positions, Sequence) or not isinstance(ranked, Sequence):
        raise TypeError("positions and ranked candidates must be sequences")

    held: set[str] = set()
    marked_value = 0
    for position in positions:
        code = _stock_code(position.get("stock_code"))
        quantity = position.get("quantity")
        mark = position.get("close_price_krw")
        if not code or code in held:
            raise ValueError("opening positions require unique six-digit stock codes")
        if not _positive_integer(quantity) or not _positive_integer(mark):
            raise ValueError(f"opening position {code} requires a positive quantity and prior-close mark")
        held.add(code)
        marked_value += int(quantity) * int(mark)

    slots = STRATEGY_SLOTS[strategy]
    free = slots - len(positions)
    if free <= 0:
        return []
    wealth = cash_krw + marked_value
    cap = marked_value
    per_slot_budget = max(
        0,
        min(
            wealth * RESERVATION_ALLOCATION_PERCENT // (100 * slots),
            (wealth * RESERVATION_ALLOCATION_PERCENT // 100 - cap) // free,
            cash_krw // free,
        ),
    )

    reservations: list[dict[str, object]] = []
    for candidate in ranked:
        if free <= 0:
            break
        code = _stock_code(candidate.get("stock_code"))
        previous_close = candidate.get("close_price_krw")
        if not code or code in held or not _positive_integer(previous_close):
            continue
        # The frozen queue consumes a slot before opening-price checks or sizing.
        held.add(code)
        free -= 1

        raw_limit = int(previous_close) * 104 // 100
        if raw_limit <= 0:
            continue
        quantity = per_slot_budget * 20_000 // (raw_limit * (20_000 + FEE_BASIS_POINTS))
        if quantity <= 0:
            continue
        limit_price = krx_tick_down(raw_limit)
        if limit_price <= 0:
            continue

        name, market = candidate.get("stock_name"), candidate.get("market")
        if not isinstance(name, str) or not name.strip() or market not in {"KOSPI", "KOSDAQ"}:
            raise ValueError(f"ranked candidate {code} is missing its market identity")
        reservation = {
            "stock_code": code,
            "stock_name": name,
            "market": market,
            "rank": candidate.get("rank"),
            "quantity": quantity,
            "raw_limit_price_krw": raw_limit,
            "limit_price_krw": limit_price,
            "intended_amount_krw": quantity * limit_price,
            "reserved_amount_krw": quantity * raw_limit + fee_krw(quantity * raw_limit),
            "slot_budget_krw": per_slot_budget,
            "reason": (
                f"{candidate['reason']} · 직전 종가 {int(previous_close):,}원 × 1.04, "
                f"KRX 호가 내림 뒤 예약 상한 {limit_price:,}원"
            ),
        }
        reservations.append(reservation)
    return reservations

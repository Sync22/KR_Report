"""Check arithmetic in saved forward-paper balances without replaying decisions."""

from collections import defaultdict
from dataclasses import dataclass


@dataclass
class _Settlement:
    quantity_delta: int = 0
    entry_basis: int = 0
    exit_net: int = 0
    exit_count: int = 0
    realized: int = 0


def _compare(calculated: int, recorded: int) -> dict:
    return {"calculated": calculated, "recorded": recorded, "delta": recorded - calculated}


def audit_saved_balances(opening: dict, closing: dict, fills: list[dict]) -> dict:
    """Compare a reconciled balance with the specified opening balance and booked fills."""
    opening_positions = {position["stock_code"]: position for position in opening["positions"]}
    closing_positions = {position["stock_code"]: position for position in closing["positions"]}
    settlements: dict[str, _Settlement] = defaultdict(_Settlement)
    entry_gross = exit_gross = costs = realized = 0
    for fill in fills:
        settlement = settlements[fill["stock_code"]]
        quantity, cost = fill["fill_quantity"], fill["cost_krw"]
        gross = fill["fill_price_krw"] * quantity
        costs += cost
        if fill["side"] == "ENTRY":
            entry_gross += gross
            settlement.quantity_delta += quantity
            settlement.entry_basis += gross + cost
        else:
            exit_gross += gross
            realized += fill["realized_pnl_krw"]
            settlement.quantity_delta -= quantity
            settlement.exit_net += gross - cost
            settlement.exit_count += 1
            settlement.realized += fill["realized_pnl_krw"]

    cash_delta = exit_gross - entry_gross - costs
    cash = _compare(opening["cash_krw"] + cash_delta, closing["cash_krw"])
    positions = []
    for stock_code in sorted(opening_positions.keys() | closing_positions.keys() | settlements.keys()):
        before = opening_positions.get(stock_code, {})
        after = closing_positions.get(stock_code, {})
        settlement = settlements[stock_code]
        quantity = _compare(before.get("quantity", 0) + settlement.quantity_delta, after.get("quantity", 0))
        available_basis = before.get("cost_basis_krw", 0) + settlement.entry_basis
        ending_basis = after.get("cost_basis_krw", 0)
        released_basis = available_basis - ending_basis
        if settlement.exit_count:
            # The ending cost basis pins down total released basis, but not its allocation across lots.
            basis_pnl = _compare(settlement.exit_net - released_basis, settlement.realized)
        else:
            basis_pnl = _compare(available_basis, ending_basis)
        positions.append({
            "stock_code": stock_code,
            "quantity": quantity,
            "basis_pnl": basis_pnl,
            "has_exits": bool(settlement.exit_count),
            "released_basis_krw": released_basis if settlement.exit_count else None,
            "difference": bool(quantity["delta"] or basis_pnl["delta"] or released_basis < 0),
        })

    missing_marks = [
        code for code, position in closing_positions.items() if position["close_price_krw"] is None
    ]
    equity = None
    if not missing_marks:
        marked = sum(position["quantity"] * position["close_price_krw"] for position in closing_positions.values())
        opening_basis = sum(position["cost_basis_krw"] for position in opening_positions.values())
        ending_basis = sum(position["cost_basis_krw"] for position in closing_positions.values())
        equity = _compare(opening["cash_krw"] + opening_basis + realized + marked - ending_basis,
                          closing["cash_krw"] + marked)
    difference = cash["delta"] or any(row["difference"] for row in positions) or (equity and equity["delta"])
    return {
        "state": "difference" if difference else "partial" if missing_marks else "matched",
        "cash": cash,
        "positions": positions,
        "equity": equity,
        "missing_marks": missing_marks,
        "opening_cash_krw": opening["cash_krw"],
        "entry_gross_krw": entry_gross,
        "exit_gross_krw": exit_gross,
        "trade_cash_delta_krw": cash_delta,
        "cost_krw": costs,
        "realized_pnl_krw": realized,
        "fill_count": len(fills),
    }

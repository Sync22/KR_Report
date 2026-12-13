#!/usr/bin/env python3
"""Inspect or run the separate DESK December Paper morning cycle."""

from __future__ import annotations

import argparse
from datetime import datetime
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))

from stock_monitor.paper_forward_cycle import record_phase, run_cycle
from stock_monitor.paper_ledger import KST


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=("status", "morning", "after-close", "final-settle", "recover-basis"))
    parser.add_argument("--settings", type=Path, required=True)
    parser.add_argument("--collect", action="store_true",
                        help="Collect missing official rows once per market and run day. Recovery only archives December 11.")
    args = parser.parse_args()
    started_at = datetime.now(KST)
    try:
        result = run_cycle(args.phase, args.settings, collect=args.collect)
    except (OSError, ValueError, KeyError, TypeError, RuntimeError) as error:
        try:
            record_phase(args.settings, args.phase, {"date": started_at.date().isoformat(),
                         "status": "PHASE_EXECUTION_FAILED"}, started_at, datetime.now(KST))
        except (OSError, ValueError, KeyError, TypeError, RuntimeError):
            print("PAPER_PHASE_RECEIPT_FAILED", file=sys.stderr)
        print(f"PAPER_CYCLE_BLOCKED: {error}", file=sys.stderr)
        return 1
    try:
        record_phase(args.settings, args.phase, result, started_at, datetime.now(KST))
    except (OSError, ValueError, KeyError, TypeError, RuntimeError):
        print("PAPER_PHASE_RECEIPT_FAILED", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["status"] in {
        "STATUS_ONLY", "BASIS_ARCHIVED", "FROZEN", "ALREADY_FROZEN", "PENDING_OFFICIAL_PRICES",
        "SETTLED", "ALREADY_SETTLED", "SKIPPED_HOLIDAY", "FINAL_SETTLEMENT_CHECKED",
    } else 1


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""Inspect or run the separate DESK December Paper morning cycle."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))

from stock_monitor.paper_forward_cycle import run_cycle


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=("status", "morning", "after-close", "final-settle"))
    parser.add_argument("--settings", type=Path, required=True)
    parser.add_argument("--collect", action="store_true",
                        help="Make the approved, at-most-once previous-session requests in the morning window.")
    args = parser.parse_args()
    try:
        result = run_cycle(args.phase, args.settings, collect=args.collect)
    except (OSError, ValueError, KeyError, TypeError, RuntimeError) as error:
        print(f"PAPER_CYCLE_BLOCKED: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 1 if result["status"].startswith(("BLOCKED", "OUTSIDE", "PHASE_BLOCKED", "INPUT_MISSING",
                                             "PREOPEN_WINDOW_MISSED", "FINAL_SETTLEMENT_PENDING")) else 0


if __name__ == "__main__":
    raise SystemExit(main())

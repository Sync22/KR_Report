#!/usr/bin/env python3
"""Manually freeze and settle the local December A/B forward-paper ledger."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))

from stock_monitor.paper_forward_ab import run_forward


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="phase", required=True)
    for phase in ("freeze", "settle"):
        command = commands.add_parser(phase)
        command.add_argument("--input", type=Path, required=True, help="Operator-authored dated evidence manifest.")
        command.add_argument("--archive", type=Path, required=True, help="Local verified KRX daily archive directory.")
        command.add_argument("--ledger", type=Path, required=True, help="Explicit A/B forward-paper JSON ledger path.")

    args = parser.parse_args(argv)
    try:
        result = run_forward(
            phase=args.phase,
            input_path=args.input,
            archive_dir=args.archive,
            ledger_path=args.ledger,
        )
    except (OSError, KeyError, TypeError, ValueError, RuntimeError, OverflowError) as exc:
        print(f"PAPER_FORWARD_BLOCKED: {exc}", file=sys.stderr)
        return 1

    print(json.dumps(result, ensure_ascii=False, sort_keys=True))
    return 0 if result.get("status") in {
        "FROZEN", "SETTLED", "ALREADY_FROZEN", "ALREADY_SETTLED",
    } else 1


if __name__ == "__main__":
    raise SystemExit(main())

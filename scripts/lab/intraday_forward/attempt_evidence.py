"""Append-only, non-sensitive supervisor attempt receipts for isolated review."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path


def write_attempt_event(lane, role, attempt, phase, *, at=None, **fields):
    if role not in {"CAPTURE", "PAPER"} or type(attempt) is not int or attempt < 1:
        raise ValueError("invalid attempt identity")
    if phase not in {"RESERVED", "DISPATCHED", "DECIDED", "FINISHED", "STATUS_FAILED"}:
        raise ValueError("invalid attempt phase")
    if any(key in fields for key in ("version", "role", "attempt", "phase", "at")):
        raise ValueError("reserved receipt field")
    directory = Path(lane) / "attempt-evidence"
    directory.mkdir(exist_ok=True)
    path = directory / f"{role.lower()}-{attempt}-{phase.lower()}.json"
    payload = {"version": 1, "role": role, "attempt": attempt, "phase": phase,
               "at": (at or datetime.now(timezone.utc)).isoformat(), **fields}
    raw = (json.dumps(payload, ensure_ascii=True, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")
    with path.open("xb") as stream:
        stream.write(raw)
        stream.flush()
        os.fsync(stream.fileno())
    return path

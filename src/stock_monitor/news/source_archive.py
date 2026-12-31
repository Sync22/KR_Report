from __future__ import annotations

import hashlib
import json
import os
import re
from dataclasses import dataclass
from datetime import date
from pathlib import Path


MAX_NEWS_SOURCE_BODY_BYTES = 1_048_576
MAX_NEWS_SOURCE_ARCHIVE_BYTES = 5_242_880
_RUN_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
_LANE = re.compile(r"[a-z0-9_]{1,40}")


@dataclass(frozen=True)
class NewsSourceArchiveResult:
    status: str
    sha256: str | None = None
    relative_file: str | None = None
    archived_lanes: tuple[str, ...] = ()
    failure_code: str | None = None


def store_news_source_archive(
    private_root: Path,
    *,
    run_id: str,
    target_date: date,
    sources: list[object] | tuple[object, ...],
    allowed_root: Path | None = None,
) -> NewsSourceArchiveResult:
    if _RUN_ID.fullmatch(run_id) is None:
        return NewsSourceArchiveResult("failed", failure_code="invalid_run_id")
    requested_root = Path(private_root)
    if requested_root.exists() and requested_root.is_symlink():
        return NewsSourceArchiveResult("failed", failure_code="private_root_symlink")
    try:
        allowed = Path(allowed_root).resolve() if allowed_root is not None else None
        if allowed is not None and not requested_root.resolve(strict=False).is_relative_to(allowed):
            return NewsSourceArchiveResult("failed", failure_code="private_root_escape")
        requested_root.mkdir(parents=True, exist_ok=True)
        root = requested_root.resolve()
        if not root.is_dir():
            return NewsSourceArchiveResult("failed", failure_code="private_root_unavailable")
        if allowed is not None and not root.is_relative_to(allowed):
            return NewsSourceArchiveResult("failed", failure_code="private_root_escape")
        archive_sources: list[dict[str, object]] = []
        archived_lanes: list[str] = []
        failures: list[str] = []
        seen_lanes: set[str] = set()
        for source in sources:
            lane_value = getattr(getattr(source, "source", None), "value", None)
            lane = str(lane_value or "unknown")
            if _LANE.fullmatch(lane) is None or lane in seen_lanes:
                failures.append("invalid_or_duplicate_lane")
                continue
            seen_lanes.add(lane)
            fetched = bool(getattr(source, "fetched", False))
            body = getattr(source, "response_text", None)
            if not fetched and body is None:
                continue
            if not isinstance(body, str):
                failures.append("missing_response_body")
                continue
            body_bytes = body.encode("utf-8")
            if len(body_bytes) > MAX_NEWS_SOURCE_BODY_BYTES:
                failures.append("source_body_too_large")
                continue
            digest = hashlib.sha256(body_bytes).hexdigest()
            expected_digest = getattr(source, "response_sha256", None)
            if expected_digest != digest:
                failures.append("response_hash_mismatch")
                continue
            archive_sources.append({
                "lane": lane,
                "target_date": target_date.isoformat(),
                "response_format": str(getattr(source, "response_format", "unknown"))[:32],
                "response_sha256": digest,
                "response_bytes": len(body_bytes),
                "body": body,
            })
            archived_lanes.append(lane)
        if not archive_sources:
            return NewsSourceArchiveResult(
                "failed" if failures else "no_content",
                failure_code=failures[0] if failures else None,
            )
        payload = {
            "schema": "naver_news_source_archive_v1",
            "run_id": run_id,
            "target_date": target_date.isoformat(),
            "sources": archive_sources,
        }
        content = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
        if len(content) > MAX_NEWS_SOURCE_ARCHIVE_BYTES:
            return NewsSourceArchiveResult("failed", failure_code="archive_too_large")
        digest = hashlib.sha256(content).hexdigest()
        relative_file = f"{target_date.isoformat()}/{run_id}.json"
        target = root / relative_file
        target.parent.mkdir(parents=True, exist_ok=True)
        if not target.resolve().is_relative_to(root):
            return NewsSourceArchiveResult("failed", failure_code="archive_path_escape")
        try:
            file_descriptor = os.open(
                target,
                os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_BINARY", 0),
                0o600,
            )
        except FileExistsError:
            existing = target.read_bytes()
            if existing == content and hashlib.sha256(existing).hexdigest() == digest:
                return NewsSourceArchiveResult("reused", digest, relative_file, tuple(archived_lanes))
            return NewsSourceArchiveResult("failed", failure_code="archive_conflict")
        try:
            with os.fdopen(file_descriptor, "wb") as handle:
                handle.write(content)
                handle.flush()
                os.fsync(handle.fileno())
            persisted = target.read_bytes()
            if persisted != content or hashlib.sha256(persisted).hexdigest() != digest:
                raise OSError("readback_mismatch")
        except OSError:
            target.unlink(missing_ok=True)
            return NewsSourceArchiveResult("failed", failure_code="archive_write_failed")
        status = "partial" if failures else "stored"
        return NewsSourceArchiveResult(
            status,
            digest,
            relative_file,
            tuple(archived_lanes),
            failures[0] if failures else None,
        )
    except OSError:
        return NewsSourceArchiveResult("failed", failure_code="archive_write_failed")


def verify_news_source_archive(path: Path) -> dict[str, object]:
    target = Path(path)
    if target.is_symlink():
        return {"valid": False, "failure_code": "archive_symlink"}
    try:
        content = target.read_bytes()
        if len(content) > MAX_NEWS_SOURCE_ARCHIVE_BYTES:
            return {"valid": False, "failure_code": "archive_too_large"}
        payload = json.loads(content.decode("utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return {"valid": False, "failure_code": "archive_unreadable"}
    if not isinstance(payload, dict) or payload.get("schema") != "naver_news_source_archive_v1":
        return {"valid": False, "failure_code": "archive_schema_invalid"}
    sources = payload.get("sources")
    if not isinstance(sources, list) or not sources:
        return {"valid": False, "failure_code": "archive_sources_missing"}
    seen_lanes: set[str] = set()
    for source in sources:
        if not isinstance(source, dict):
            return {"valid": False, "failure_code": "archive_source_invalid"}
        lane = source.get("lane")
        body = source.get("body")
        if not isinstance(lane, str) or _LANE.fullmatch(lane) is None or lane in seen_lanes:
            return {"valid": False, "failure_code": "archive_lane_invalid"}
        if not isinstance(body, str):
            return {"valid": False, "failure_code": "archive_body_missing"}
        body_bytes = body.encode("utf-8")
        if source.get("response_bytes") != len(body_bytes) or source.get("response_sha256") != hashlib.sha256(body_bytes).hexdigest():
            return {"valid": False, "failure_code": "source_hash_mismatch"}
        seen_lanes.add(lane)
    return {
        "valid": True,
        "sha256": hashlib.sha256(content).hexdigest(),
        "run_id": payload["run_id"],
        "target_date": payload["target_date"],
        "source_count": len(sources),
    }

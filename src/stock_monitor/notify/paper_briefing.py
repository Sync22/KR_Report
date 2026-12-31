"""Public-safe, read-only status appendix for the scheduled market briefings."""
from __future__ import annotations

from datetime import date, datetime, timedelta
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import subprocess
from zoneinfo import ZoneInfo

KST = ZoneInfo("Asia/Seoul")
MAX_SNAPSHOT_BYTES = 32768
MAX_MESSAGE_UNITS = 4096
APPROVED_SIDECAR_SHA256 = frozenset()  # Private approval must be supplied separately.
FRESH = timedelta(minutes=12)
CLOCK_SKEW = timedelta(seconds=20)
TITLE = "🔎 모의매매 점검 · 실주문 없음"
MISSING = "- 확인된 운영 증거 없음 · 모의체결 여부 미확인"
ROWS = (
    ("ab_morning", "A/B 장전"),
    ("ab_after_close", "A/B 장후"),
    ("intraday_supervisor", "장중 감시"),
    ("intraday_minutes", "장중 분봉"),
    ("intraday_fills", "장중 모의체결"),
)
STATUS = {
    "HOLD_KRX_HTTP_401": "KRX 인증 거부(401) · 공식 입력 미확정",
    "MING_FORMAL_EVIDENCE_UNVERIFIED": "MING 정식 원장 증거 미검증",
    "OUTSIDE_WINDOW_NO_QUOTE_PROOF": "장중 종료 · 유효 호가 증거 없음",
    "AB_ADMISSION_HOLD": "운영 이관 보류 · 장전 입력 미검증",
    "FROZEN_PARTIAL": "장전 부분 동결 · 입력 부족",
    "SETTLED_PARTIAL": "장후 부분 대사 · 검산 미완료",
    "PENDING_OFFICIAL_PRICES": "정산 가격 근거 대기",
    "NO_FROZEN_DAY": "정식 장전 동결 원장 없음",
    "ORDINARY_ROSTER_MISSING": "보통주 종목군 근거 없음 · 입력 보류",
    "RECONCILIATION_PENDING": "전일 A/B T+1 대사 미완료",
    "PREOPEN_WINDOW_MISSED": "장전 동결 시각 초과",
    "FINAL_SETTLEMENT_CHECKED": "최종 T+1 대사 확인",
    "CLOSED_RESEARCH_VERIFIED": "당일 연구 결과 검증",
    "RUNNING_RESEARCH_VERIFIED": "장중 연구 상태",
    "RUNNING_INPUT_INCOMPLETE": "장중 입력 일부 미확인",
    "CLOSED_INPUT_INCOMPLETE": "장중 입력 근거 부족",
    "RUNNING_STRATEGY_ERROR": "전략 실행 오류",
    "CLOSED_STRATEGY_ERROR": "전략 실행 오류",
    "RUNNING_UNRESOLVED_POSITION": "미정산 상태 확인",
    "CLOSED_UNRESOLVED": "미청산 · 손익 미확정",
    "CLOSED_RELAY_UNVERIFIED": "호가 불완전 · 마감 미검증",
    "RESEARCH_SUMMARY_MISMATCH": "감독 기록과 계정 증거 불일치",
    "STRATEGY_EVIDENCE_MISSING": "전략 평가 미검증",
    "PHASE_EXECUTION_FAILED": "정식 실행 실패",
    "FINAL_SETTLEMENT_CHECKED": "최종 T+1 대사 확인",
    "OUTSIDE_PREOPEN_WINDOW": "장전 확인 시각을 지나 미실행",
    "OPERATING_RECEIPT_MISSING": "운영 실행 기록 없음",
    "ACTIVE_QUOTE_SUBSCRIPTION_REQUIRED": "당일 구독 증거 확인 필요",
    "MINUTE_EVIDENCE_STALE": "분봉 마지막 검증 기록 8분 초과 · 현재 미확인",
    "MINUTE_EVIDENCE_MISSING": "당일 분봉 저장 증거 없음",
    "MINUTE_SESSION_VERIFIED": "6종목 확정 분봉 마감 검증",
    "MINUTE_SESSION_RUNNING": "6종목 확정 분봉 확인",
    "MINUTE_SESSION_INCOMPLETE": "당일 확정 분봉 근거 부족",
    "MINUTE_OBSERVATION_ONLY": "관찰 분봉만 저장 · 연구 계정 입력 미확인",
    "FILL_EVIDENCE_UNVERIFIED": "호가·모의체결 증거 미확인",
    "FILL_COUNTS_UNVERIFIED": "모의체결 건수 미검증",
    "HYPOTHETICAL_FILLS_VERIFIED": "구형 영수증 · 종목별 평가 미확인",
    "NOT_DUE": "예정 시각 전",
    "NOT_STARTED": "아직 미실행",
    "NOT_SCHEDULED": "운영 예약 없음",
    "NOT_WINDOW": "점검 시각 외",
    "OUTSIDE_SESSION": "장외",
    "UNVERIFIED": "운영 증거 미확인",
    "NOT_VERIFIED": "운영 증거 미확인",
    "NO_DATA": "당일 증거 없음",
    "NOT_FOUND": "당일 증거 없음",
    "STAGED_NO_LIVE_RUN": "이관 준비 · 운영 실행 미확인",
    "STAGED": "이관 준비 · 운영 실행 미확인",
    "AWAITING_ACCOUNT_INVENTORY": "계좌 연결 현황 증거 대기",
    "PARTIAL_FAILURE": "일부 공급원 실패 · 당일 저장 확인 필요",
    "OUTSIDE_WINDOW": "장중 관찰 시각 종료",
    "WATCHLIST_REQUIRED": "당일 감시목록 확인 필요",
    "SLOT_REQUIRED": "당일 연결 자격 확인 필요",
    "ACCOUNT_SLOT_REQUIRED": "당일 연결 자격 확인 필요",
    "NO_SUBSCRIPTIONS": "현재 구독 확인 안 됨",
    "FRESH_QUOTE_EVIDENCE_REQUIRED": "새 호가 증거 확인 필요",
    "NO_FRESH_QUOTE": "새 호가 확인 안 됨",
    "QUOTE_BLOCKED": "유효한 당일 호가 없음",
    "DATA_BLOCKED": "입력 데이터 조건 미충족",
    "BLOCKED_DATA": "입력 데이터 조건 미충족",
    "HOLD": "입력 증거 미확인 · 보류",
    "FREEZE_MISSING": "당일 장전 원장 미확정",
    "FROZEN": "정식 장전 동결",
    "NO_SIGNAL": "검증된 조건 미충족 · 신호 없음",
    "NOT_SCHEDULED": "이번 주기 미예약",
    "INPUT_MISSING": "전략 입력 근거 부족 · HOLD",
    "MISSING": "운영 원장 기록 없음",
    "RECONCILED": "실제 시세 대사 확인",
    "PENDING": "실제 시세 대사 보류",
    "SETTLED": "당일 대사 기록 확인",
    "ALREADY_SETTLED": "당일 대사 기록 확인",
    "RUNNING": "당일 실행 기록 확인",
    "RUNNING_NO_VERIFIED_RELAY": "실행 기록 있음 · 호가 미검증",
    "VERIFIED": "당일 검증 기록 확인",
    "VERIFIED_SAVED": "당일 저장 기록 확인",
    "SAVED": "당일 저장 기록 확인",
    "FAILED": "실행 실패 기록 확인",
    "STALE": "현재 확인 기록 없음",
    "SKIPPED_HOLIDAY": "휴장",
}
HAS_COUNTER_EVIDENCE = frozenset({"VERIFIED", "VERIFIED_SAVED", "FROZEN", "ALREADY_FROZEN", "SETTLED", "ALREADY_SETTLED", "SAVED"})
ARM_STATUS = {
    "HOLD_KRX_HTTP_401": "KRX 인증 거부(401) · 공식 입력 미확정",
    "OUTSIDE_WINDOW_NO_QUOTE_PROOF": "장중 종료 · 유효 호가 증거 없음",
    "FROZEN": "장전 원장 확정",
    "FROZEN_PARTIAL": "부분 동결 · 입력 근거 부족",
    "NO_SIGNAL": "검증된 조건 미충족 · 신호 없음",
    "NOT_SCHEDULED": "이번 주기 미예약",
    "INPUT_MISSING": "입력 근거 부족 · HOLD",
    "MISSING": "정식 원장 증거 없음",
    "RECONCILED": "실제 시세 대사 확인",
    "PENDING": "실제 시세 대사 미완료",
    "ORDINARY_ROSTER_MISSING": "보통주 종목군 증거 없음",
    "RECONCILIATION_PENDING": "전일 T+1 대사 보류",
    "PREOPEN_WINDOW_MISSED": "장전 동결 기한 초과",
    "FROZEN_PARTIAL": "부분 동결 · 입력 검토",
    "NO_SIGNAL": "검증된 신호 없음",
    "NOT_SCHEDULED": "이번 주기 미예약",
    "INPUT_MISSING": "입력 근거 부족 · 보류",
    "MISSING": "운영 증거 없음",
    "RECONCILED": "실제 시세 대사 확인",
    "PENDING": "실제 시세 대사 보류",
    "SOURCE_MISSING": "실제 시세 누락 · 검산 불가",
    "SETTLED": "대사 기록 확인",
    "ALREADY_SETTLED": "대사 기록 확인",
    "FREEZE_MISSING": "장전 원장 미확정",
    "NO_FROZEN_DAY": "장전 원장 미확정",
    "BLOCKED": "보류",
    "NOT_DUE": "시각 전",
    "FAILED": "실패",
}


def _stamp(raw: object) -> datetime | None:
    if not isinstance(raw, str) or not 16 <= len(raw) <= 45:
        return None
    try:
        stamp = datetime.fromisoformat(raw)
        return stamp.astimezone(KST) if stamp.utcoffset() is not None else None
    except (ValueError, OverflowError):
        return None


def _read_snapshot(path: Path) -> dict:
    try:
        with path.open("rb") as stream:
            blob = stream.read(MAX_SNAPSHOT_BYTES + 1)
        if len(blob) <= MAX_SNAPSHOT_BYTES:
            value = json.loads(blob.decode("utf-8-sig"))
            return value if isinstance(value, dict) else {}
    except (OSError, ValueError, RecursionError):
        pass
    return {}


def _intraday_accounts(row: dict, *, closed: bool) -> list[str]:
    names = {"breakout": "돌파", "pullback": "눌림"}
    states, metrics = row.get("arms"), row.get("strategies")
    if not all(isinstance(data, dict) and data.keys() == names.keys() for data in (states, metrics)):
        return []
    summaries = []
    for key, label in names.items():
        account, state = metrics[key], states[key]
        if not isinstance(account, dict):
            return []
        fields = ("signals", "fills", "unfilled", "pending", "openPositions", "evaluatedBars",
                  "adapterErrors", "missingEvaluations", "dataBlocked")
        if any(type(account.get(k)) is not int or not 0 <= account[k] <= 1_000_000 for k in fields):
            return []
        signals, fills, unfilled, pending, positions, evaluated, errors, missing, blocked = (account[k] for k in fields)
        if (errors or missing or blocked or evaluated == 0 or signals != fills + unfilled + pending
                or closed and (positions or pending)):
            return []
        if state == "NO_SIGNAL" and not signals and not positions:
            detail = f"평가 {evaluated}회 · 신호 없음"
        elif state == "PENDING" and not closed and (pending or positions):
            detail = f"대기 {pending}건 · 보유 {positions}종목"
        elif (state == "FILLED" and fills) or (state == "UNFILLED" and unfilled and not fills):
            detail = f"신호 {signals}건 / 가정 체결 {fills}건 / 미체결 {unfilled}건"
            if positions:
                detail += f" · 보유 {positions}종목"
        else:
            return []
        summaries.append(f"{label} {detail}")
    return summaries


def format_section(path: Path, *, now: datetime) -> list[str]:
    now = now.astimezone(KST)
    snap = _read_snapshot(path)
    checked = _stamp(snap.get("checkedAt"))
    rows = snap.get("rows")
    if (type(snap.get("schemaVersion")) is not int or snap["schemaVersion"] != 1
            or snap.get("host") != "UNCONFIGURED_OPERATOR" or snap.get("session") != now.date().isoformat()
            or checked is None or not -CLOCK_SKEW <= now - checked <= FRESH
            or checked.date() != now.date()
            or not isinstance(rows, list) or len(rows) > 32):
        return [TITLE, MISSING]
    index = {}
    duplicates = set()
    wanted = {key for key, _ in ROWS}
    for row in rows:
        if isinstance(row, dict) and isinstance(row.get("key"), str) and row["key"] in wanted:
            if row["key"] in index:
                duplicates.add(row["key"])
            index[row["key"]] = row
    if not index:
        return [TITLE, MISSING]
    section = [f"{TITLE} · {checked:%H:%M} KST"]
    for key, label in ROWS:
        row = index[key] if key in index and key not in duplicates else {}
        code = row.get("state")
        if key.startswith("ab_") and row.get("formalLedgerVerified") is not True:
            if isinstance(code, str) and code in HAS_COUNTER_EVIDENCE | {"NO_SIGNAL", "RECONCILED"}:
                code = "MING_FORMAL_EVIDENCE_UNVERIFIED"
            row = {k: v for k, v in row.items() if k not in {"arms", "counts"}}
        status = STATUS.get(code, "운영 증거 미확인") if isinstance(code, str) else "운영 증거 미확인"
        observed = _stamp(row.get("observedAt"))
        if observed is not None and (observed.date() != now.date() or observed > now + CLOCK_SKEW):
            row, code, observed = {}, None, None
            status = "당일 증거 미확인"
        if key.startswith("intraday_") and code in ("RUNNING_RESEARCH_VERIFIED", "MINUTE_SESSION_RUNNING", "RUNNING"):
            if (not observed or now - observed > timedelta(seconds=45)
                    or not "0901" <= observed.strftime("%H%M") < "1520" or now.strftime("%H%M") >= "1520"):
                row, code, status = {}, None, "장중 관측 시각 미확인"
        if key.startswith("intraday_") and code in ("CLOSED_RESEARCH_VERIFIED", "MINUTE_SESSION_VERIFIED"):
            if not observed or observed.strftime("%H%M") < "1520":
                row, code, status = {}, None, "마감 관측 시각 미확인"
        if key.startswith("ab_") and isinstance(code,str) and code in HAS_COUNTER_EVIDENCE and not observed:
            row, code, status = {}, None, "당일 원장 시각 미확인"
        when = f" · 근거 {observed:%H:%M}" if observed is not None else ""
        arms = row.get("arms")
        fields = []
        if key.startswith("ab_") and isinstance(arms, dict):
            for name in ("A", "B"):
                val = arms.get(name)
                if isinstance(val, str) and val in ARM_STATUS:
                    fields.append(f"{name} {ARM_STATUS[val]}")
        if key == "intraday_fills" and code in ("RUNNING_RESEARCH_VERIFIED", "CLOSED_RESEARCH_VERIFIED"):
            closed = code == "CLOSED_RESEARCH_VERIFIED"
            fields = _intraday_accounts(row, closed=closed)
            if not fields:
                status = STATUS["FILL_EVIDENCE_UNVERIFIED"]
        elif key == "intraday_fills" and isinstance(arms, dict):
            reasons = {"STRATEGY_ERROR": "전략 오류", "INPUT_INCOMPLETE": "입력 부족",
                       "QUOTE_INCOMPLETE": "호가 단절", "UNRESOLVED_POSITION": "미청산",
                       "WARMING_UP": "분봉 축적 중", "DATA_BLOCKED": "자료 부족"}
            for name, strategy_label in (("breakout", "돌파"), ("pullback", "눌림")):
                value = arms.get(name)
                if isinstance(value, str) and value in reasons:
                    fields.append(f"{strategy_label} {reasons[value]}")
        counts = row.get("counts")
        if (key.startswith("ab_") and isinstance(code, str) and code in HAS_COUNTER_EVIDENCE
                and observed is not None and isinstance(counts, dict)):
            for field, description in (("orders", "동결 주문"), ("simulatedFills", "일단위 모의체결"), ("signals", "관측 신호")):
                value = counts.get(field)
                if type(value) is int and 0 <= value <= 100000:
                    fields.append(f"{description} {value}건")
        evidence = " · " + ", ".join(fields) if fields else ""
        research = _ab_research_text(row, key, now) if key.startswith("ab_") else None
        adjusted = _adjusted_text(row.get("adjusted"), now) if key == "ab_morning" else None
        references = "".join(f" / {part}" for part in (research, adjusted) if part)
        section.append(f"- {label}: {status}{evidence}{when}{references}")
    return section



def _ab_research_text(row: dict, key: str, now: datetime) -> str | None:
    value = row.get("research")
    if not isinstance(value, dict):
        state = row.get("researchState")
        if state == "NO_PINNED_RESEARCH_COPY":
            return "승인된 연구 사본 없음"
        if isinstance(state, str) and state != "FORMAL_RESEARCH_NOT_RECORDED":
            return "연구 사본 근거 미검증"
        return None
    mode = value.get("sourceFormat")
    if mode == "FORMAL_RESEARCH_V2":
        return _formal_sample_text(value, key, now)
    required = {"phase", "basisDate", "sourceAt", "checkedAt", "sampleCount", "rosterCount", "adjustedCount"}
    if (row.get("state") != "HOLD_KRX_HTTP_401" or not required.issubset(value)
            or mode not in (None, "LEGACY_MONITOR_V1") or (mode is None and set(value) != required)):
        return None
    phases = {"morning": "아침", "morning-watchdog": "아침 재점검", "after-close": "장후", "close-watchdog": "마감 재점검"}
    phase = value["phase"]
    allowed = ("morning", "morning-watchdog") if key == "ab_morning" else ("after-close", "close-watchdog")
    if phase not in allowed:
        return None
    src, at = _stamp(value["sourceAt"]), _stamp(value["checkedAt"])
    if not src or not at or src.date() != now.date() or at.date() != now.date() or not src <= at <= now + CLOCK_SKEW:
        return None
    basis = value["basisDate"]
    if not isinstance(basis, str):
        return None
    try:
        basis_day = datetime.strptime(basis, "%Y-%m-%d").date()
    except ValueError:
        return None
    if basis_day.isoformat() != basis or basis_day >= now.date():
        return None
    count, roster, adjusted = (value[k] for k in ("sampleCount", "rosterCount", "adjustedCount"))
    if (any(type(n) is not int for n in (count, roster))
            or not 0 <= count <= roster <= 100_000 or not roster):
        return None
    candles = (f"저장 수정주가 {adjusted}종목" if type(adjusted) is int and 1<=adjusted<=2
               and value.get("adjustedCountAvailable",True) is True else "수정 일봉 미확인")
    return (f"이전 감시 기록 · 토스 연구 관찰 {basis} 거래대금 표본 {count:,}/{roster:,} · {candles}"
            f" · {phases[phase]} 근거 {src:%H:%M:%S}, 관찰 {at:%H:%M:%S} · 전시장·공식 A/B·모의체결 근거 아님")


def _formal_sample_text(value: dict, key: str, now: datetime) -> str:
    invalid = "연구 사본 근거 미검증"
    phase = "morning" if key == "ab_morning" else "after-close"
    if (value.get("phase") != phase or value.get("adjustedCount") is not None
            or value.get("adjustedCountAvailable") is not False
            or not all(isinstance(value.get(k),str) and re.fullmatch(r"[0-9a-f]{64}", value[k])
                       for k in ("sourceInputSha256", "observationSha256"))):
        return invalid
    checked, captured = _stamp(value.get("checkedAt")), _stamp(value.get("sourceAt"))
    if not checked or checked.date()!=now.date() or checked>now+CLOCK_SKEW:
        return invalid
    if value.get("researchState") in ("TOSS_CLOSE_INPUT_MISSING", "TOSS_CLOSE_INPUT_UNVERIFIED"):
        return "토스 종가 표본 근거 부족"
    if (value.get("researchState") not in ("TOSS_RESEARCH_OBSERVED_PARTIAL", "TOSS_RESEARCH_SAMPLE_BOUNDED")
            or value.get("cohort")!="TOSS_SAVED_CLOSE_TURNOVER_NOT_AB" or not captured or captured>checked
            or captured.date().isoformat()!=value.get("basisDate")
            or (phase=="morning" and captured.date()>=now.date())
            or (phase=="after-close" and captured.date()!=now.date())):
        return invalid
    sample, roster = value.get("sampleCount"), value.get("rosterCount")
    if type(sample) is not int or type(roster) is not int or not 0 <= sample <= roster <= 100_000 or not roster:
        return invalid
    return (f"토스 거래대금 표본 {sample:,}/{roster:,}종목 · {captured:%m/%d %H:%M} 저장"
            f" · {checked:%H:%M} 검산 · 연구 전용, 공식 A/B·체결 제외")


def _monitor_directory() -> Path:
    return Path.home() / "Documents" / "KR Report Ops Monitor" / "whole-check"


def _ming_host() -> bool:
    return os.name == "nt" and socket.gethostname().upper() == "UNCONFIGURED_OPERATOR"


def _approved_sidecar(executable: Path) -> bool:
    try:
        with executable.open("rb") as binary:
            if not 1 <= os.fstat(binary.fileno()).st_size <= 262_144:
                return False
            digest = hashlib.file_digest(binary, "sha256").hexdigest()
        return digest in APPROVED_SIDECAR_SHA256
    except OSError:
        return False


def _adjusted_text(value: object, now: datetime) -> str | None:
    """Render only the validated, count-only projection from the pinned sidecar."""
    if not isinstance(value, dict):
        return None
    labels = {
        "TOSS_ROUTE_BUILD_UNVERIFIED": "관찰기 빌드 미승인",
        "TOSS_EXISTING_SESSION_REJECTED": "기존 인증 거부(401)",
        "TOSS_RATE_LIMITED": "호출 제한(429)",
        "TOSS_NO_PRIORITY_SYMBOLS": "관찰 대상 없음",
        "TOSS_NO_EXACT_VALID_BARS": "정확한 기준일 유효 봉 0개",
        "TOSS_NO_ELIGIBLE_PRIORITY_CANDLES": "유효 수정 일봉 미확인",
        "TOSS_SOURCE_UNAVAILABLE": "공급자 조회 실패",
        "TOSS_INVALID_RESPONSE": "응답 형식 미검증",
        "TOSS_OBSERVATION_MISSING": "관찰 영수증 없음",
        "TOSS_ATTEMPT_INCOMPLETE": "시도 후 결과 미확인",
        "TOSS_RECEIPT_INVALID": "관찰 영수증 미검증",
        "TOSS_RECEIPT_HASH_MISMATCH": "영수증 해시 불일치",
        "TOSS_ADJUSTMENT_UNVERIFIED": "수정 여부 미검증",
        "TOSS_CLOCK_UNVERIFIED": "관찰 시각 미검증",
        "TOSS_BASIS_UNVERIFIED": "기준 거래일 미검증",
        "TOSS_BAR_INVALID": "가격·거래량 미검증",
        "TOSS_OBSERVATION_WRITE_FAILED": "영수증 저장 실패",
        "TOSS_OBSERVATION_CONFLICT": "기존 영수증 충돌",
        "NO_VERIFIED_SESSION": "거래 일정 미검증",
        "TOSS_FORMAL_UNVERIFIED": "정식 실행 근거 미검증",
        "TOSS_NO_VERIFIED_SESSION": "거래 일정 미검증",
        "TOSS_FORMAL_RECEIPT_UNVERIFIED": "당일 정식 실행 영수증 미검증",
        "TOSS_FORMAL_SETTINGS_UNVERIFIED": "정식 입력 설정 미검증",
        "TOSS_FORMAL_NOT_ELIGIBLE": "당일 대체 관찰 조건 미충족",
        "TOSS_OFFICIAL_INPUT_NOT_FAILED": "공식 입력 실패 미확인",
        "TOSS_NO_SAME_DATE_OFFICIAL_PROOF": "당일 공식 입력 기록 없음",
        "TOSS_CALENDAR_CHANGED": "수집 중 거래 일정 변경",
        "TOSS_CALENDAR_UNVERIFIED": "거래 일정 미검증",
        "TOSS_ROUTE_BUILD_CHANGED": "조회 중 빌드 변경",
        "TOSS_STARTUP_UNAVAILABLE": "관찰기 기동 실패",
        "TOSS_OBSERVATION_NOT_DUE": "관찰 예정 시각 전",
        "OFFICIAL_KRX_AVAILABLE": "정식 입력 확인 · 대체 관찰 생략",
    }
    state = value.get("state")
    if not isinstance(state, str):
        return None
    if state in labels:
        return "08:47 토스 " + labels[state]
    if (value.get("reportOnly") is not True or value.get("executionAllowed") is not False
            or value.get("officialKrx") is not False or type(value.get("priorToOpen")) is not bool):
        return None
    basis = value.get("basisDate")
    try:
        valid_day = date.fromisoformat(basis)
    except (ValueError, TypeError):
        return None
    checked = _stamp(value.get("checkedAt"))
    count, expected = value.get("observedSymbols"), value.get("expectedSymbols")
    if (basis != valid_day.isoformat() or valid_day >= now.date() or not checked
            or checked.date() != now.date() or checked > now + CLOCK_SKEW
            or type(count) is not int or not 1 <= count <= 2):
        return None
    phase = "장전" if value["priorToOpen"] else "개장 후"
    if (state, value.get("format")) in (("TOSS_LEGACY_ITEMS", "LEGACY_ITEMS"), ("TOSS_LEGACY_MATCHING", "LEGACY_MATCHING")):
        return f"기존 관찰 {basis} {count}종목 · {phase} {checked:%H:%M} · 빌드·무결성 미검증 · 관찰 전용"
    fetched = _stamp(value.get("fetchedAt"))
    if (value.get("format") != "OBSERVATION_V2" or not fetched or not fetched.date() == checked.date()
            or fetched > checked or type(expected) is not int or not count <= expected <= 2
            or state != ("TOSS_FALLBACK_OBSERVED" if count == expected else "TOSS_FALLBACK_PARTIAL")):
        return None
    return (f"토스 수정 일봉 {basis} {count}/{expected}종목 · {phase} 수신 {checked:%H:%M:%S}"
            " · 관찰 전용, 공식 A/B·모의체결 제외")


def _naver_minute_observation_line(now: datetime) -> str | None:
    """Report recent saved observation bars, never use them as quote or fill evidence."""
    base = os.environ.get("LOCALAPPDATA")
    if not base:
        return None
    now = now.astimezone(KST)
    day = now.date().isoformat()
    directory = Path(base) / "StockMonitor" / "KRReport-Intraday-Operator" / "minute-observation-recovery"
    tick = now.replace(minute=(now.minute // 5) * 5, second=0, microsecond=0)
    for offset in (0, 5, 10):
        bucket = tick - timedelta(minutes=offset)
        if bucket.date() != now.date():
            continue
        row = _read_snapshot(directory / f"{day}__{bucket:%H%M}.json")
        if "requestedSymbols" in row or "primaryState" in row:
            return _naver_v2_minute_observation_line(row, now, bucket)
        checked = _stamp(row.get("checkedAt"))
        if (row.get("host") != "UNCONFIGURED_OPERATOR" or row.get("reportDate") != day
                or row.get("source") != "NAVER_PAY_SECURITIES/KRX/regular"
                or row.get("status") != "OBSERVATION_SAVED"
                or row.get("usableForFill") is not False or row.get("ordersInvoked") is not False
                or checked is None or not bucket <= checked < bucket + timedelta(minutes=5)
                or not -CLOCK_SKEW <= now - checked <= timedelta(minutes=9)):
            continue
        items = row.get("items")
        if not isinstance(items, list) or not 1 <= len(items) <= 2:
            continue
        proof = _validate_naver_observations(items, checked, bucket=bucket)
        if proof is None:
            continue
        symbols, starts, ends = proof
        if now - max(ends) > timedelta(minutes=12):
            continue
        return (
            f"- 네이버 대체 분봉(KRX 정규장): {symbols}종목 {len(starts)}봉"
            f" · 최종 봉 {max(starts):%H:%M} · 조회 {checked:%H:%M}"
            " · 관측 전용, 호가·모의체결 근거 아님"
        )
    return None


def _validate_naver_observations(
    items: list, checked: datetime, *, bucket: datetime, allowed_symbols: tuple[str, ...] = ("005930", "000660"),
) -> tuple[int, list[datetime], list[datetime]] | None:
    seen = set()
    starts: list[datetime] = []
    ends: list[datetime] = []
    symbols_with_rows = 0
    for item in items:
        if not isinstance(item, dict):
            return None
        sym = item.get("symbol")
        if sym not in allowed_symbols or sym in seen:
            return None
        seen.add(sym)
        bars = item.get("bars")
        if not isinstance(bars, list) or len(bars) > 5:
            return None
        if not bars:
            continue
        observed_at = _stamp(item.get("checkedAt"))
        if (item.get("http") not in (200, "200") or observed_at is None
                or observed_at.date() != checked.date() or observed_at < bucket
                or not timedelta(0) <= checked - observed_at <= timedelta(minutes=2)):
            return None
        unique = set()
        for bar in bars:
            if not isinstance(bar, dict):
                return None
            start, end = _stamp(bar.get("time")), _stamp(bar.get("end"))
            if (start is None or end is None or start.date() != checked.date()
                    or start.hour < 9 or (end.hour, end.minute) > (15, 30)
                    or start.second != 0 or start.microsecond != 0
                    or end - start != timedelta(minutes=1)
                    or not timedelta(0) <= observed_at - end <= timedelta(seconds=215)
                    or start in unique):
                return None
            values = [bar.get(k) for k in ("open", "high", "low", "close", "volume")]
            if any(type(v) is not int for v in values):
                return None
            o, h, l, c, vol = values
            if not (0 < l <= min(o, c) <= max(o, c) <= h and vol >= 0):
                return None
            unique.add(start)
            starts.append(start)
            ends.append(end)
        symbols_with_rows += 1
    return (symbols_with_rows, starts, ends) if starts else None


def _minute_primary_label(primary, expected, requested, approved, bucket, checked):
    """Match the same D1 bucket and its failed symbols, never infer a combined fill."""
    at = _stamp(primary.get("checkedAt"))
    saved, bars, states = (primary.get(k) for k in ("saved", "newBars", "symbols"))
    if (at is None or not bucket <= at <= checked or primary.get("session") != bucket.date().isoformat()
            or primary.get("state") != expected or not isinstance(states, dict)
            or type(saved) is not int or type(bars) is not int or not 0 <= bars <= saved * 200
            or not all(isinstance(s, str) for s in states.values())):
        return "미확인"
    hard = {"RATE_LIMITED": 429, "UNAUTHORIZED": 401, "FORBIDDEN": 403}
    good = {"OBSERVATION_SAVED", "PROVIDER_REVISION"}
    soft = {"NO_SESSION_CANDLES", "STALE_CANDLES", "PERSIST_FAILED", "PROVIDER_CONTRACT_REJECTED",
            "PROVIDER_TIMEOUT", "PROVIDER_REQUEST_FAILED", "NO_NEW_CANDLES"}
    if (expected not in good | set(hard) | {"PARTIAL_FAILURE", "NO_NEW_CANDLES", "PROVIDER_REOBSERVED",
                                          "EXISTING_SESSION_UNAVAILABLE"}
            or saved != sum(v in good for v in states.values())
            or not set(states) <= set(approved)
            or (bars > 0) != ("OBSERVATION_SAVED" in states.values())):
        return "미확인"
    failures = set()
    for symbol, state in states.items():
        if state in good or state == "PROVIDER_REOBSERVED":
            continue
        if not (state in soft or state == expected and state in hard or re.fullmatch(r"PROVIDER_HTTP_[45]\d\d", state)):
            return "미확인"
        failures.add(symbol)
    if not states and expected not in good | {"PROVIDER_REOBSERVED"}:
        failures.update(approved)
    elif len(states) < len(approved):
        if expected not in hard or tuple(states) != approved[:len(states)]:
            return "미확인"
        failures.update(approved[len(states):])
    if tuple(requested) != tuple(s for s in approved if s in failures):
        return "미확인"
    http = f" HTTP {hard[expected]}" if expected in hard and expected in states.values() else ""
    return f"저장 {saved}/{len(approved)}종목·신규 {bars}봉 {expected}{http}"


def _naver_v2_minute_observation_line(row: dict, now: datetime, bucket: datetime) -> str | None:
    day = now.date().isoformat()
    relay = Path(os.environ["LOCALAPPDATA"]) / "StockMonitor" / "PaperRelay"
    watch_path = relay / "shadow-watchlist.json"
    watch = _read_snapshot(watch_path)
    approved = tuple(os.environ.get("STOCK_MONITOR_PRIVATE_OBSERVATION_CODES", "").split(","))
    if len(approved) != 6 or len(set(approved)) != 6 or any(not re.fullmatch(r"[A-Z0-9]{6}", x) for x in approved): return None
    if (watch_path.exists() and (watch.get("session") != day or watch.get("enabled") is not True
                                or watch.get("symbols") != list(approved))
            or row.get("host") != "UNCONFIGURED_OPERATOR" or row.get("reportDate") != day
            or row.get("source") != "NAVER_PAY_SECURITIES/KRX/regular"
            or row.get("usableForFill") is not False or row.get("ordersInvoked") is not False
            or row.get("status") not in ("OBSERVATION_SAVED", "NO_FRESH_VALID_ROWS")):
        return None
    checked = _stamp(row.get("checkedAt"))
    requested = row.get("requestedSymbols")
    primary = row.get("primaryState")
    if (checked is None or not bucket <= checked < bucket + timedelta(minutes=5)
            or not timedelta(0) <= now - checked <= timedelta(minutes=9)
            or not isinstance(requested, list) or not requested or len(requested) > len(approved)
            or any(not isinstance(s, str) or s not in approved for s in requested)
            or len(set(requested)) != len(requested)
            or primary is not None and (not isinstance(primary, str) or not re.fullmatch(r"[A-Z0-9_]{1,64}", primary))):
        return None
    items = row.get("items")
    if not isinstance(items, list) or not items or len(items) > len(requested):
        return None
    seen = set()
    valid, timestamps = [], []
    for index, item in enumerate(items):
        if not isinstance(item, dict):
            return None
        symbol, status = item.get("symbol"), item.get("http")
        seen_at, bars = _stamp(item.get("checkedAt")), item.get("bars")
        if (not isinstance(symbol, str) or symbol != requested[index] or symbol in seen
                or type(status) not in (int, str)
                or not isinstance(bars, list) or len(bars) > 5):
            return None
        # V2 sends the terminal provider stop with no bar timestamp.
        if str(status) in {"401", "403", "429"} and not bars and index == len(items) - 1 and "checkedAt" not in item:
            break
        if (seen_at is None or not bucket <= seen_at <= checked
                or not re.fullmatch("200|[45][0-9]{2}|transport_error|invalid_json|response_too_large", str(status))):
            return None
        timestamps.append(seen_at)
        seen.add(symbol)
        if bars:
            if str(status) != "200":
                return None
            valid.append(item)
    proof = _validate_naver_observations(valid, checked, bucket=bucket, allowed_symbols=approved) if valid else None
    if (valid and proof is None) or bool(valid) != (row["status"] == "OBSERVATION_SAVED"):
        return None
    count, starts, ends = proof if proof is not None else (0, [], [])
    if ends and now - max(ends) > timedelta(minutes=12):
        return None
    primary_label = "미확인"
    if watch and primary:
        primary_label = _minute_primary_label(_read_snapshot(relay / "shadow-minute-status.json"), primary,
                                              requested, approved, bucket, min(timestamps, default=checked))
    if not count:
        return (f"- 네이버 V2 보완분봉 {bucket:%H:%M} · Toss 주수집 {primary_label} · 요청 {len(requested)}종목"
                f" · 유효 자료 미확인, 관측 전용·호가 및 모의체결 근거 아님")
    partial = " · 일부만 확인" if len(requested) != count else ""
    recovered = ",".join(item["symbol"] for item in valid)
    return (f"- 네이버 V2 보완분봉 {bucket:%H:%M} · Toss 주수집 {primary_label} · 요청 {len(requested)}종목"
            f" · 네이버 보완 관측 {count}종목/{len(starts)}봉({recovered}){partial} · 최종 봉 {max(starts):%H:%M}"
            " · 관측 전용, 호가·모의체결 근거 아님")


def _naver_index_value(payload: object, symbol: str, now: datetime) -> str | None:
    if not isinstance(payload, dict) or payload.get("itemCode") != symbol:
        return None
    at = _stamp(payload.get("localTradedAt"))
    if (at is None or at.date() != now.date()
            or not timedelta(0) <= now - at <= timedelta(minutes=8)):
        return None
    try:
        price = float(str(payload.get("closePrice")).replace(",", ""))
        ratio = float(str(payload.get("fluctuationsRatio")).replace(",", ""))
    except (ValueError, OverflowError):
        return None
    if not 0 < price < 100_000 or not -100 <= ratio <= 100:
        return None
    phase = "종가 관측" if payload.get("marketStatus") == "CLOSE" else "장중 관측"
    return f"- {symbol} {price:,.2f}p ({ratio:+.2f}%) · {phase} {at:%H:%M}"


def _naver_aggregate_flow_value(payload: object, now: datetime) -> str | None:
    if not isinstance(payload, dict) or payload.get("isSuccess") is not True:
        return None
    result = payload.get("result")
    day = now.strftime("%Y%m%d")
    if not isinstance(result, dict) or result.get("fromDate") != day or result.get("toDate") != day:
        return None
    rows = result.get("items")
    if not isinstance(rows, list):
        return None
    foreign = [row for row in rows if isinstance(row, dict) and row.get("investorType") == "foreigner"]
    if len(foreign) != 1:
        return None
    row = foreign[0]
    buy, sell = row.get("buyAmount"), row.get("sellAmount")
    if not all(isinstance(v, str) and v.isascii() and v.isdigit() and len(v) <= 16 for v in (buy, sell)):
        return None
    net = row.get("netBuyAmount")
    if type(net) is not int or net != int(buy) - int(sell):
        return None
    direction = "순매수" if net > 0 else "순매도" if net < 0 else "순매매"
    return (
        f"- 네이버 KRX 전체 외국인 {direction} {abs(net) / 100_000_000:,.0f}억원"
        f" · {now:%m/%d} 조회 {now:%H:%M} · 공급자 집계시각 미제공"
    )


def _naver_index_lines(now: datetime) -> list[str]:
    """Read two fixed public index endpoints. Not a Toss or paper execution path."""
    from urllib.error import URLError
    from urllib.request import HTTPRedirectHandler, Request, build_opener

    class NoRedirect(HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None

    now = now.astimezone(KST)
    opener = build_opener(NoRedirect())
    from .market_evidence import parse_naver_index, parse_naver_flow, save
    typed = []
    lines = []
    for symbol in ("KOSPI", "KOSDAQ"):
        try:
            url = f"https://m.stock.naver.com/api/index/{symbol}/basic"
            with opener.open(Request(url, headers={"Accept": "application/json"}), timeout=3) as response:
                body = response.read(16_385)
            if len(body) > 16_384:
                continue
            payload = json.loads(body)
            observed_at = datetime.now(KST)
            value = _naver_index_value(payload, symbol, observed_at) if observed_at.date() == now.date() else None
            data = parse_naver_index(payload, symbol, observed_at)
            if data:
                typed.append(data)
        except (OSError, URLError, ValueError, RecursionError):
            continue
        if value:
            lines.append(value)
    try:
        url = "https://m.stock.naver.com/front-api/market/investorTrend?tradeType=KRX&periodType=DAILY"
        with opener.open(Request(url, headers={"Accept": "application/json"}), timeout=3) as response:
            body = response.read(16_385)
        if len(body) <= 16_384:
            queried_at = datetime.now(KST)
            payload = json.loads(body)
            flow = _naver_aggregate_flow_value(payload, queried_at)
            data = parse_naver_flow(payload, queried_at)
            if data and queried_at.date() == now.date():
                typed.append(data)
            if queried_at.date() == now.date() and flow:
                lines.append(flow)
    except (OSError, URLError, ValueError, RecursionError):
        pass
    receipt_at = datetime.now(KST)
    if receipt_at.date() == now.date():
        try:
            save(Path(r"__UNCONFIGURED_MONITOR_REFERENCE__"), receipt_at, typed)
        except (OSError, ValueError) as exc:
            import logging
            logging.getLogger(__name__).warning(
                "market_evidence_save_failed type=%s rows=%d",
                type(exc).__name__, len(typed),
            )
    return ["네이버 시황 참고 · Toss와 별도", *lines] if lines else []


def sector_line(directory: Path, now: datetime, market: str, *, data_dir: Path | None = None) -> str:
    """Use only this worker cycle. A US provider date can differ from the KST date."""
    label = "- 국내 산업" if market == "KR" else "- 미국 산업"
    unknown = label + " · 현재 구간 근거 미확인"
    doc = _read_snapshot(directory / "sector-worker-latest.json")
    markets = doc.get("markets")
    row = markets.get(market) if isinstance(markets,dict) else None
    if (doc.get("schema") != 1 or doc.get("source") != "in_process_sector_worker"
            or not isinstance(row,dict) or row.get("market") != market):
        return unknown
    cycle = _stamp(row.get("cycleStartedAt"))
    started = _stamp(row.get("startedAt"))
    checked = _stamp(row.get("checkedAt"))
    if (not cycle or not started or not checked or cycle.minute % 5 or cycle.second or cycle.microsecond
            or not cycle <= started <= checked <= now < cycle + timedelta(minutes=5)
            or doc.get("cycleStartedAt") != row["cycleStartedAt"]):
        return unknown
    state = row.get("state")
    if state in ("PROVIDER_CLOSED", "CACHED", "UNAUTHORIZED", "NO_SESSION", "PARTIAL_NEW_SAVE"):
        status = {"PROVIDER_CLOSED":"장외", "CACHED":"캐시 재사용", "UNAUTHORIZED":"인증 거부",
                  "NO_SESSION":"유효 세션 없음", "PARTIAL_NEW_SAVE":"순위 일부 저장"}[state]
        return f"{label} · {status} · {checked:%H:%M}"
    session = row.get("session")
    rows = row.get("rankings")
    try:
        build=(data_dir.parents[1]/"web"/".next"/"BUILD_ID").read_text(encoding="ascii").strip() if data_dir else None
    except (OSError,UnicodeError):
        build=None
    if build is None and data_dir==Path(r"__UNCONFIGURED_SECTOR_ROOT__"):return unknown
    expected=10 if build=="A23sWkIrxUMfxWShDDdew" else 12 if build else row.get("expectedRankings")
    if expected not in (10,12):return unknown

    if (not isinstance(session,dict) or not isinstance(rows,list) or len(rows)!=expected
            or row.get("newRankings")!=expected or row.get("expectedRankings")!=expected
            or row.get("rankingsState")!="VERIFIED_SAVED"
            or state not in ("VERIFIED_SAVED","RANKINGS_SAVED_DETAIL_PARTIAL")
            or (state=="VERIFIED_SAVED" and row.get("issues")!=[])
            or type(session.get("start")) is not int or type(session.get("end")) is not int
            or not session["start"] <= started.timestamp()*1000 <= checked.timestamp()*1000 < session["end"]):
        return unknown
    day = session.get("tradingDate")
    try:
        if date.fromisoformat(day).isoformat()!=day or (market=="KR" and day!=now.date().isoformat()):
            return unknown
    except (ValueError,TypeError):
        return unknown
    bucket = cycle.astimezone(ZoneInfo("UTC")).isoformat(timespec="milliseconds").replace("+00:00","Z").replace(":","-")
    remaining = {(period,kind) for period in ("1d","1w","1mo","3mo","6mo","1y") if expected==12 or period!="6mo"
                 for kind in ("TOP_GAINERS","MARKET_TRADING_AMOUNT")}
    leaders = []
    for item in rows:
        if not isinstance(item,dict) or not isinstance(item.get("duration"),str) or not isinstance(item.get("kind"),str):
            return unknown
        pair = period,kind = item["duration"],item["kind"]
        fetched = _stamp(item.get("fetchedAt"))
        relative = f"history/{market}/{day}/{bucket}/{market}-{period}-{kind}.json"
        if (pair not in remaining or item.get("newThisRun") is not True or item.get("tradingDate") != day
                or type(item.get("rows")) is not int or not 0<=item["rows"]<=100
                or (item["rows"]==0 and item.get("emptyConfirmed") is not True)
                or not fetched or not started<=fetched<=checked or not isinstance(item.get("file"),str)
                or item["file"].replace("\\","/") != relative):
            return unknown
        remaining.remove(pair)
        if period=="1d" and data_dir:
            snapshot = _read_snapshot(data_dir / relative)
            data = snapshot.get("data")
            ranking = data.get("rankings") if isinstance(data,dict) else None
            if (snapshot.get("tradingDate")==day and snapshot.get("fetchedAt")==item["fetchedAt"]
                    and isinstance(ranking,list) and len(ranking)==item["rows"]):
                first = [r.get("name") for r in ranking if isinstance(r,dict) and r.get("rank")==1]
                if len(first)==1 and isinstance(first[0],str) and re.fullmatch(r"[가-힣a-zA-Z0-9 &·/().-]{1,36}",first[0]):
                    leaders.append(("등락률 " if kind=="TOP_GAINERS" else "거래대금 ") + first[0])
    detail = " · 상세 미완료" if state=="RANKINGS_SAVED_DETAIL_PARTIAL" else ""
    empty_count=sum(item.get("rows")==0 and item.get("emptyConfirmed") is True for item in rows)
    if empty_count:detail+=f" · 공급자 빈 응답 {empty_count}건"
    source = " · 1일 1위 " + " / ".join(leaders) if leaders else ""
    return f"{label} · 거래일 {day} · 신규 {expected}/{expected}{detail}{source} · {checked:%H:%M} KST"


def _fsc_lag2_line(now: datetime) -> str:
    unknown = "- FSC 지연 연구: 오늘 자료 미확인"
    if not _ming_host() or not os.environ.get("LOCALAPPDATA"):
        return unknown
    day = now.astimezone(KST).date()
    directory = (Path(os.environ["LOCALAPPDATA"]) / "StockMonitor" / "research-ab"
                 / "fsc-lag2" / "v1" / "status")
    path = directory / f"{day.isoformat()}.json"
    pin = path.with_suffix(".sha256")
    try:
        raw = path.read_bytes()
        if len(raw) > MAX_SNAPSHOT_BYTES or pin.read_text(encoding="ascii").strip() != hashlib.sha256(raw).hexdigest():
            return unknown
        doc = json.loads(raw.decode("utf-8"))
    except (OSError, UnicodeError, ValueError, RecursionError):
        return unknown
    checked = _stamp(doc.get("checkedAt")) if isinstance(doc, dict) else None
    if (not isinstance(doc, dict) or type(doc.get("schemaVersion")) is not int or doc["schemaVersion"] != 1
            or doc.get("kind") != "FSC_LAG2_RESEARCH" or doc.get("host") != "UNCONFIGURED_OPERATOR"
            or doc.get("session") != day.isoformat() or checked is None
            or not timedelta(0) <= now.astimezone(KST) - checked <= FRESH
            or checked.date() != day or doc.get("paperOnly") is not True
            or doc.get("realOrders") is not False or doc.get("formalLedgerModified") is not False
            or doc.get("cohort") != "fsc-lag2-v1"
            or not isinstance(doc.get("runId"), str)
            or not re.fullmatch(r"[0-9a-f]{32}", doc["runId"])):
        return unknown
    target, basis, archive, arms = doc.get("targetDate"), doc.get("basisDate"), doc.get("archive"), doc.get("arms")
    try:
        if (date.fromisoformat(target).isoformat() != target or date.fromisoformat(basis).isoformat() != basis
                or target != doc["session"] or basis >= target or not isinstance(archive, dict) or not isinstance(arms, dict)
                or set(arms) != {"A", "B"}):
            return unknown
    except (TypeError, ValueError):
        return unknown
    counts = []
    for market in ("KOSPI", "KOSDAQ"):
        count = archive.get(market)
        known = _stamp(archive.get("knownAt"))
        if type(count) is not int or not 0 <= count <= 21 or count and (known is None or known > checked):
            return unknown
        counts.append(f"{market} {count}/21")
    if type(archive.get("listed")) is not bool:
        return unknown
    states = {"INPUT_MISSING", "RESEARCH_READY", "ELIGIBILITY_UNKNOWN", "NOT_SCHEDULED",
              "NO_SIGNAL", "NO_CAPACITY", "FROZEN", "MISSED_CUTOFF", "ERROR", "ACCOUNT_HOLD"}
    eligibility = {"UNKNOWN", "CLEAR", "BLOCKED", "NOT_APPLICABLE"}
    settlements = {"NOT_FROZEN", "PENDING", "PARTIAL", "RECONCILED", "DIFFERENCE"}
    rendered, last_rows, unresolved_rows = [], [], []
    slots = {"A": 2, "B": 4}
    for arm in ("A", "B"):
        item = arms[arm]
        if (not isinstance(item, dict) or not isinstance(item.get("state"), str) or item["state"] not in states
                or not isinstance(item.get("eligibility"), str) or item["eligibility"] not in eligibility
                or not isinstance(item.get("settlement"), str) or item["settlement"] not in settlements
                or (item.get("pending") is not None
                    and (type(item["pending"]) is not int or not 0 <= item["pending"] <= 1_000_000))):
            return unknown
        for key in ("candidates", "orders", "fills"):
            value = item.get(key)
            if value is not None and (type(value) is not int or not 0 <= value <= 1_000_000):
                return unknown
        if (item["state"] in {"FROZEN", "NO_SIGNAL", "NO_CAPACITY"} and item["eligibility"] != "CLEAR"
                or item["state"] == "NOT_SCHEDULED" and item["eligibility"] != "NOT_APPLICABLE"
                or item["state"] == "FROZEN" and (type(item["orders"]) is not int or item["orders"] <= 0)
                or item["settlement"] == "RECONCILED" and (item["state"] != "FROZEN"
                    or item["eligibility"] != "CLEAR" or item["fills"] is None)
                or item["settlement"] == "NOT_FROZEN" and item["fills"] is not None):
            return unknown
        state = {"INPUT_MISSING": "입력부족", "RESEARCH_READY": "가격순위준비",
                 "ELIGIBILITY_UNKNOWN": "자격미확인", "NOT_SCHEDULED": "주간비대상",
                 "NO_SIGNAL": "무신호", "NO_CAPACITY": "슬롯부족", "FROZEN": "동결",
                 "MISSED_CUTOFF": "기한초과", "ERROR": "오류", "ACCOUNT_HOLD": "계정보류"}[item["state"]]
        eligible = {"UNKNOWN": "자격미확인", "CLEAR": "적격", "BLOCKED": "제외", "NOT_APPLICABLE": "비대상"}[item["eligibility"]]
        if item.get("issues") == ["KIND_RETRY_INCOMPLETE"]:
            state = "재검사중단"
        settle_label = {"NOT_FROZEN": "미동결", "PENDING": "대사대기", "PARTIAL": "부분대사",
                        "RECONCILED": "대사확인", "DIFFERENCE": "잔고차이"}[item["settlement"]]
        count = lambda key: "?" if item.get(key) is None else str(item[key])
        holding = ""
        if item.get("holdingState") == "EXIT_FROZEN":
            exits = item.get("exitOrders")
            if type(exits) is not int or type(item.get("orders")) is not int or not 0 < exits <= item["orders"] <= slots[arm]:
                return unknown
            holding = f" 청산예약{exits}"
        rendered.append(f"{arm} {state}/{eligible} 후보{count('candidates')} 예약{count('orders')}{holding} "
                        f"대기{count('pending')} 체결{count('fills')} {settle_label}")
        previous, unresolved = item.get("lastSettlement"), item.get("unresolved")
        if previous is not None:
            try:
                if not isinstance(previous, dict):
                    return unknown
                prior_day, settled_at = previous.get("target"), _stamp(previous.get("at"))
                if (not isinstance(previous, dict) or date.fromisoformat(prior_day).isoformat() != prior_day
                        or not prior_day < target or settled_at is None or settled_at > checked
                        or previous.get("state") != "RECONCILED" or type(previous.get("fills")) is not int
                        or not 0 <= previous["fills"] <= slots[arm]
                        or not isinstance(previous.get("sha256"), str)
                        or not re.fullmatch(r"[0-9a-f]{64}", previous["sha256"])):
                    return unknown
            except (AttributeError, TypeError, ValueError):
                return unknown
            last_rows.append(f"{arm}{prior_day[5:].replace('-', '/')}체결{previous['fills']}")
        if unresolved is not None:
            try:
                if not isinstance(unresolved, dict):
                    return unknown
                unresolved_day = unresolved.get("target")
                reason = unresolved.get("reason")
                if (not isinstance(unresolved, dict) or date.fromisoformat(unresolved_day).isoformat() != unresolved_day
                        or not unresolved_day < target or not isinstance(unresolved.get("state"), str)
                        or unresolved["state"] not in {"PENDING", "PARTIAL", "DIFFERENCE"}
                        or not isinstance(reason, str) or not re.fullmatch(r"[A-Z0-9_]{1,64}", reason)):
                    return unknown
                if previous is not None and unresolved_day <= prior_day:
                    return unknown
            except (AttributeError, TypeError, ValueError):
                return unknown
            unresolved_state = {"PENDING": "대사대기", "PARTIAL": "부분대사", "DIFFERENCE": "잔고차이"}[unresolved["state"]]
            unresolved_rows.append(f"{arm}{unresolved_day[5:].replace('-', '/')}{unresolved_state}")
    next_day = ""
    following = doc.get("next")
    if following is not None:
        if not isinstance(following, dict):
            return unknown
        next_target, next_basis = following.get("targetDate"), following.get("basisDate")
        try:
            if (date.fromisoformat(next_target).isoformat() != next_target
                    or date.fromisoformat(next_basis).isoformat() != next_basis
                    or not target < next_target or next_basis >= next_target):
                return unknown
        except (TypeError, ValueError):
            return unknown
        next_day = f" · 다음 T {next_target[5:].replace('-', '/')}←S {next_basis[5:].replace('-', '/')}"
        if "arms" in following:
            preview, sources = following["arms"], following.get("archive")
            if not isinstance(preview, dict) or set(preview) != {"A", "B"} or not isinstance(sources, dict):
                return unknown
            labels = []
            for arm, maximum in (("A", 10), ("B", 20)):
                item = preview[arm]
                if not isinstance(item, dict) or item.get("orders") is not None or item.get("fills") is not None:
                    return unknown
                if item.get("state") == "RESEARCH_READY":
                    n = item.get("candidates")
                    markets = ("KOSPI", "KOSDAQ") if arm == "A" else ("KOSPI",)
                    known = _stamp(sources.get("knownAt"))
                    if (type(n) is not int or not 0 <= n <= maximum or sources.get("listed") is not True
                            or known is None or known > checked or any(sources.get(m) != 21 for m in markets)):
                        return unknown
                    labels.append(arm + str(n))
                else:
                    labels.append(arm + ("비대상" if arm == "B" and item.get("state") == "NOT_SCHEDULED" else "미확인"))
            next_day += " 가격후보 " + " ".join(labels)
    settlement_row = f" · 직전 {'/'.join(last_rows)}" if last_rows else " · 직전체결미확인"
    unresolved_row = f" · 미대사 {'/'.join(unresolved_rows)}" if unresolved_rows else ""
    return (f"- FSC 지연 연구 T{target[5:].replace('-', '/')}←S{basis[5:].replace('-', '/')} · K{counts[0][6:]} D{counts[1][7:]} "
            f"· {' | '.join(rendered)}{settlement_row}{unresolved_row}{next_day} · {checked:%H:%M}")


def scheduled_section(*, now: datetime, preview: bool) -> list[str]:
    if not _ming_host():
        return []
    directory = _monitor_directory()
    sectors = [sector_line(directory,now,market,data_dir=Path.home()/"Codex"/"02.Stock_Moniter"/"data"/"toss-sectors")
               for market in ("KR","US")]
    if os.environ.get("STOCK_MONITOR_PAPER_BRIEFING_ENABLED") != "1":
        return [TITLE, MISSING, *sectors]
    fsc = _fsc_lag2_line(now)
    naver_observation = _naver_minute_observation_line(now)
    appendix = [*sectors, fsc] + ([naver_observation] if naver_observation else [])
    try:
        if not preview:
            executable = directory / "KrReportPaperSnapshot.exe"
            if not _approved_sidecar(executable):
                return [TITLE, MISSING, *appendix]
            refresh = subprocess.run(
                [str(executable)], cwd=directory, shell=False,
                startupinfo=None, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                timeout=8, check=False,
            )
            if refresh.returncode != 0:
                return [TITLE, MISSING, *appendix]
        lines = format_section(directory / "paper-report-latest.json", now=now)
        lines.extend(appendix)
        # Same scheduled brief, public market indices only; dry preview stays offline.
        return ([*_naver_index_lines(now), "", *lines] if not preview else lines)
    except (OSError, subprocess.SubprocessError, ValueError):
        return [TITLE, MISSING, *appendix]


def message_units(text: str) -> int:
    return len(text.encode("utf-16-le")) // 2


def _fit_body(message: str, budget: int) -> str:
    if message_units(message) <= budget:
        return message
    marker = " …(부가 내용 생략)"
    if budget <= message_units(marker):
        raise ValueError("required briefing section exceeds message budget")
    head = message.encode("utf-16-le")[:2 * (budget - message_units(marker))].decode("utf-16-le", errors="ignore")
    # Avoid sending a truncated reference link or a partial figure when a complete line fits.
    if "\n" in head:
        head = head.rsplit("\n", 1)[0]
    return head.rstrip() + marker


def append_section(message: str, lines: list[str]) -> str:
    """Reserve the five operator rows before fitting optional text into one Telegram message."""
    title = next((line for line in lines if line.startswith(TITLE)), None)
    if title is None:
        combined = message + ("\n\n" + "\n".join(lines) if lines else "")
        return combined if message_units(combined) <= MAX_MESSAGE_UNITS else _fit_body(message, MAX_MESSAGE_UNITS)
    core = [title]
    prefixes = tuple(f"- {label}:" for _, label in ROWS)
    for prefix in prefixes:
        matches = [line for line in lines if line.startswith(prefix)]
        core.append(matches[0] if len(matches) == 1 else f"{prefix} 운영 증거 미확인")
    summary_prefixes = ("- 국내 산업 ", "- 미국 산업 ", "- 후보 뉴스 ", "- FSC 지연 연구",
                        "- 네이버 V2 보완분봉 ")
    for prefix in summary_prefixes:
        line = next((line for line in lines if line.startswith(prefix)), "")
        if line and message_units(line) <= (384 if prefix in ("- FSC 지연 연구", "- 네이버 V2 보완분봉 ") else 256):
            core.append(line)
    fixed = "\n\n" + "\n".join(core)
    result = _fit_body(message, MAX_MESSAGE_UNITS - message_units(fixed)) + fixed
    for line in lines:
        if not line or line == MISSING or line.startswith((TITLE, *prefixes, *summary_prefixes)):
            continue
        if message_units(result) + 1 + message_units(line) <= MAX_MESSAGE_UNITS:
            result += "\n" + line
    return result

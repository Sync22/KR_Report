from __future__ import annotations

import logging
import re
import time
from dataclasses import dataclass
from datetime import date, datetime
from hashlib import sha256
from html import unescape
from html.parser import HTMLParser
from urllib import error, parse, request


KIND_MARKET_ACTION_SEARCH_URL = "https://kind.krx.co.kr/disclosure/details.do"
KIND_MARKET_ACTION_CATEGORY = "0347"
KIND_MARKET_ACTION_MAX_RESPONSE_BYTES = 1_048_576
KIND_MARKET_ACTION_PAGE_SIZE = 15
KIND_MARKET_ACTION_MAX_PAGES = 20
_ACCEPTANCE_NUMBER_PATTERN = re.compile(r"openDisclsViewer\('(?P<number>\d{14})'")
_EXPLICIT_EMPTY_PATTERN = re.compile(r"검색\s*결과가\s*없습니다")


@dataclass(frozen=True)
class KrxKindMarketAction:
    acceptance_number: str
    published_at: datetime
    title: str
    submitter: str | None


@dataclass(frozen=True)
class KrxKindMarketActionPageReceipt:
    notices: tuple[KrxKindMarketAction, ...]
    page_index: int
    raw_row_count: int
    parsed_count: int
    rejected_row_count: int
    response_sha256: str
    coverage_status: str
    explicit_empty: bool


@dataclass(frozen=True)
class KrxKindMarketActionReceipt:
    notices: tuple[KrxKindMarketAction, ...]
    page_index: int
    requested_page_size: int
    raw_row_count: int
    parsed_count: int
    rejected_row_count: int
    total_count: int | None
    response_sha256: str
    coverage_status: str
    pages_fetched: int = 1
    pages: tuple[KrxKindMarketActionPageReceipt, ...] = ()
    termination_reason: str | None = None


class _KrxKindMarketActionParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.notices: list[KrxKindMarketAction] = []
        self._cells: list[str] = []
        self._cell_parts: list[str] | None = None
        self._acceptance_number: str | None = None
        self._in_row = False
        self.raw_row_count = 0
        self.rejected_row_count = 0
        self.text_parts: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "tr":
            self._in_row = True
            self._cells = []
            self._acceptance_number = None
        elif self._in_row and tag == "td":
            self._cell_parts = []
        elif self._in_row and tag == "a":
            onclick = dict(attrs).get("onclick") or ""
            match = _ACCEPTANCE_NUMBER_PATTERN.search(onclick)
            if match:
                self._acceptance_number = match.group("number")

    def handle_data(self, data: str) -> None:
        if data.strip():
            self.text_parts.append(data)
        if self._cell_parts is not None:
            self._cell_parts.append(data)

    def handle_endtag(self, tag: str) -> None:
        if tag == "td" and self._cell_parts is not None:
            self._cells.append(_normalize_text("".join(self._cell_parts)))
            self._cell_parts = None
        elif tag == "tr" and self._in_row:
            self._append_current_row()
            self._in_row = False

    def _append_current_row(self) -> None:
        if not self._cells:
            return
        self.raw_row_count += 1
        if not self._acceptance_number or len(self._cells) < 5:
            self.rejected_row_count += 1
            return
        try:
            published_at = datetime.strptime(self._cells[1], "%Y-%m-%d %H:%M")
        except ValueError:
            self.rejected_row_count += 1
            return
        title = self._cells[3]
        if not title:
            self.rejected_row_count += 1
            return
        self.notices.append(
            KrxKindMarketAction(
                acceptance_number=self._acceptance_number,
                published_at=published_at,
                title=title,
                submitter=self._cells[4] or None,
            )
        )


def fetch_krx_kind_market_actions(
    target_date: date,
    *,
    timeout_seconds: float = 15,
) -> list[KrxKindMarketAction]:
    result = fetch_krx_kind_market_actions_with_receipt(target_date, timeout_seconds=timeout_seconds)
    if not result.notices and result.coverage_status != "confirmed_empty":
        raise RuntimeError(
            "Failed to verify KRX KIND market-action page: "
            f"coverage={result.coverage_status}; raw_rows={result.raw_row_count}; "
            f"parsed={result.parsed_count}; rejected={result.rejected_row_count}; "
            f"response_sha256={result.response_sha256}"
        )
    if result.coverage_status not in {"complete", "confirmed_empty"}:
        logging.getLogger(__name__).warning(
            "KRX KIND market-action page coverage is %s (rows=%d parsed=%d rejected=%d sha256=%s).",
            result.coverage_status,
            result.raw_row_count,
            result.parsed_count,
            result.rejected_row_count,
            result.response_sha256,
        )
    return list(result.notices)


def fetch_krx_kind_market_actions_with_receipt(
    target_date: date,
    *,
    timeout_seconds: float = 15,
    max_pages: int = KIND_MARKET_ACTION_MAX_PAGES,
) -> KrxKindMarketActionReceipt:
    if timeout_seconds <= 0:
        raise ValueError("timeout_seconds must be positive")
    if not 1 <= max_pages <= KIND_MARKET_ACTION_MAX_PAGES:
        raise ValueError(f"max_pages must be between 1 and {KIND_MARKET_ACTION_MAX_PAGES}")
    started_at = time.monotonic()
    pages: list[KrxKindMarketActionPageReceipt] = []
    notices: list[KrxKindMarketAction] = []
    seen_acceptance_numbers: set[str] = set()
    for page_index in range(1, max_pages + 1):
        remaining_seconds = timeout_seconds - (time.monotonic() - started_at)
        if remaining_seconds <= 0:
            return _aggregate_krx_kind_market_action_pages(
                pages, notices, coverage_status="partial" if notices else "failed", termination_reason="time_budget_exhausted",
            )
        page_timeout = timeout_seconds if page_index == 1 else remaining_seconds
        try:
            page = _fetch_krx_kind_market_action_page(
                target_date,
                page_index=page_index,
                timeout_seconds=page_timeout,
            )
        except (RuntimeError, error.URLError, TimeoutError, OSError):
            return _aggregate_krx_kind_market_action_pages(
                pages, notices, coverage_status="partial" if notices else "failed", termination_reason="request_failed",
            )
        pages.append(page)
        if page.coverage_status == "confirmed_empty":
            return _aggregate_krx_kind_market_action_pages(
                pages,
                notices,
                coverage_status="complete" if notices else "confirmed_empty",
                termination_reason="explicit_empty_page",
            )
        duplicate_found = False
        for notice in page.notices:
            if notice.acceptance_number in seen_acceptance_numbers:
                duplicate_found = True
                continue
            seen_acceptance_numbers.add(notice.acceptance_number)
            notices.append(notice)
        if duplicate_found:
            return _aggregate_krx_kind_market_action_pages(
                pages, notices, coverage_status="partial", termination_reason="duplicate_across_pages",
            )
        if page.coverage_status != "unverified":
            return _aggregate_krx_kind_market_action_pages(
                pages,
                notices,
                coverage_status="partial" if notices or page.coverage_status == "partial" else "failed",
                termination_reason="page_parse_incomplete",
            )
    return _aggregate_krx_kind_market_action_pages(
        pages, notices, coverage_status="partial" if notices else "failed", termination_reason="page_limit_reached",
    )


def _fetch_krx_kind_market_action_page(
    target_date: date,
    *,
    page_index: int,
    timeout_seconds: float,
) -> KrxKindMarketActionPageReceipt:
    form = {
            "method": "searchDetailsSub",
            "currentPageSize": str(KIND_MARKET_ACTION_PAGE_SIZE),
            "pageIndex": str(page_index),
            "orderMode": "1",
            "orderStat": "D",
            "forward": "details_sub",
            "disclosureType01": "",
            "disclosureType02": f"{KIND_MARKET_ACTION_CATEGORY}|",
            "disclosureType03": "",
            "disclosureType04": "",
            "disclosureType05": "",
            "disclosureType06": "",
            "disclosureType07": "",
            "disclosureType08": "",
            "disclosureType09": "",
            "disclosureType10": "",
            "disclosureType11": "",
            "disclosureType13": "",
            "disclosureType14": "",
            "disclosureType20": "",
            "pDisclosureType01": "",
            "pDisclosureType02": f"{KIND_MARKET_ACTION_CATEGORY}|",
            "pDisclosureType03": "",
            "pDisclosureType04": "",
            "pDisclosureType05": "",
            "pDisclosureType06": "",
            "pDisclosureType07": "",
            "pDisclosureType08": "",
            "pDisclosureType09": "",
            "pDisclosureType10": "",
            "pDisclosureType11": "",
            "pDisclosureType13": "",
            "pDisclosureType14": "",
            "pDisclosureType20": "",
            "searchCodeType": "",
            "repIsuSrtCd": "",
            "allRepIsuSrtCd": "",
            "oldSearchCorpName": "",
            "disclosureType": "",
            "disTypevalue": "",
            "reportNm": "",
            "reportCd": "",
            "searchCorpName": "",
            "business": "",
            "marketType": "",
            "settlementMonth": "",
            "securities": "",
            "submitOblgNm": "",
            "enterprise": "",
            "fromDate": target_date.isoformat(),
            "toDate": target_date.isoformat(),
            "reportNmTemp": "",
            "reportNmPop": "",
            "bfrDsclsType": "on",
            "disclosureTypeArr02": KIND_MARKET_ACTION_CATEGORY,
        }
    encoded = parse.urlencode(form).encode("ascii")
    http_request = request.Request(
        KIND_MARKET_ACTION_SEARCH_URL,
        data=encoded,
        headers={
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "Referer": "https://kind.krx.co.kr/disclosure/details.do?method=searchDetailsMain",
            "User-Agent": "stock-monitor/0.1",
            "X-Requested-With": "XMLHttpRequest",
        },
        method="POST",
    )
    try:
        with request.urlopen(http_request, timeout=timeout_seconds) as response:
            payload = response.read(KIND_MARKET_ACTION_MAX_RESPONSE_BYTES + 1)
    except (error.URLError, TimeoutError, OSError) as exc:
        raise RuntimeError(f"Failed to fetch KRX KIND market actions: {exc}") from exc
    if len(payload) > KIND_MARKET_ACTION_MAX_RESPONSE_BYTES:
        raise RuntimeError("Failed to fetch KRX KIND market actions: response too large.")
    receipt = inspect_krx_kind_market_actions(
        payload.decode("utf-8", errors="replace"),
        page_index=page_index,
        requested_page_size=KIND_MARKET_ACTION_PAGE_SIZE,
    )
    return KrxKindMarketActionPageReceipt(
        notices=tuple(receipt.notices),
        page_index=receipt.page_index,
        raw_row_count=receipt.raw_row_count,
        parsed_count=receipt.parsed_count,
        rejected_row_count=receipt.rejected_row_count,
        response_sha256=receipt.response_sha256,
        coverage_status=receipt.coverage_status,
        explicit_empty=receipt.coverage_status == "confirmed_empty",
    )


def _aggregate_krx_kind_market_action_pages(
    pages: list[KrxKindMarketActionPageReceipt],
    notices: list[KrxKindMarketAction],
    *,
    coverage_status: str,
    termination_reason: str,
) -> KrxKindMarketActionReceipt:
    digests = "\n".join(f"{page.page_index}:{page.response_sha256}" for page in pages)
    return KrxKindMarketActionReceipt(
        notices=tuple(notices),
        page_index=pages[-1].page_index if pages else 0,
        requested_page_size=KIND_MARKET_ACTION_PAGE_SIZE,
        raw_row_count=sum(page.raw_row_count for page in pages),
        parsed_count=sum(page.parsed_count for page in pages),
        rejected_row_count=sum(page.rejected_row_count for page in pages),
        total_count=None,
        response_sha256=sha256(digests.encode("ascii")).hexdigest() if digests else "",
        coverage_status=coverage_status,
        pages_fetched=len(pages),
        pages=tuple(pages),
        termination_reason=termination_reason,
    )


def parse_krx_kind_market_actions(payload: str) -> list[KrxKindMarketAction]:
    return list(inspect_krx_kind_market_actions(payload).notices)


def inspect_krx_kind_market_actions(
    payload: str,
    *,
    page_index: int = 1,
    requested_page_size: int = KIND_MARKET_ACTION_PAGE_SIZE,
) -> KrxKindMarketActionReceipt:
    parser = _KrxKindMarketActionParser()
    parser.feed(payload)
    parser.close()
    explicit_empty = bool(_EXPLICIT_EMPTY_PATTERN.search(" ".join(parser.text_parts)))
    if parser.rejected_row_count:
        coverage_status = "partial"
    elif explicit_empty and not parser.raw_row_count:
        coverage_status = "confirmed_empty"
    elif parser.notices:
        coverage_status = "unverified"
    elif parser.raw_row_count:
        coverage_status = "partial"
    else:
        coverage_status = "failed"
    digest = sha256(payload.encode("utf-8")).hexdigest()
    page = KrxKindMarketActionPageReceipt(
        notices=tuple(parser.notices),
        page_index=page_index,
        raw_row_count=parser.raw_row_count,
        parsed_count=len(parser.notices),
        rejected_row_count=parser.rejected_row_count,
        response_sha256=digest,
        coverage_status=coverage_status,
        explicit_empty=coverage_status == "confirmed_empty",
    )
    return KrxKindMarketActionReceipt(
        notices=tuple(parser.notices),
        page_index=page_index,
        requested_page_size=requested_page_size,
        raw_row_count=parser.raw_row_count,
        parsed_count=len(parser.notices),
        rejected_row_count=parser.rejected_row_count,
        total_count=None,
        response_sha256=digest,
        coverage_status=coverage_status,
        pages_fetched=1,
        pages=(page,),
        termination_reason="explicit_empty_page" if coverage_status == "confirmed_empty" else None,
    )


def _normalize_text(value: str) -> str:
    return " ".join(unescape(value).split())

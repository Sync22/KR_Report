"""Official, pre-open KIND checks for today's paper candidate pools."""

from __future__ import annotations

from datetime import date, datetime, timedelta
from email.utils import parsedate_to_datetime
from hashlib import sha256
from html.parser import HTMLParser
import re
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from stock_monitor.paper_ledger import KST

_KIND = "https://kind.krx.co.kr"
_HALTS = "/investwarn/tradinghaltissue.do"
_DISCLOSURES = "/disclosure/details.do"
_VIEWER = _KIND + "/common/disclsviewer.do?method=search&acptno="
_PAGE_SIZE = 100
_MAX_PAGES = 8
_MAX_REQUESTS = 30
_MAX_RESPONSE = 2_000_000
_COUNT = re.compile(r"전체\s*<em>([\d,]+)</em>건\s*:\s*<strong>(\d+)</strong>/(\d+)")
_SNAPSHOT_DAY = re.compile(r"(\d{4})년\s*(\d{1,2})월\s*(\d{1,2})일\s*현재")
_ID = re.compile(r"openDisclsViewer\('(\d{14})',''\)")
_ISSUER = re.compile(r"companysummary_open\('([0-9A-Z]{5,6})'\)")
_MARKETS = {"유가증권": "KOSPI", "코스닥": "KOSDAQ", "코넥스": "KONEX"}
_EMPTY = "조회된 결과값이 없습니다."
_LABELLED_DATE = re.compile(
    r"(?:권리락일|배당락일|상장일|변경상장일|적용일|거래정지일|거래재개일|정지해제일)"
    r"\s*[:：]?\s*(\d{4})[./-](\d{1,2})[./-](\d{1,2})"
)
_EVENT = re.compile(r"권리락|배당락|기준가격|병합|분할|매매거래|거래정지|거래재개|변경상장")
_DISCLOSURE_GROUPS = ("01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "13", "14", "20")


class _Rows(HTMLParser):
    """Keep only texts and source identifiers in KIND's result table."""

    def __init__(self):
        super().__init__()
        self.rows = []
        self.in_body = False
        self.row = None
        self.cell = None

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "tbody":
            self.in_body = True
        if not self.in_body:
            return
        if tag == "tr":
            self.row = []
        if self.row is None:
            return
        if tag == "td":
            self.cell = {"text": "", "alts": [], "links": []}
        if self.cell is None:
            return
        if tag == "img" and attrs.get("alt") in _MARKETS:
            self.cell["alts"].append(attrs["alt"])
        if tag == "a" and "onclick" in attrs:
            self.cell["links"].append(attrs["onclick"])

    def handle_data(self, data):
        if self.cell is not None:
            self.cell["text"] += data

    def handle_endtag(self, tag):
        if tag == "td" and self.cell is not None:
            self.cell["text"] = " ".join(self.cell["text"].split())
            self.row.append(self.cell)
            self.cell = None
        if tag == "tr" and self.row is not None:
            self.rows.append(self.row)
            self.row = None
        if tag == "tbody":
            self.in_body = False


def _disclosure_params(first: str, day: str, *, listing: bool) -> dict:
    groups = {prefix + code: "" for prefix in ("disclosureType", "pDisclosureType")
              for code in _DISCLOSURE_GROUPS}
    return {
        **groups, **dict.fromkeys((
            "orderMode", "orderStat", "searchCodeType", "repIsuSrtCd", "allRepIsuSrtCd",
            "oldSearchCorpName", "disclosureType", "disTypevalue", "reportCd", "searchCorpName",
            "business", "settlementMonth", "securities", "submitOblgNm", "enterprise",
        ), ""),
        "method": "searchDetailsSub", "forward": "details_sub", "marketType": "",
        "fromDate": first, "toDate": day,
        "disclosureType01": "" if listing else "0126|",
        "disclosureType02": "0321|" if listing else "0303|0311|0357|0345|0344|0346|",
        "reportNm": "변경상장" if listing else "",
    }


def _request(path: str, params: dict | None) -> tuple[bytes, datetime]:
    url = _KIND + path
    request = Request(url, data=urlencode(params).encode("ascii") if params is not None else None, headers={
        "User-Agent": "Mozilla/5.0", "Referer": url, "X-Requested-With": "XMLHttpRequest",
        "Cache-Control": "no-cache",
    })
    with urlopen(request, timeout=8) as response:
        if response.status != 200 or response.geturl() != url or response.headers.get("Age") not in (None, "0"):
            raise ValueError("UNVERIFIED_RESPONSE")
        try:
            watermark = parsedate_to_datetime(response.headers["Date"])
        except (TypeError, ValueError) as exc:
            raise ValueError("MISSING_WATERMARK") from exc
        if watermark.utcoffset() is None:
            raise ValueError("MISSING_WATERMARK")
        return response.read(_MAX_RESPONSE + 1), watermark.astimezone(KST)


def _market(cell: dict, submitter: str = "") -> str:
    markets = {_MARKETS[alt] for alt in cell["alts"]}
    markets.update(value for name, value in _MARKETS.items() if submitter.startswith(name + "시장본부"))
    if len(markets) > 1:
        raise ValueError("AMBIGUOUS_MARKET")
    return next(iter(markets), "")


def _notice(cells: list[dict], first: str, day: str, watermark: datetime) -> dict:
    if len(cells) != 6:
        raise ValueError("UNRECOGNIZED_NOTICE_ROW")
    published = datetime.strptime(cells[1]["text"], "%Y-%m-%d %H:%M").replace(tzinfo=KST)
    ids = _ID.findall(" ".join(cells[3]["links"]))
    issuers = _ISSUER.findall(" ".join(cells[2]["links"]))
    title = cells[3]["text"]
    if (not first <= published.date().isoformat() <= day or published > watermark
            or len(ids) != 1 or ids[0][:8] != published.strftime("%Y%m%d")
            or len(issuers) > 1 or not title):
        raise ValueError("UNVERIFIED_NOTICE_ROW")
    return {
        "receipt": ids[0], "published_at": published.isoformat(), "issuer": issuers[0] if issuers else "",
        "name": cells[2]["text"], "market": _market(cells[2], cells[4]["text"]), "title": title,
    }


def _page(path: str, params: dict, page: int, first: str, day: str, cutoff: datetime, clock, request):
    started = clock().astimezone(KST)
    if started >= cutoff:
        raise ValueError("PREOPEN_CUTOFF")
    raw, watermark = request(path, params | {"pageIndex": str(page), "currentPageSize": str(_PAGE_SIZE)})
    received = clock().astimezone(KST)
    if (received >= cutoff or watermark.utcoffset() is None or watermark.astimezone(KST).date().isoformat() != day
            or not started - timedelta(seconds=10) <= watermark <= received + timedelta(seconds=10) or len(raw) > _MAX_RESPONSE):
        raise ValueError("WRONG_DAY_OR_STALE_WATERMARK")
    as_of = min(watermark, received)
    markup = raw.decode("utf-8")
    counts = _COUNT.findall(markup)
    if len(counts) != 1:
        raise ValueError("MISSING_RESULT_COUNT")
    total, index, pages = (int(value.replace(",", "")) for value in counts[0])
    if index != page or pages != max(1, (total + _PAGE_SIZE - 1) // _PAGE_SIZE) or pages > _MAX_PAGES:
        raise ValueError("INCOMPLETE_PAGINATION")
    if path == _HALTS:
        stamps = _SNAPSHOT_DAY.findall(markup)
        if len(stamps) != 1 or date(*(int(value) for value in stamps[0])).isoformat() != day:
            raise ValueError("WRONG_HALT_SNAPSHOT_DAY")
    parser = _Rows()
    parser.feed(markup)
    parsed = parser.rows
    if total == 0:
        if len(parsed) != 1 or len(parsed[0]) != 1 or parsed[0][0]["text"] != _EMPTY:
            raise ValueError("UNVERIFIED_EMPTY_RESULT")
        parsed = []
    offset = (page - 1) * _PAGE_SIZE
    if len(parsed) != min(_PAGE_SIZE, total - offset):
        raise ValueError("INCOMPLETE_PAGE")
    rows = []
    for position, cells in enumerate(parsed, start=offset):
        if not cells or cells[0]["text"].replace(",", "") != str(total - position):
            raise ValueError("UNEXPECTED_ROW_NUMBER")
        if path == _HALTS:
            if len(cells) != 3 or not cells[1]["text"] or not _market(cells[1]):
                raise ValueError("UNRECOGNIZED_HALT_ROW")
            row = {"market": _market(cells[1]), "name": cells[1]["text"], "reason": cells[2]["text"]}
        else:
            row = _notice(cells, first, day, as_of)
        rows.append(row)
    proof = {"page": page, "count": len(rows), "sha256": sha256(raw).hexdigest(),
             "watermark": as_of.isoformat(), "server_date": watermark.isoformat(),
             "received_at": received.isoformat()}
    return total, pages, rows, proof


def _query(path: str, params: dict, first: str, day: str, cutoff: datetime, clock, request) -> tuple[dict, list]:
    summary = {"url": _KIND + path, "query": {k: v for k, v in params.items() if v}, "pages": []}
    rows = []
    try:
        total, page_count, first_rows, proof = _page(path, params, 1, first, day, cutoff, clock, request)
        summary["pages"].append(proof)
        rows.extend(first_rows)
        for page in range(2, page_count + 1):
            more_total, more_count, more, proof = _page(path, params, page, first, day, cutoff, clock, request)
            summary["pages"].append(proof)
            if (total, page_count) != (more_total, more_count):
                raise ValueError("PAGINATION_CHANGED")
            rows.extend(more)
        if page_count > 1:
            again_total, again_count, again, proof = _page(path, params, 1, first, day, cutoff, clock, request)
            summary["recheck"] = proof
            if (again_total, again_count, again) != (total, page_count, first_rows):
                raise ValueError("PAGINATION_CHANGED")
        if path != _HALTS and len({row["receipt"] for row in rows}) != total:
            raise ValueError("DUPLICATE_NOTICES")
        return summary | {
            "status": "VERIFIED_COMPLETE", "total": total,
            "as_of": summary["pages"][0]["watermark"],
        }, rows
    except (OSError, ValueError, UnicodeError) as exc:
        code = str(exc)
        reason = code if re.fullmatch(r"[A-Z][A-Z0-9_]{2,63}", code) else "SOURCE_UNAVAILABLE"
        return summary | {"status": "UNRESOLVED", "reason": reason}, []


_VIEWER_PATH = "/common/disclsviewer.do"
_DOC_OPTION = re.compile(r"<option\b[^>]*value=['\"](\d{14})\|[YN]['\"][^>]*selected", re.I)
_ATTACHMENT = re.compile(r"parent\.setPath\('[^']*','https://kind\.krx\.co\.kr(/external/[^']+)'")
_DATE_VALUES = re.compile(r"(\d{4})[./-](\d{1,2})[./-](\d{1,2})(?!\d)")


def _date_values(pattern, text: str) -> list[str]:
    try:
        return sorted({date(*(int(value) for value in parts)).isoformat() for parts in pattern.findall(text)})
    except ValueError:
        return []


def _document(row: dict, cutoff: datetime, clock, request) -> dict:
    receipt = row["receipt"]
    pages = []

    def fetch(path):
        if clock() >= cutoff:
            raise ValueError("PREOPEN_CUTOFF")
        raw, _ = request(path, None)
        if clock() >= cutoff or len(raw) > _MAX_RESPONSE:
            raise ValueError("DOCUMENT_WINDOW_UNVERIFIED")
        pages.append({"url": _KIND + path, "sha256": sha256(raw).hexdigest()})
        try:
            return raw.decode("utf-8")
        except UnicodeDecodeError:
            return raw.decode("cp949")

    try:
        viewer = fetch(_VIEWER_PATH + "?method=search&acptno=" + receipt)
        selected = _DOC_OPTION.findall(viewer)
        if len(selected) != 1:
            raise ValueError("NOTICE_DOCUMENT_UNVERIFIED")
        document = selected[0]
        locator = fetch(_VIEWER_PATH + "?method=searchContents&docNo=" + document)
        attachments = _ATTACHMENT.findall(locator)
        expected_dir = f"/external/{receipt[:4]}/{receipt[4:6]}/{receipt[6:8]}/{receipt[8:]}/{document}/"
        if len(attachments) != 1 or not re.fullmatch(re.escape(expected_dir) + r"\d{5}\.htm", attachments[0]):
            raise ValueError("NOTICE_ATTACHMENT_UNVERIFIED")
        body = fetch(attachments[0])
        fields = _Rows()
        # Exchange forms are tables, and some files omit the explicit tbody element.
        fields.feed("<tbody>" + body + "</tbody>")
        labels = re.compile(r"(?:\d+\.\s*)?(?:권리락일|배당락일|(?:주권)?변경상장일|"
                            r"변경상장예정일|상장일|적용일|매매거래정지일|매매거래재개일|정지해제일|해제일시)")
        values = []
        for cells in fields.rows:
            for label, value in zip(cells, cells[1:]):
                if labels.fullmatch(label["text"].replace(" ", "")):
                    values.extend(_date_values(_DATE_VALUES, value["text"]))
        return {"effective_days": sorted(set(values)), "artifact_pages": pages}
    except (OSError, ValueError):
        return {"effective_days": [], "artifact_pages": pages}


def _name(value: str) -> str:
    return re.sub(r"\s+", "", value).casefold()


def _decision(code: str, candidate: dict, rows: dict, sources: dict, day: str, resolve_document) -> dict:
    market, name = candidate["market"], _name(candidate["stock_name"])
    halts = [row for row in rows["active_halts"] if row["market"] == market and _name(row["name"]) == name]
    relevant = {}
    for lane in ("market_notices", "changed_listings"):
        for row in rows[lane]:
            if row["market"] and row["market"] != market:
                continue
            same_issuer = bool(row["issuer"]) and code.startswith(row["issuer"])
            same_name = _name(row["name"]) == name
            market_wide = not row["issuer"] and not row["name"] and bool(_EVENT.search(row["title"]))
            if same_issuer or same_name or market_wide:
                relevant[row["receipt"]] = row
    notices = []
    applicable = []
    ambiguous = False
    for row in relevant.values():
        dates = _date_values(_LABELLED_DATE, row["title"])
        artifacts = []
        if not dates:
            document = resolve_document(row)
            dates, artifacts = document["effective_days"], document["artifact_pages"]
        same_issuer = bool(row["issuer"]) and code.startswith(row["issuer"])
        known_identity = same_issuer or (not row["issuer"] and row["market"] == market and _name(row["name"]) == name)
        is_resume = "해제" in row["title"] or "재개" in row["title"]
        is_material = bool(_EVENT.search(row["title"])) and not is_resume
        notice = row | {"effective_days": dates, "reference": _VIEWER + row["receipt"], "artifact_pages": artifacts}
        notices.append(notice)
        if is_material and day in dates and known_identity:
            applicable.append(notice)
        # A dated resumption is evaluated alongside the current exchange halt snapshot.
        ambiguous |= not dates or (day in dates and not (known_identity and (is_material or is_resume)))
    coverage = {"active_halts": halts, "notices": notices}
    if halts:
        source = sources["active_halts"]
        return coverage | {"status": "BLOCKED", "reason": "KIND_ACTIVE_HALT",
                           "reference": f'{source["url"]} sha256:{source["pages"][0]["sha256"]}'}
    if applicable:
        return coverage | {"status": "BLOCKED", "reason": "KIND_DATED_EVENT",
                           "reference": applicable[0]["reference"]}
    if any(summary["status"] != "VERIFIED_COMPLETE" for summary in sources.values()):
        return coverage | {"status": "UNRESOLVED", "reason": "KIND_COVERAGE_UNVERIFIED"}
    if ambiguous:
        return coverage | {"status": "UNRESOLVED", "reason": "KIND_NOTICE_EFFECTIVE_DAY_UNVERIFIED"}
    references = " · ".join(f'{source["url"]} sha256:{source["pages"][0]["sha256"]}'
                           for source in sources.values())
    return coverage | {"status": "CLEAR", "reason": "KIND_VERIFIED_NO_APPLICABLE_EVENT", "reference": references}


def collect_candidate_notices(candidates: dict, first: str, day: str, cutoff: datetime, clock, *,
                              request=_request) -> dict:
    """Use current active-halt coverage and complete dated exchange notice queries."""
    if not candidates:
        return {"sources": {}, "candidates": {}}
    halts = {"method": "searchTradingHaltIssueSub", "forward": "tradinghaltissue_sub", "marketType": "0"}
    queries = {
        "active_halts": (_HALTS, halts),
        "market_notices": (_DISCLOSURES, _disclosure_params(first, day, listing=False)),
        "changed_listings": (_DISCLOSURES, _disclosure_params(first, day, listing=True)),
    }
    requests = 0

    def bounded_request(path, params):
        nonlocal requests
        if requests == _MAX_REQUESTS:
            raise ValueError("KIND_REQUEST_BUDGET")
        requests += 1
        return request(path, params)

    sources, rows = {}, {}
    for lane, (path, params) in queries.items():
        sources[lane], rows[lane] = _query(path, params, first, day, cutoff, clock, bounded_request)
    documents = {}

    def resolve_document(row):
        receipt = row["receipt"]
        if receipt not in documents and len(documents) < 8:
            documents[receipt] = _document(row, cutoff, clock, bounded_request)
        return documents.get(receipt, {"effective_days": [], "artifact_pages": []})

    decisions = {code: _decision(code, candidate, rows, sources, day, resolve_document)
                 for code, candidate in candidates.items()}
    return {"sources": sources, "candidates": decisions, "requests": requests}

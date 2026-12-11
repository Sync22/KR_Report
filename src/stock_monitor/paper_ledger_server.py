from __future__ import annotations

from datetime import date
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from stock_monitor.paper_ledger import PAPER_END, PAPER_START, load_paper_ledger_view
from stock_monitor.paper_ledger_html import render_paper_ledger_html
from stock_monitor.web_view_http import write_http_response


PAPER_HOST = "127.0.0.1"
DEFAULT_PAPER_PORT = 8767
PAPER_PATH = "/paper"


def _paper_date(query: str) -> date | None:
    if not query:
        return None
    params = parse_qs(query, keep_blank_values=True, strict_parsing=True, max_num_fields=1)
    if set(params) != {"date"}:
        raise ValueError("expected date")
    value = params["date"][0]
    selected = date.fromisoformat(value)
    if selected.isoformat() != value or not PAPER_START <= selected <= PAPER_END:
        raise ValueError("date outside the observation window")
    return selected


def create_paper_ledger_server(
    ledger_path: Path | None = None, *, port: int = DEFAULT_PAPER_PORT, today: date | None = None,
) -> ThreadingHTTPServer:
    path = ledger_path.expanduser().absolute() if ledger_path is not None else None

    class PaperLedgerHandler(BaseHTTPRequestHandler):
        server_version = "StockMonitorPaperLedger/1.0"

        def _respond(self, status: HTTPStatus, body: str) -> None:
            headers = {
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "no-referrer",
                "Content-Security-Policy": (
                    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; "
                    "base-uri 'none'; frame-ancestors 'none'"
                ),
            }
            if status == HTTPStatus.METHOD_NOT_ALLOWED:
                headers["Allow"] = "GET"
            content_type = "text/html" if status == HTTPStatus.OK else "text/plain"
            # A HEAD request is still rejected, with the headers of the rejection only.
            body = "" if self.command == "HEAD" else body
            write_http_response(self, status, body, content_type=f"{content_type}; charset=utf-8", headers=headers)

        def do_GET(self) -> None:
            authority = f"{PAPER_HOST}:{self.server.server_port}"
            if (
                self.headers.get_all("Host") != [authority]
                or self.headers.get_all("Origin") not in (None, [f"http://{authority}"])
                or self.headers.get("Sec-Fetch-Site") == "cross-site"
                or any(name in self.headers for name in (
                    "Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "CF-Connecting-IP",
                ))
            ):
                self._respond(HTTPStatus.FORBIDDEN, "로컬 주소에서 직접 열어 주세요.")
                return
            try:
                request = urlsplit(self.path)
                if request.scheme or request.netloc or request.fragment:
                    raise ValueError("expected a local path")
                if request.path != PAPER_PATH:
                    self._respond(HTTPStatus.NOT_FOUND, "페이지가 없습니다.")
                    return
                selected = _paper_date(request.query)
            except ValueError:
                self._respond(HTTPStatus.BAD_REQUEST, "2026-12-14부터 2026-12-31까지의 날짜를 선택해 주세요.")
                return
            view = load_paper_ledger_view(path, selected, today=today)
            self._respond(HTTPStatus.OK, render_paper_ledger_html(view))

        def _reject_method(self) -> None:
            self.close_connection = True
            self._respond(HTTPStatus.METHOD_NOT_ALLOWED, "GET 요청만 사용할 수 있습니다.")

        do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = _reject_method

        def log_message(self, format: str, *args) -> None:
            return

    return ThreadingHTTPServer((PAPER_HOST, port), PaperLedgerHandler)

from __future__ import annotations

from datetime import date
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from stock_monitor.paper_ledger import PAPER_END, PAPER_START, STRATEGIES, TRADE_STATUSES, load_paper_ledger_view
from stock_monitor.paper_ledger_html import render_paper_ledger_html
from stock_monitor.web_view_http import write_http_response


PAPER_HOST = "127.0.0.1"
DEFAULT_PAPER_PORT = 8767
PAPER_PATH = "/paper"


def _paper_query(query: str) -> tuple[date | None, str, str, str]:
    params = parse_qs(query, keep_blank_values=True, strict_parsing=True, max_num_fields=4)
    if params.keys() - {"date", "scope", "strategy", "status"} or any(len(values) != 1 for values in params.values()):
        raise ValueError("unexpected or repeated filter")
    selected = None
    if "date" in params:
        value = params["date"][0]
        selected = date.fromisoformat(value)
        if selected.isoformat() != value or not PAPER_START <= selected <= PAPER_END:
            raise ValueError("date outside the observation window")
    scope = params.get("scope", ["day"])[0]
    strategy = params.get("strategy", ["all"])[0]
    status = params.get("status", ["all"])[0]
    if scope not in {"day", "month"} or strategy not in ({"all"} | STRATEGIES.keys()) or status not in ({"all"} | TRADE_STATUSES):
        raise ValueError("invalid trade filter")
    return selected, scope, strategy, status


def create_paper_ledger_server(
    ledger_path: Path | None = None, *, port: int = DEFAULT_PAPER_PORT,
    today: date | None = None, allow_test: bool = False,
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
                selected, scope, strategy, status = _paper_query(request.query)
            except ValueError:
                self._respond(HTTPStatus.BAD_REQUEST, "날짜(2026-12-14~31)와 거래 내역 필터를 확인해 주세요.")
                return
            view = load_paper_ledger_view(path, selected, today=today, allow_test=allow_test)
            body = render_paper_ledger_html(view, scope=scope, strategy=strategy, trade_status=status)
            self._respond(HTTPStatus.OK, body)

        def _reject_method(self) -> None:
            self.close_connection = True
            self._respond(HTTPStatus.METHOD_NOT_ALLOWED, "GET 요청만 사용할 수 있습니다.")

        do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = _reject_method

        def log_message(self, format: str, *args) -> None:
            return

    return ThreadingHTTPServer((PAPER_HOST, port), PaperLedgerHandler)

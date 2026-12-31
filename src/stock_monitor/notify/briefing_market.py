"""MING-only reader of the existing Next market and priority routes. No credentials or grants."""
from datetime import date, datetime, timedelta
from http.client import HTTPConnection, HTTPException
import json
import os
from pathlib import Path
import re
import socket

from .paper_briefing import KST, _stamp

BUILD = Path(r"__UNCONFIGURED_BUILD_ID__")
MAX_BYTES = 256 * 1024
MAX_AGE = timedelta(minutes=5)


def approved_reader():
    pin = os.environ.get("STOCK_MONITOR_BRIEFING_SHARED_BUILD_ID", "")
    if (os.name != "nt" or socket.gethostname().upper() != "UNCONFIGURED_OPERATOR" or
            not re.fullmatch(r"[A-Za-z0-9_-]{8,128}", pin)):
        return None
    try:
        return _SharedReader(pin) if BUILD.read_text(encoding="ascii").strip() == pin else None
    except (OSError, ValueError):
        return None


class _SharedReader:
    def __init__(self, pin: str):
        self.pin = pin
        self.rejected = False

    def _read(self, day: date, *, quotes: bool) -> dict:
        route = "toss-priority-quotes" if quotes else "toss-market-context"
        connection = HTTPConnection("127.0.0.1", 8780, timeout=6)
        try:
            if (self.rejected or datetime.now(KST).date() != day or
                    BUILD.read_text(encoding="ascii").strip() != self.pin):
                return {}
            connection.request("GET", f"/api/{route}?date={day.isoformat()}", headers={"Accept":"application/json"})
            response = connection.getresponse()
            if response.status in (401,403,429):
                self.rejected = True
            if response.status != 200:
                return {}
            body = response.read(MAX_BYTES+1)
            if BUILD.read_text(encoding="ascii").strip() != self.pin:
                self.rejected = True
                return {}
            if len(body) > MAX_BYTES:
                return {}
            item = json.loads(body)
        except (OSError, ValueError, HTTPException, RecursionError):
            return {}
        finally:
            connection.close()
        now = datetime.now(KST)
        if (not isinstance(item,dict) or item.get("surface") != ("web-view-toss-priority-quotes" if quotes else "toss-market-context")
                or item.get("latest_business_date") != day.isoformat()
                or item.get("priority_date" if quotes else "reference_date") != day.isoformat()
                or item.get("read_only") is not True or item.get("live_fetch") is not True
                or any(item.get(key) is not False for key in ("writes_db","sends_telegram","registers_scheduler","affects_ordering"))
                or item.get("cache") not in ("hit","miss","shared")):
            return {}
        fetched = _stamp(item.get("fetched_at"))
        if not fetched or now.date() != day or fetched.date() != day or not timedelta(0) <= now-fetched <= MAX_AGE:
            return {}

        def current(value):
            at = _stamp(value)
            return bool(at and at.date()==day and at.hour>=9 and at<=fetched and now-at<=MAX_AGE)

        key = "quotes" if quotes else "market_prices"
        rows = item.get(key)
        if not isinstance(rows,list):
            return {}
        item[key] = [row for row in rows if isinstance(row,dict) and current(row.get("timestamp"))]
        if not quotes:
            flows = item.get("investor_flow")
            item["investor_flow"] = {
                k:v for k,v in (flows.items() if isinstance(flows,dict) else ())
                if k in ("KOSPI","KOSDAQ") and isinstance(v,dict) and v.get("date")==day.isoformat()
                and current(v.get("updatedAt"))
            }
            if not current(item.get("ranked_at")) or not isinstance(item.get("rankings"),list):
                item.update(rankings=[],ranked_at=None,priority_overlap_symbols=[])
            for field in ("etf_symbols","priority_overlap_symbols"):
                if not isinstance(item.get(field),list):
                    item[field]=[]
        return item

    def get_quotes(self, *, priority_date, symbols):
        if not symbols:
            return {}
        data = self._read(priority_date,quotes=True)
        rows = data.get("quotes",[])
        codes = [row.get("symbol") for row in rows]
        if not all(isinstance(code,str) and code in symbols for code in codes) or len(set(codes)) != len(codes):
            return {}
        return data

    def get_market_context(self, *, reference_date, priority_symbols):
        return self._read(reference_date,quotes=False)

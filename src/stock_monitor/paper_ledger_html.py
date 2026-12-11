from __future__ import annotations

from html import escape
from typing import Any

from stock_monitor.paper_ledger import PAPER_END, PAPER_START


_STATE_LABELS = {
    "unconfigured": "원장 경로 미설정",
    "missing": "원장 파일을 찾지 못함",
    "excluded": "DESK 범위 밖",
    "invalid": "원장 형식 확인 필요",
    "ready": "저장 원장 연결",
}
_DAY_STATUS_LABELS = {
    "no_calendar": "거래일 자료 확인 필요",
    "market_closed": "공식 캘린더상 휴장",
    "decision_missing": "장전 결정 기록 확인 필요",
    "awaiting": "장후 대사 대기",
    "source_missing": "공식 KRX 자료 없음",
    "valuation_missing": "잔고 평가 자료 없음",
    "no_trades": "대사 완료 · 거래 기록 없음",
    "reconciled": "장후 대사 완료",
    "future": "예정 날짜",
}
_REVIEW_LABELS = {
    "REVIEWED": "검토 기록 있음",
    "INPUT_MISSING": "입력 자료 누락",
    "NOT_SCHEDULED": "신규 진입 검토 예정 없음",
}
_RECONCILIATION_LABELS = {
    "PENDING": "대기",
    "SOURCE_MISSING": "원천 자료 누락",
    "RECONCILED": "대사 완료",
}
_TRADE_STATUS_LABELS = {
    "FILLED": "가상 체결",
    "PARTIAL": "가상 부분 체결",
    "UNFILLED": "미체결",
    "CANCELED": "취소",
    "PENDING": "체결 대기",
    "SIGNAL_ONLY": "신호 기록만",
}
_SIDE_LABELS = {"ENTRY": "진입", "EXIT": "청산"}
_STRATEGY_LABELS = {"A": "A · quality20-v1", "B": "B · weekly-rev5-v1"}


def _safe(value: Any) -> str:
    if value is None:
        return ""
    return escape(str(value), quote=True)


def _money(value: Any) -> str:
    if value is None:
        return "—"
    return f"{int(value):,}원"


def _percent(value: Any) -> str:
    if value is None:
        return "—"
    return f"{float(value):+.2f}%"


def _count(value: Any) -> str:
    if value is None:
        return "—"
    return f"{int(value):,}"


def _label(mapping: dict[str, str], value: Any, fallback: str = "자료 확인 필요") -> str:
    return mapping.get(str(value), fallback)


def _metric(label: str, value: str, *, detail: str = "") -> str:
    detail_html = f'<small>{_safe(detail)}</small>' if detail else ""
    return (
        '<div class="metric">'
        f'<span>{_safe(label)}</span><strong>{_safe(value)}</strong>{detail_html}'
        "</div>"
    )


def _strategy_card(strategy_id: str, strategy: dict[str, Any]) -> str:
    title = _STRATEGY_LABELS[strategy_id]
    account_id = strategy.get("account_id")
    account = f"원장 계정 {account_id}" if account_id else "원장 계정 미확인"
    stats = (
        ("초기 자금", _money(strategy.get("initial_cash_krw"))),
        ("현금 잔고", _money(strategy.get("cash_krw"))),
        ("보유 평가액", _money(strategy.get("holdings_value_krw"))),
        ("총자산", _money(strategy.get("total_equity_krw"))),
        ("실현 손익", _money(strategy.get("realized_pnl_krw"))),
        ("미실현 손익", _money(strategy.get("unrealized_pnl_krw"))),
        ("누적 수익률", _percent(strategy.get("return_pct"))),
        ("최대 낙폭", _percent(strategy.get("mdd_pct"))),
        ("진입 / 청산", f"{_count(strategy.get('entry_count'))} / {_count(strategy.get('exit_count'))}건"),
        ("사용 슬롯", f"{_count(strategy.get('used_slots'))} / {_count(strategy.get('max_slots'))}"),
        ("최근 기록일", strategy.get("recent_date") or "—"),
        ("잔고 기준일", strategy.get("balance_date") or "—"),
    )
    metrics = "".join(_metric(label, value) for label, value in stats)
    coverage = "선택일까지 평가 자료 완결" if strategy.get("coverage_complete") is True else "선택일까지 평가 자료 일부 또는 미확인"
    return (
        f'<article class="strategy-card" aria-labelledby="strategy-{strategy_id}">'
        '<div class="strategy-head">'
        f'<div><h3 id="strategy-{strategy_id}">{_safe(title)}</h3>'
        f'<p class="muted">{_safe(account)}</p></div>'
        f'<span class="status-pill">{_safe(_label(_DAY_STATUS_LABELS, strategy.get("day_status")))}</span>'
        '</div>'
        f'<div class="metrics">{metrics}</div>'
        f'<p class="coverage">{_safe(coverage)}</p>'
        '</article>'
    )


def _session_notes(view: dict[str, Any]) -> str:
    selected = view.get("selected_date")
    session = view.get("selected_session")
    if session is None:
        calendar_through = view.get("calendar_through")
        if calendar_through and str(calendar_through) >= str(selected):
            return (
                f'<p class="notice">공식 거래일 캘린더가 {_safe(calendar_through)}까지 확인됐으며 '
                f'{_safe(selected)}은 휴장일입니다.</p>'
            )
        through = f" 캘린더 검증 범위는 {_safe(calendar_through)}까지입니다." if calendar_through else ""
        return '<p class="notice">선택 날짜의 거래일·개장 시각 자료가 없습니다.' + through + "</p>"
    first_day = session.get("first_session_of_week") is True
    week_label = "주 첫 거래일" if first_day else "주 첫 거래일 아님"
    return (
        '<dl class="session-facts">'
        f'<div><dt>거래일 자료</dt><dd>{_safe(week_label)} · {_safe(session.get("date"))}</dd></div>'
        f'<div><dt>정규장 개장 시각</dt><dd>{_safe(session.get("open_at") or "확인되지 않음")}</dd></div>'
        f'<div><dt>정규장 마감 시각</dt><dd>{_safe(session.get("close_at") or "확인되지 않음")}</dd></div>'
        f'<div><dt>캘린더 근거</dt><dd>{_safe(session.get("calendar_ref") or "없음")}</dd></div>'
        '</dl>'
    )


def _reasons(items: Any) -> str:
    if not items:
        return "<span>기록 없음</span>"
    if isinstance(items, (list, tuple)):
        return "<ul>" + "".join(f"<li>{_safe(item)}</li>" for item in items) + "</ul>"
    return f"<span>{_safe(items)}</span>"


def _basis(basis: dict[str, Any] | None) -> str:
    if not basis:
        return '<p class="muted">전일 기준 자료의 원장 참조가 없습니다.</p>'
    refs = basis.get("refs") or []
    refs_text = ", ".join(str(ref) for ref in refs) if isinstance(refs, (list, tuple)) else str(refs)
    count = _count(basis.get("bar_count"))
    return (
        '<dl class="evidence-facts">'
        f'<div><dt>전일 기준일</dt><dd>{_safe(basis.get("date") or "확인되지 않음")}</dd></div>'
        f'<div><dt>자료 원천</dt><dd>{_safe(basis.get("source") or "확인되지 않음")}</dd></div>'
        f'<div><dt>봉 수</dt><dd>{_safe(count)}봉</dd></div>'
        f'<div><dt>원천 참조</dt><dd>{_safe(refs_text or "없음")}</dd></div>'
        '</dl>'
    )


def _positions(balance: dict[str, Any] | None) -> str:
    if not balance:
        return '<p class="notice">저장된 장후 잔고가 없습니다.</p>'
    rows = balance.get("positions") or []
    if not rows:
        positions = '<p class="muted">저장된 보유 종목 행이 없습니다.</p>'
    else:
        body = "".join(
            "<tr>"
            f"<td>{_safe(position.get('stock_name') or '종목명 미확인')}<small>{_safe(position.get('stock_code') or '코드 미확인')}</small></td>"
            f"<td>{_count(position.get('quantity'))}</td>"
            f"<td>{_money(position.get('cost_basis_krw'))}</td>"
            f"<td>{_money(position.get('close_price_krw'))}<small>{_safe(position.get('close_observed_at') or '종가 관측 시각 미확인')}</small></td>"
            f"<td>{_safe(position.get('close_source_ref') or '종가 원천 참조 없음')}</td>"
            "</tr>"
            for position in rows
        )
        positions = (
            '<div class="table-wrap"><table><thead><tr><th>종목</th><th>수량</th>'
            '<th>원가액</th><th>장후 종가 (원)</th><th>종가 원천 참조</th></tr></thead>'
            f"<tbody>{body}</tbody></table></div>"
        )
    return (
        f'<p class="balance-line">잔고 현금 <strong>{_money(balance.get("cash_krw"))}</strong></p>'
        f"{positions}"
    )


def _day_panel(strategy_id: str, strategy: dict[str, Any]) -> str:
    day = strategy.get("day")
    title = _STRATEGY_LABELS[strategy_id]
    if not day:
        return (
            f'<article class="day-card"><h3>{_safe(title)}</h3>'
            f'<p class="notice">{_safe(_label(_DAY_STATUS_LABELS, strategy.get("day_status")))}</p>'
            '</article>'
        )
    reconciliation = day.get("reconciliation") or {}
    balance = day.get("balance")
    entry_review = day.get("entry_review")
    entry_label = _label(_REVIEW_LABELS, entry_review)
    if entry_review == "NOT_SCHEDULED":
        entry_title = "신규 진입 검토"
    elif strategy_id == "B":
        entry_title = "주 첫 거래일 진입 검토"
    else:
        entry_title = "일일 진입 검토"
    holdings_label = _label(_REVIEW_LABELS, day.get("holdings_review"))
    status = _label(_RECONCILIATION_LABELS, reconciliation.get("status"))
    source_refs = reconciliation.get("source_refs") or []
    refs = ", ".join(str(ref) for ref in source_refs) if isinstance(source_refs, (list, tuple)) else str(source_refs)
    reconcile_note = (
        f'<p class="recon"><strong>{_safe(status)}</strong> · {_safe(reconciliation.get("at") or "시각 미확인")} · '
        f'{_safe(reconciliation.get("reason") or "사유 기록 없음")}</p>'
        f'<p class="muted">장후 원천 참조 {_safe(refs or "없음")}</p>'
    )
    return (
        f'<article class="day-card"><div class="day-head"><h3>{_safe(title)}</h3>'
        f'<span class="status-pill">{_safe(_label(_DAY_STATUS_LABELS, strategy.get("day_status")))}</span></div>'
        '<dl class="review-grid">'
        f'<div><dt>{_safe(entry_title)}</dt><dd>{_safe(entry_label)}</dd><dd>{_reasons(day.get("entry_reason"))}</dd></div>'
        '<div><dt>보유·청산 검토</dt>'
        f'<dd>{_safe(holdings_label)}</dd><dd>{_reasons(day.get("holdings_reason"))}</dd></div>'
        f'<div><dt>판단 동결 시각</dt><dd>{_safe(day.get("frozen_at") or "기록 없음")}</dd></div>'
        f'<div><dt>일일 원장 식별자</dt><dd>{_safe(day["id"])}</dd></div>'
        '</dl>'
        f'<h4>전일 장 마감 기준 자료</h4>{_basis(day.get("basis"))}'
        f'<h4>장후 대사</h4>{reconcile_note}'
        f'<h4>대사 후 잔고와 보유 종목</h4>{_positions(balance)}'
        '</article>'
    )


def _trade_rows(trades: list[dict[str, Any]]) -> str:
    if not trades:
        return (
            '<tr><td colspan="13" class="empty-cell">선택 날짜에 저장된 거래 행이 없습니다.</td></tr>'
        )
    return "".join(
        "<tr>"
        f"<td>{_safe(_STRATEGY_LABELS.get(str(trade.get('strategy')), '전략 미확인'))}</td>"
        f"<td>{_safe(trade.get('date') or '날짜 미확인')}<small>{_safe(trade.get('signal_at') or '시각 미확인')}</small></td>"
        f"<td>{_safe(trade.get('stock_name') or '종목명 미확인')}<small>{_safe(trade.get('stock_code') or '코드 미확인')}</small></td>"
        f"<td>{_safe(_SIDE_LABELS.get(str(trade.get('side')), '구분 미확인'))}</td>"
        f"<td>{_reasons(trade.get('reason'))}</td>"
        f"<td>{_count(trade.get('intended_quantity'))}<small>{_money(trade.get('intended_amount_krw'))}</small></td>"
        f"<td>{_money(trade.get('observed_price_krw'))}<small>{_safe(trade.get('observed_at') or '관측 시각 미확인')}</small><small>{_safe(trade.get('observed_source_ref') or '원천 참조 없음')}</small></td>"
        f"<td>{_money(trade.get('fill_price_krw'))}<small>{_count(trade.get('fill_quantity'))}주</small></td>"
        f"<td>{_safe(_TRADE_STATUS_LABELS.get(str(trade.get('status')), '상태 확인 필요'))}</td>"
        f"<td>{_money(trade.get('cost_krw'))}</td>"
        f"<td>{_money(trade.get('slippage_krw'))}</td>"
        f"<td>{_money(trade.get('realized_pnl_krw'))}</td>"
        f"<td>{_safe(trade.get('id') or '원장 ID 없음')}</td>"
        "</tr>"
        for trade in trades
    )


def _svg_chart(chart: list[dict[str, Any]], selected_date: str) -> str:
    width, height = 920, 340
    left, right, top, bottom = 98, 22, 20, 64
    plot_width = width - left - right
    plot_height = height - top - bottom
    values = [
        int(row[key])
        for row in chart
        for key in ("A", "B")
        if row.get(key) is not None
    ]
    if not values:
        return '<p class="notice">비교할 총자산 기록이 없습니다.</p>'
    low, high = min(values), max(values)
    if low == high:
        padding = max(abs(low) * 0.06, 1)
    else:
        padding = (high - low) * 0.12
    y_min, y_max = low - padding, high + padding
    if y_min < 0 and low >= 0:
        y_min = 0

    def x_at(index: int) -> float:
        if len(chart) <= 1:
            return left + plot_width / 2
        return left + plot_width * index / (len(chart) - 1)

    def y_at(value: int) -> float:
        return top + plot_height * (1 - (value - y_min) / (y_max - y_min))

    grid: list[str] = []
    for index in range(5):
        value = y_min + (y_max - y_min) * index / 4
        y = y_at(value)
        grid.append(
            f'<line class="grid" x1="{left}" y1="{y:.1f}" x2="{width - right}" y2="{y:.1f}" />'
            f'<text class="tick" x="{left - 12}" y="{y + 5:.1f}" text-anchor="end">{_safe(f"{value:,.0f}원")}</text>'
        )
    for index in sorted(set((0, len(chart) // 2, len(chart) - 1))):
        grid.append(
            f'<text class="tick date-tick" x="{x_at(index):.1f}" y="{height - 22}" text-anchor="middle">'
            f'{_safe(chart[index]["date"])}</text>'
        )
    for index, row in enumerate(chart):
        if row["date"] == selected_date:
            x = x_at(index)
            grid.append(f'<line class="selection" x1="{x:.1f}" x2="{x:.1f}" y1="{top}" y2="{height - bottom}" />')
            break

    paths: list[str] = []
    marks: list[str] = []
    for strategy in ("A", "B"):
        points = [(i, int(row[strategy])) for i, row in enumerate(chart) if row.get(strategy) is not None]
        segment: list[tuple[int, int]] = []

        def draw_segment(segment_points: list[tuple[int, int]]) -> None:
            if len(segment_points) > 1:
                coordinates = " ".join(f"{x_at(i):.1f},{y_at(value):.1f}" for i, value in segment_points)
                paths.append(f'<polyline class="series {strategy.lower()}" points="{coordinates}" />')

        previous_index: int | None = None
        for index, value in points:
            if previous_index is not None and index != previous_index + 1:
                draw_segment(segment)
                segment = []
            segment.append((index, value))
            previous_index = index
            marks.append(
                f'<circle class="point {strategy.lower()}" cx="{x_at(index):.1f}" cy="{y_at(value):.1f}" r="4">'
                f'<title>{_safe(_STRATEGY_LABELS[strategy])} · {_safe(chart[index].get("date"))} · {_safe(_money(value))}</title></circle>'
            )
        draw_segment(segment)

    svg_title = "12월 날짜별 A/B 원장 총자산"
    return (
        f'<svg class="equity-chart" viewBox="0 0 {width} {height}" role="img" aria-labelledby="chart-title chart-desc">'
        f'<title id="chart-title">{_safe(svg_title)}</title>'
        '<desc id="chart-desc">세로축은 총자산 원화 금액, 가로축은 거래일입니다. 점선은 선택 날짜를 표시합니다.</desc>'
        f'{"".join(grid)}{"".join(paths)}{"".join(marks)}</svg>'
    )


def _chart_table(chart: list[dict[str, Any]]) -> str:
    if not chart:
        return ""
    rows = "".join(
        "<tr>"
        f"<th scope=\"row\">{_safe(row.get('date') or '날짜 미확인')}</th>"
        f"<td>{_money(row.get('A')) if row.get('A') is not None else _safe(_label(_DAY_STATUS_LABELS, row.get('A_status'), '총자산 자료 없음'))}</td>"
        f"<td>{_money(row.get('B')) if row.get('B') is not None else _safe(_label(_DAY_STATUS_LABELS, row.get('B_status'), '총자산 자료 없음'))}</td>"
        "</tr>"
        for row in chart
    )
    return (
        '<details class="chart-data"><summary>날짜별 총자산 표 보기</summary>'
        '<div class="table-wrap"><table><thead><tr><th scope="col">거래일</th>'
        '<th scope="col">A · 총자산 또는 자료 상태</th><th scope="col">B · 총자산 또는 자료 상태</th></tr></thead>'
        f"<tbody>{rows}</tbody></table></div></details>"
    )


def _sessions_table(sessions: list[dict[str, Any]]) -> str:
    rows = "".join(
        "<tr>"
        f"<th scope=\"row\">{_safe(session.get('date') or '날짜 미확인')}</th>"
        f"<td>{'예' if session.get('first_session_of_week') is True else '아니요' if session.get('first_session_of_week') is False else '확인 필요'}</td>"
        f"<td>{_safe(session.get('open_at') or '미확인')}</td>"
        f"<td>{_safe(session.get('close_at') or '미확인')}</td>"
        f"<td>{_safe(session.get('calendar_ref') or '근거 없음')}</td>"
        "</tr>"
        for session in sessions
    )
    if not rows:
        rows = '<tr><td colspan="5" class="empty-cell">저장된 거래일 캘린더 행 없음</td></tr>'
    return (
        '<div class="table-wrap"><table><thead><tr><th scope="col">거래일</th>'
        '<th scope="col">주 첫 거래일</th><th scope="col">개장 시각</th>'
        '<th scope="col">마감 시각</th><th scope="col">캘린더 근거</th></tr></thead>'
        f"<tbody>{rows}</tbody></table></div>"
    )


def _styles() -> str:
    return """<style>
:root {
  color-scheme: light;
  --canvas: #f3f0e6;
  --paper: #fffdf7;
  --soft: #e2f6d5;
  --ink: #0e0f0c;
  --body: #454745;
  --muted: #686b67;
  --line: #d3d0c4;
  --green: #163300;
  --lime: #9fe870;
  --gold: #b08d00;
  --red: #d03238;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--canvas);
  color: var(--ink);
  font-family: Inter,"Malgun Gothic","Apple SD Gothic Neo",sans-serif;
  line-height: 1.5;
}
a { color: inherit; }
.shell { max-width: 1440px; margin: auto; padding: 0 40px 64px; }
.masthead {
  margin: 0 -40px 34px;
  padding: 20px 40px;
  background: var(--green);
  color: var(--paper);
  display: flex;
  align-items: center;
  justify-content: space-between;
  border-bottom: 4px solid var(--lime);
}
.brand {
  font-size: 14px;
  font-weight: 800;
  letter-spacing: .12em;
  text-transform: uppercase;
}
.masthead span { font-size: 13px; color: #d8dfd2; }
.hero {
  display: grid;
  grid-template-columns: minmax(0,1fr) auto;
  gap: 28px;
  align-items: end;
  border-bottom: 2px solid var(--ink);
  padding-bottom: 26px;
}
.eyebrow {
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: .12em;
  color: var(--muted);
  font-weight: 800;
  margin: 0 0 8px;
}
.hero h1 {
  font-size: clamp(34px,5vw,58px);
  line-height: 1.05;
  letter-spacing: -.045em;
  margin: 0;
  max-width: 900px;
}
.hero-copy { max-width: 780px; color: var(--body); margin: 16px 0 0; }
.date-form { display: flex; gap: 8px; align-items: end; }
.date-form label {
  display: grid;
  gap: 5px;
  font-weight: 700;
  font-size: 13px;
}
.date-form input, .date-form button {
  min-height: 44px;
  border: 1px solid var(--ink);
  border-radius: 0;
  padding: 8px 12px;
  background: var(--paper);
  color: var(--ink);
  font: inherit;
}
.date-form button { background: var(--lime); font-weight: 800; cursor: pointer; }
.date-form :focus-visible, a:focus-visible, summary:focus-visible { outline: 3px solid #1769aa; outline-offset: 3px; }
.section { margin-top: 34px; }
.section-head {
  display: flex;
  gap: 24px;
  align-items: end;
  justify-content: space-between;
  border-bottom: 1px solid var(--ink);
  padding-bottom: 11px;
  margin-bottom: 18px;
}
.section-head h2 {
  font-size: 25px;
  line-height: 1.2;
  letter-spacing: -.025em;
  margin: 0;
}
.section-head p { margin: 0; color: var(--muted); font-size: 13px; }
.notice {
  border-left: 4px solid var(--gold);
  background: #fff8db;
  padding: 13px 16px;
  margin: 14px 0;
  color: #4a3b1c;
}
.status-pill {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--line);
  background: var(--paper);
  padding: 5px 9px;
  font-size: 12px;
  font-weight: 700;
  white-space: nowrap;
}
.source-note { color: var(--body); font-size: 13px; margin-top: 14px; }
.strategy-grid { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 24px; }
.strategy-card, .day-card { background: var(--paper); border-top: 3px solid var(--green); padding: 22px 24px; }
.strategy-head, .day-head {
  display: flex;
  align-items: start;
  justify-content: space-between;
  gap: 14px;
}
.strategy-head h3, .day-head h3 {
  font-size: 25px;
  line-height: 1.15;
  letter-spacing: -.025em;
  margin: 0;
}
.muted, .coverage { color: var(--muted); font-size: 13px; }
.strategy-head p.muted { margin: 7px 0 0; }
.metrics {
  display: grid;
  grid-template-columns: repeat(3,minmax(0,1fr));
  gap: 0;
  margin: 22px 0 0;
  border-top: 1px solid var(--line);
}
.metric {
  padding: 13px 10px 12px 0;
  border-bottom: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.metric span { font-size: 12px; color: var(--muted); }
.metric strong { font-size: 17px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.metric small { font-size: 11px; color: var(--muted); }
.coverage { margin: 14px 0 0; }
.chart-wrap { background: var(--paper); padding: 18px 16px 10px; border-top: 3px solid var(--green); }
.legend {
  display: flex;
  gap: 20px;
  list-style: none;
  margin: 0;
  padding: 2px 0 12px;
}
.legend li {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: 13px;
}
.swatch { width: 24px; border-top: 3px solid var(--green); }
.swatch.b { border-color: var(--gold); }
.equity-chart { width: 100%; height: auto; overflow: visible; }
.grid { stroke: var(--line); stroke-width: 1; }
.selection { stroke: var(--muted); stroke-dasharray: 5 4; }
.tick { font: 12px Inter,"Malgun Gothic",sans-serif; fill: var(--muted); }
.date-tick { font-size: 11px; }
.series {
  fill: none;
  stroke-width: 3;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.series.a, .point.a { stroke: var(--green); }
.point.a { fill: var(--green); }
.series.b, .point.b { stroke: var(--gold); }
.point.b { fill: var(--gold); }
.chart-data { margin-top: 8px; }
.chart-data summary {
  cursor: pointer;
  font-weight: 700;
  color: var(--green);
  padding: 8px 0;
}
.chart-data .table-wrap { margin-top: 8px; }
.table-wrap { overflow: auto; max-width: 100%; }
table {
  width: 100%;
  border-collapse: collapse;
  background: var(--paper);
  font-size: 13px;
}
th, td {
  text-align: left;
  vertical-align: top;
  padding: 11px 12px;
  border-bottom: 1px solid var(--line);
  font-variant-numeric: tabular-nums;
}
thead th {
  font-size: 11px;
  color: var(--muted);
  font-weight: 800;
  white-space: nowrap;
  background: #f8f6ee;
}
tbody th { font-weight: 700; }
td small {
  display: block;
  color: var(--muted);
  font-size: 11px;
  white-space: nowrap;
}
td ul { margin: 0; padding-left: 18px; min-width: 140px; }
td li+li { margin-top: 4px; }
.empty-cell { text-align: center; padding: 22px; color: var(--muted); }
.session-facts, .evidence-facts {
  display: grid;
  grid-template-columns: repeat(4,minmax(0,1fr));
  gap: 12px;
  margin: 0;
}
.session-facts div, .evidence-facts div { border-left: 2px solid var(--line); padding-left: 12px; }
.session-facts dt, .evidence-facts dt, .review-grid dt { font-size: 12px; color: var(--muted); font-weight: 700; }
.session-facts dd, .evidence-facts dd, .review-grid dd { margin: 3px 0 0; overflow-wrap: anywhere; }
.day-grid { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 22px; }
.day-card h4 { font-size: 15px; margin: 21px 0 8px; }
.review-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px 20px;
  margin: 16px 0;
}
.review-grid>div { min-width: 0; }
.review-grid>div:last-child { grid-column: 1/-1; }
.review-grid ul { margin: 6px 0 0; padding-left: 18px; }
.review-grid li+li { margin-top: 4px; }
.recon { margin: 0; }
.balance-line { margin: 12px 0; }
.trades-table { min-width: 1640px; }
.trades-table td { max-width: 280px; }

@media(max-width:900px) {
  .shell { padding: 0 22px 48px; }
  .masthead { margin: 0 -22px 25px; padding: 16px 22px; }
  .hero { grid-template-columns: 1fr; align-items: start; }
  .date-form { justify-self: start; }
  .strategy-grid, .day-grid { grid-template-columns: 1fr; }
  .session-facts, .evidence-facts { grid-template-columns: repeat(2,minmax(0,1fr)); }
  .metrics { grid-template-columns: repeat(3,minmax(0,1fr)); }
}

@media(max-width:560px) {
  .shell { padding: 0 16px 38px; }
  .masthead {
    margin: 0 -16px 20px;
    padding: 14px 16px;
    align-items: start;
    gap: 12px;
  }
  .masthead span { text-align: right; }
  .hero h1 { font-size: 37px; }
  .date-form { width: 100%; }
  .date-form label { flex: 1; min-width: 0; }
  .date-form input { width: 100%; min-width: 0; }
  .date-form button { padding: 8px; }
  .section-head { align-items: start; flex-direction: column; gap: 6px; }
  .strategy-card, .day-card { padding: 17px 15px; }
  .strategy-head { flex-direction: column; }
  .metrics { grid-template-columns: repeat(2,minmax(0,1fr)); }
  .session-facts, .evidence-facts { grid-template-columns: 1fr 1fr; }
  .review-grid { grid-template-columns: 1fr; }
  .review-grid>div:last-child { grid-column: auto; }
  .equity-chart { min-width: 690px; }
  .chart-wrap { overflow-x: auto; }
  .tick { font-size: 11px; }
}
</style>"""


def render_paper_ledger_html(view: dict[str, Any]) -> str:
    state = str(view.get("state", "invalid"))
    selected_date = str(view["selected_date"])
    strategies = view.get("strategies") or {}
    chart = view.get("chart") or []
    sessions = view.get("sessions") or []
    trades = view.get("trades") or []
    capital_model = view.get("capital_model")
    excluded_mode = view.get("excluded_mode")
    state_label = _label(_STATE_LABELS, state, "원장 상태 확인 필요")
    if excluded_mode is not None:
        state_label = f"{_STATE_LABELS['excluded']} · {excluded_mode}"
    strategy_cards = "".join(
        _strategy_card(strategy_id, strategies[strategy_id])
        for strategy_id in ("A", "B")
    )
    day_panels = "".join(
        _day_panel(strategy_id, strategies[strategy_id])
        for strategy_id in ("A", "B")
    )
    chart_table = _chart_table(chart)
    page_title = "A/B 가상거래 원장 · 2026년 12월"
    return (
        "<!doctype html><html lang=\"ko\"><head><meta charset=\"utf-8\">"
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        f"<title>{_safe(page_title)}</title>{_styles()}</head><body><div class=\"shell\">"
        '<header class="masthead"><div class="brand">KR Report · DESK</div>'
        '<span>운영자 전용 · 저장 원장 조회</span></header>'
        '<main><section class="hero" aria-labelledby="page-title"><div>'
        '<p class="eyebrow">2026년 12월 · FORWARD_PAPER</p>'
        '<h1 id="page-title">A/B 가상거래 원장</h1>'
        '<p class="hero-copy">12월 14일부터 저장된 장전 판단, 장후 대사와 가상 계좌 성과를 조회합니다.</p>'
        '</div><form class="date-form" method="get" action="/paper">'
        '<label for="paper-date">거래일 선택'
        f'<input id="paper-date" name="date" type="date" min="{PAPER_START}" max="{PAPER_END}" value="{_safe(selected_date)}" required>'
        '</label><button type="submit">날짜 보기</button></form></section>'
        f'<p class="source-note"><span class="status-pill">{_safe(state_label)}</span> '
        '별도 자료 · 231거래일 BACKTEST / 12월 4일 AFTERNOON_TRIAL</p>'
        '<section class="section" aria-labelledby="accounts-title"><div class="section-head">'
        '<h2 id="accounts-title">A/B 계좌 현황</h2>'
        f'<p>{_safe("계좌 초기 자금 관계: 독립" if capital_model == "independent" else "계좌 자금 관계: 원장 근거 확인 필요")}</p>'
        f'</div><div class="strategy-grid">{strategy_cards}</div>'
        '<p class="muted">진입·청산 건수와 실현 손익은 선택일까지 저장된 가상 체결 집계입니다. 평가 자료가 빠진 기간의 최대 낙폭은 —로 표시합니다.</p></section>'
        '<section class="section" aria-labelledby="chart-title-visible"><div class="section-head">'
        '<h2 id="chart-title-visible">12월 날짜별 총자산</h2>'
        '<p>12월 14일 이후 · 원</p></div>'
        '<div class="chart-wrap"><ul class="legend" aria-label="차트 범례">'
        '<li><span class="swatch" aria-hidden="true"></span>A · quality20-v1</li>'
        '<li><span class="swatch b" aria-hidden="true"></span>B · weekly-rev5-v1</li></ul>'
        f'{_svg_chart(chart, selected_date)}{chart_table}'
        '</div></section>'
        '<section class="section" aria-labelledby="session-title"><div class="section-head">'
        '<h2 id="session-title">선택 날짜의 거래일 기준</h2>'
        '</div>'
        f'{_session_notes(view)}</section>'
        '<section class="section" aria-labelledby="day-title"><div class="section-head">'
        f'<h2 id="day-title">{_safe(selected_date)} 장전 판단과 장후 대사</h2>'
        '</div>'
        f'<div class="day-grid">{day_panels}</div></section>'
        '<section class="section" aria-labelledby="trades-title"><div class="section-head">'
        '<h2 id="trades-title">선택 날짜 거래 내역</h2>'
        '</div>'
        '<div class="table-wrap"><table class="trades-table"><thead><tr>'
        '<th scope="col">전략</th><th scope="col">날짜·신호 시각</th><th scope="col">종목</th>'
        '<th scope="col">구분</th><th scope="col">신호·주문 사유</th><th scope="col">의도 수량·금액</th>'
        '<th scope="col">관측 가격·시각·원천</th><th scope="col">가상 체결가·수량</th>'
        '<th scope="col">상태</th><th scope="col">비용</th><th scope="col">슬리피지</th>'
        '<th scope="col">실현 손익</th><th scope="col">원장 식별자</th></tr></thead>'
        f'<tbody>{_trade_rows(trades)}</tbody></table></div></section>'
        '<section class="section" aria-labelledby="calendar-title"><div class="section-head">'
        '<h2 id="calendar-title">12월 검증 기간 캘린더</h2>'
        '</div>'
        f'{_sessions_table(sessions)}</section></main>'
        '</div></body></html>'
    )

from __future__ import annotations

from collections import Counter
from datetime import date, datetime
from zoneinfo import ZoneInfo

from stock_monitor.fetch.naver_stock_quote import StockQuoteSnapshot
from stock_monitor.fetch.naver_stock_search import StockCodeLookupEntry
from stock_monitor.models import DailyStockSummary, OPINION_PRIORITY, Report, StockResearchEntry, collapse_whitespace
from stock_monitor.summary import _group_reports_for_summary, build_daily_summaries


_OPINION_LABELS = {
    "buy": "리포트 의견 매수",
    "neutral": "리포트 의견 중립",
    "sell": "리포트 의견 매도",
    "N/A": "의견 없음",
}

_WEEKDAY_LABELS = ["월", "화", "수", "목", "금", "토", "일"]


def _weekday_label(target: date) -> str:
    return _WEEKDAY_LABELS[target.weekday()]


def _format_short_date(target: date) -> str:
    return target.strftime("%y.%m.%d")


def _format_short_datetime(target: datetime, *, show_timezone: bool = True) -> str:
    return _as_kst(target).strftime("%y.%m.%d %H:%M") + (" KST" if show_timezone else "")


def _as_kst(target: datetime) -> datetime:
    return target.replace(tzinfo=ZoneInfo("Asia/Seoul")) if target.tzinfo is None else target.astimezone(ZoneInfo("Asia/Seoul"))


def _format_opinion(opinion: str) -> str:
    return _OPINION_LABELS.get(opinion, opinion)


def _format_target_values(min_value: int | None, max_value: int | None) -> str:
    if min_value is None or max_value is None:
        return "-"
    if min_value == max_value:
        return f"{min_value:,}원"
    return f"{min_value:,}원 ~ {max_value:,}원"


def _format_target_range(summary: DailyStockSummary) -> str:
    return _format_target_values(summary.target_price_min, summary.target_price_max)


def _format_total_count(summaries: list[DailyStockSummary]) -> str:
    total_count = sum(summary.mention_count for summary in summaries)
    return f"{total_count:02d}"


def _truncate_broker_names(brokers: list[str], *, limit: int = 3) -> str:
    if len(brokers) <= limit:
        return ", ".join(brokers)
    remaining = len(brokers) - limit
    return f"{', '.join(brokers[:limit])} 외 {remaining}곳"


def _format_broker_display(summary: DailyStockSummary, *, limit: int = 3) -> str:
    brokers = [item.strip() for item in summary.broker_display.split(",") if item.strip()]
    return _truncate_broker_names(brokers, limit=limit)


def _sort_summaries(summaries: list[DailyStockSummary]) -> list[DailyStockSummary]:
    return sorted(summaries, key=lambda item: (-item.mention_count, item.stock_name))


def _format_stock_name(stock_name: str, stock_code: str | None) -> str:
    return f"{stock_name}({stock_code})" if stock_code else stock_name


def _format_quote_fragment(
    quote: StockQuoteSnapshot | None,
    *,
    reference_label: str | None = None,
) -> str | None:
    if quote is None:
        return None
    parts: list[str] = []
    if quote.current_price is not None:
        price_label = reference_label or "Naver 현재가 참고"
        as_of = f" · 시세 기준 {_format_short_datetime(quote.trade_time)}" if quote.trade_time else " · 시각 미확인"
        parts.append(f"{price_label} {quote.current_price:,}원{as_of}")
    if quote.sector_name:
        parts.append(quote.sector_name)
    if not parts:
        return None
    return " | ".join(parts)


def _format_stock_header(
    stock_name: str,
    stock_code: str | None,
    quote: StockQuoteSnapshot | None = None,
    *,
    quote_reference_label: str | None = None,
) -> str:
    display_name = _format_stock_name(stock_name, stock_code)
    quote_fragment = _format_quote_fragment(quote, reference_label=quote_reference_label)
    return display_name if quote_fragment is None else f"{display_name} | {quote_fragment}"


def _format_briefing_sector_focus(
    summaries: list[DailyStockSummary],
    quotes_by_stock_code: dict[str, StockQuoteSnapshot] | None,
    *,
    limit: int = 3,
) -> list[str]:
    if not quotes_by_stock_code:
        return ["- 업종 정보 없음"]
    counts: Counter[str] = Counter()
    for summary in summaries:
        if not summary.stock_code:
            continue
        quote = quotes_by_stock_code.get(summary.stock_code)
        if quote is None or not quote.sector_name:
            continue
        counts[quote.sector_name] += summary.mention_count
    if not counts:
        return ["- 업종 정보 없음"]
    return [f"- {name} {count}건" for name, count in counts.most_common(limit)]


def _format_briefing_check_points() -> list[str]:
    return [
        "- 목표가와 의견은 각 리포트의 출처·기준일을 확인",
        "- 당일 현재가는 변동 가능한 참고값",
    ]


def _summary_group_lookup_key(summary: DailyStockSummary) -> tuple[object, ...]:
    if summary.stock_code:
        return (summary.business_date, "code", summary.stock_code)
    return (summary.business_date, "name", collapse_whitespace(summary.stock_name))


def _build_intraday_stock_blocks(
    collected_at: datetime,
    reports: list[Report],
    quotes_by_stock_code: dict[str, StockQuoteSnapshot] | None = None,
    *,
    compact: bool = False,
) -> list[list[str]]:
    grouped_reports = _group_reports_for_summary(reports)

    summaries = _sort_summaries(build_daily_summaries(reports, generated_at=collected_at))
    blocks: list[list[str]] = []
    for summary in summaries:
        group = grouped_reports.get(_summary_group_lookup_key(summary), [])
        summary_quote = None
        if summary.stock_code and quotes_by_stock_code:
            summary_quote = quotes_by_stock_code.get(summary.stock_code)
            if summary_quote and (summary_quote.trade_time is None or _as_kst(summary_quote.trade_time).date() != summary.business_date):
                summary_quote = None
        if compact:
            lines = [
                f"{_format_stock_name(summary.stock_name, summary.stock_code)} · {summary.mention_count}건"
                f" · {_format_broker_display(summary)}"
            ]
            if group:
                title = collapse_whitespace(max(group, key=lambda report: _as_kst(report.collected_at)).title)
                if title:
                    title = title if len(title) <= 120 else f"{title[:119]}…"
                    lines.append(f"{'최근 수집 제목' if len(group) > 1 else '제목'} 「{title}」")
            evidence = _report_evidence(
                summary.target_price_min, summary.target_price_max, summary.dominant_opinion,
            )
            if evidence:
                lines.append(evidence)
            if (
                summary_quote
                and summary_quote.current_price is not None
                and summary_quote.trade_time
                and _as_kst(summary_quote.trade_time).strftime("%H:%M") != "00:00"
            ):
                lines.append(
                    f"Naver 현재가 참고 {summary_quote.current_price:,}원 · 시세 기준 "
                    f"{_format_short_datetime(summary_quote.trade_time, show_timezone=False)}"
                )
            blocks.append(lines)
        elif len(group) == 1:
            report = group[0]
            report_quote = None
            if report.stock_code and quotes_by_stock_code:
                report_quote = quotes_by_stock_code.get(report.stock_code)
                if report_quote and (report_quote.trade_time is None or _as_kst(report_quote.trade_time).date() != report.business_date):
                    report_quote = None
            blocks.append(
                [
                    _format_stock_header(
                        report.stock_name,
                        report.stock_code,
                        report_quote,
                        quote_reference_label="Naver 현재가 참고",
                    ),
                    report.broker_name,
                    report.title,
                    f"목표가 {_format_target_values(report.target_price_value, report.target_price_value)} | "
                    f"{_format_opinion(report.opinion_normalized)}",
                ]
            )
        else:
            blocks.append(
                [
                    _format_stock_header(
                        summary.stock_name,
                        summary.stock_code,
                        summary_quote,
                        quote_reference_label="Naver 현재가 참고",
                    ),
                    f"{summary.mention_count}건 | {_format_broker_display(summary)}",
                    f"목표가 {_format_target_range(summary)} | {_format_opinion(summary.dominant_opinion)}",
                ]
            )
    return blocks


def format_daily_summary_message(
    business_date: date,
    summaries: list[DailyStockSummary],
    *,
    offset: int = 0,
    limit: int | None = None,
    quotes_by_stock_code: dict[str, StockQuoteSnapshot] | None = None,
) -> str:
    lines = [f"리포트 요약 (총 {_format_total_count(summaries)}건 | 기준일 {_format_short_date(business_date)}({_weekday_label(business_date)}))"]
    if not summaries:
        lines.append("- 신규 리포트 없음")
        return "\n".join(lines)

    ordered = _sort_summaries(summaries)
    visible = ordered[offset:] if limit is None else ordered[offset : offset + limit]
    if not visible:
        lines.append("- 표시할 종목이 없습니다")
        return "\n".join(lines)

    lines.append("")
    for index, summary in enumerate(visible):
        summary_quote = None
        if summary.stock_code and quotes_by_stock_code:
            summary_quote = quotes_by_stock_code.get(summary.stock_code)
        lines.append(_format_stock_header(summary.stock_name, summary.stock_code, summary_quote))
        lines.append(f"{summary.mention_count}건 | {_format_broker_display(summary)}")
        lines.append(f"목표가 {_format_target_range(summary)} | {_format_opinion(summary.dominant_opinion)}")
        if index < len(visible) - 1:
            lines.append("")

    remaining = len(ordered) - (offset + len(visible))
    if remaining > 0:
        lines.append("")
        lines.append(f"나머지 {remaining}개 종목 있음")
        lines.append("다음, 전부, 처음")

    return "\n".join(lines)


def format_daily_summary_messages(
    business_date: date,
    summaries: list[DailyStockSummary],
    *,
    quotes_by_stock_code: dict[str, StockQuoteSnapshot] | None = None,
    max_chars: int = 3000,
) -> list[str]:
    header = f"리포트 요약 (총 {_format_total_count(summaries)}건 | 기준일 {_format_short_date(business_date)}({_weekday_label(business_date)}))"
    if not summaries:
        return ["\n".join([header, "- 신규 리포트 없음"])]

    blocks: list[str] = []
    for summary in _sort_summaries(summaries):
        summary_quote = None
        if summary.stock_code and quotes_by_stock_code:
            summary_quote = quotes_by_stock_code.get(summary.stock_code)
        blocks.append(
            "\n".join(
                [
                    _format_stock_header(summary.stock_name, summary.stock_code, summary_quote),
                    f"{summary.mention_count}건 | {_format_broker_display(summary)}",
                    f"목표가 {_format_target_range(summary)} | {_format_opinion(summary.dominant_opinion)}",
                ]
            )
        )

    pages: list[list[str]] = []
    current_blocks: list[str] = []
    current_length = len(header) + 2
    for block in blocks:
        separator_length = 2 if current_blocks else 0
        next_length = current_length + separator_length + len(block)
        if current_blocks and next_length > max_chars:
            pages.append(current_blocks)
            current_blocks = [block]
            current_length = len(header) + 2 + len(block)
        else:
            current_blocks.append(block)
            current_length = next_length

    if current_blocks:
        pages.append(current_blocks)

    if len(pages) == 1:
        return ["\n\n".join([header, *pages[0]])]

    return [
        "\n\n".join([f"{header} ({index}/{len(pages)})", *page_blocks])
        for index, page_blocks in enumerate(pages, start=1)
    ]


def format_report_opening_messages(
    business_date: date,
    summaries: list[DailyStockSummary],
    *,
    briefing_date: date,
    total_report_count: int,
    total_stock_count: int,
    quotes_by_stock_code: dict[str, StockQuoteSnapshot] | None = None,
    max_items: int = 5,
    max_chars: int = 3000,
    group_quote_timezone: bool = True,
) -> list[str]:
    heading = f"장전 리포트 · {_format_short_date(briefing_date)}"
    basis = f"리포트 영업일 {_format_short_date(business_date)}"
    if not total_report_count:
        return [f"{heading}\n{basis} · 신규 리포트 없음"]

    header = f"{heading}\n{basis} · {total_report_count}건 / {total_stock_count}종목"
    visible = _sort_summaries(summaries)[:max_items]
    current_quotes = {
        code: quote for code, quote in (quotes_by_stock_code or {}).items()
        if quote.current_price is not None and quote.trade_time and _as_kst(quote.trade_time).date() == briefing_date
    }
    grouped_timezone = group_quote_timezone and sum(summary.stock_code in current_quotes for summary in visible) > 1
    if grouped_timezone:
        header += " · KST"
    sections = []
    for summary in visible:
        stock = _format_stock_name(summary.stock_name, summary.stock_code)
        brokers = _format_broker_display(summary)
        lines = [f"{stock} · 리포트 {summary.mention_count}건" + (f" · {brokers}" if brokers else "")]
        evidence = _report_evidence(
            summary.target_price_min, summary.target_price_max, summary.dominant_opinion,
        )
        if evidence:
            lines.append(evidence)
        quote = current_quotes.get(summary.stock_code or "")
        if quote is not None:
            lines.append(
                f"Naver 현재가 참고 {quote.current_price:,}원 · 시세 기준 "
                f"{_format_short_datetime(quote.trade_time, show_timezone=not grouped_timezone)}"
            )
        sections.append("\n".join(lines))

    remaining = total_stock_count - len(visible)
    if remaining:
        remaining_reports = total_report_count - sum(summary.mention_count for summary in visible)
        label = f"이 외 {remaining}종목 · {remaining_reports}건"
        if not visible:
            label = "표시 조건에 맞는 종목 없음"
        url = f"https://report.kr-stock.site/daily/{business_date.isoformat()}/stocks?include_single=1"
        sections.append(f"{label}\n종목별 리포트 {url}")

    return _split_report_opening_sections(header, sections, max_chars=max_chars)


def _report_evidence(min_target: int | None, max_target: int | None, opinion: str) -> str:
    parts = []
    if min_target is not None and max_target is not None:
        parts.append(f"리포트 목표가 {_format_target_values(min_target, max_target)}")
    if opinion in {"buy", "neutral", "sell"}:
        parts.append(_format_opinion(opinion))
    return " · ".join(parts)


def _split_report_opening_sections(header: str, sections: list[str], *, max_chars: int) -> list[str]:
    combined = "\n\n".join([header, *sections])
    if len(combined) <= max_chars:
        return [combined]

    pages: list[str] = []
    body = ""
    # Leave room for a page number and keep normal stock blocks together.
    capacity = max_chars - len(header) - len(f" ({len(combined)}/{len(combined)})") - 2
    if capacity <= 0:
        raise ValueError("max_chars is too small to retain the report opening header")
    for section in sections:
        for start in range(0, len(section), capacity):
            block = section[start:start + capacity]
            if body and len(body) + 2 + len(block) > capacity:
                pages.append(body)
                body = ""
            body = f"{body}\n\n{block}" if body else block
    if body:
        pages.append(body)
    heading, basis = header.split("\n", 1)
    return [f"{heading} ({index}/{len(pages)})\n{basis}\n\n{page}" for index, page in enumerate(pages, 1)]


def format_daily_briefing_messages(
    business_date: date,
    summaries: list[DailyStockSummary],
    *,
    briefing_date: date,
    quotes_by_stock_code: dict[str, StockQuoteSnapshot] | None = None,
    max_items: int = 7,
    max_chars: int = 3000,
) -> list[str]:
    header = f"국장 시작 전 리포트 브리핑 · {_format_short_date(briefing_date)}"
    basis = f"기준: 리포트 영업일 {_format_short_date(business_date)} / 브리핑일 {_format_short_date(briefing_date)}"
    if not summaries:
        return ["\n\n".join([f"{header}\n{basis}", "대상일 리포트\n리포트 집중\n- 신규 리포트 없음"])]

    ordered = _sort_summaries(summaries)
    focus_lines = _format_briefing_sector_focus(ordered, quotes_by_stock_code)
    current_quotes_by_stock_code = {
        stock_code: quote
        for stock_code, quote in (quotes_by_stock_code or {}).items()
        if quote.trade_time is not None and _as_kst(quote.trade_time).date() == briefing_date
    }
    blocks: list[str] = []
    for summary in ordered[:max_items]:
        summary_quote = current_quotes_by_stock_code.get(summary.stock_code) if summary.stock_code else None
        blocks.append(
            "\n".join(
                [
                    _format_stock_header(
                        summary.stock_name,
                        summary.stock_code,
                        summary_quote,
                        quote_reference_label="Naver 현재가 참고",
                    ),
                    f"{summary.mention_count}건 | {_format_broker_display(summary)}",
                    f"목표가 {_format_target_range(summary)} | {_format_opinion(summary.dominant_opinion)}",
                ]
            )
        )

    remaining = len(ordered) - len(blocks)
    footer_lines = _format_briefing_check_points()
    if remaining > 0:
        footer_lines = [f"- 추가 {remaining}개 종목은 웹뷰/다음 페이지에서 확인", *footer_lines]

    report_section = "\n\n".join(
        [section for section in [
            "대상일 리포트",
            "\n".join(["리포트 집중", *focus_lines]),
            "\n\n".join(["주요 종목", *blocks]),
            "\n".join(["확인 포인트", *footer_lines]),
        ] if section]
    )
    full_message = "\n\n".join(
        ["\n".join([header, basis]), report_section]
    )
    if len(full_message) <= max_chars:
        return [full_message]
    context = "\n".join([header, basis])
    summary_max_chars = max_chars - len(context) - 2
    while summary_max_chars > 0:
        pages = format_daily_summary_messages(
            business_date,
            summaries,
            quotes_by_stock_code=current_quotes_by_stock_code,
            max_chars=summary_max_chars,
        )
        messages = [f"{context}\n\n{pages[0]}", *pages[1:]]
        overflow = max(map(len, messages)) - max_chars
        if overflow <= 0:
            return messages
        summary_max_chars -= overflow
    raise ValueError("max_chars is too small to retain the briefing and summary")


def format_market_close_briefing_message(
    business_date: date,
    *,
    report_count: int,
    stock_count: int,
    market_reference_lines: list[str] | None = None,
    turnover_reference_lines: list[str] | None = None,
    flow_reference_lines: list[str] | None = None,
    notable_lines: list[str] | None = None,
    check_point_lines: list[str] | None = None,
) -> str:
    header = f"오늘의 시장 분위기 · {_format_short_date(business_date)}"
    basis = "기준: 당일 리포트 / Toss 저장값은 항목별 기준일 표시"
    report_lines = [
        "당일 누적 리포트 흐름",
        f"- 리포트 {report_count}건 / {stock_count}종목",
    ]
    if notable_lines:
        report_lines.extend(notable_lines)
    else:
        report_lines.append("- 눈에 띄는 다건 언급 종목 없음")

    point_lines = check_point_lines or [
        "확인 포인트",
        "- 지수, 수급 참고, 리포트 집중 종목을 함께 확인",
        "- 세부 근거는 사용자 웹뷰에서 확인",
    ]

    return "\n\n".join(
        section
        for section in [
            "\n".join([header, basis]),
            "\n".join(market_reference_lines) if market_reference_lines else "",
            "\n".join(turnover_reference_lines) if turnover_reference_lines else "",
            "\n".join(flow_reference_lines) if flow_reference_lines else "",
            "\n".join(report_lines),
            "\n".join(point_lines),
        ]
        if section
    )


def format_intraday_market_briefing_message(
    business_date: date,
    *,
    report_count: int,
    stock_count: int,
    live_market_context_lines: list[str],
    previous_close_heading: str,
    previous_close_lines: list[str],
    notable_lines: list[str] | None = None,
) -> str:
    header = f"오늘의 시장 분위기 · {_format_short_date(business_date)}"
    basis = "기준: 당일 리포트 / Toss 실시간 참고와 저장 종가 비교를 구분"
    report_lines = ["당일 누적 리포트 흐름", f"- 리포트 {report_count}건 / {stock_count}종목"]
    if notable_lines:
        report_lines.extend(notable_lines)
    else:
        report_lines.append("- 눈에 띄는 다건 언급 종목 없음")

    return "\n\n".join(
        "\n".join(section)
        for section in (
            [header, basis],
            live_market_context_lines,
            report_lines,
            [previous_close_heading, *previous_close_lines],
        )
        if section
    )


def format_intraday_batch_message(
    collected_at: datetime,
    reports: list[Report],
    *,
    quotes_by_stock_code: dict[str, StockQuoteSnapshot] | None = None,
    offset: int = 0,
    limit: int | None = None,
    compact: bool = False,
) -> str:
    report_dates = ", ".join(_format_short_date(day) for day in sorted({report.business_date for report in reports}))
    lines = [
        f"장중 신규 리포트 ({len(reports)}건 | 리포트 영업일 {report_dates or '확인 불가'} | "
        f"최근 수집 {_format_short_datetime(collected_at)})"
    ]
    if compact:
        lines = [
            f"장중 신규 리포트 · {len(reports)}건",
            f"리포트 영업일 {report_dates or '확인 불가'} · 최근 수집 "
            f"{_format_short_datetime(collected_at, show_timezone=False)} · KST",
        ]
    if not reports:
        lines.append("- 신규 리포트 없음")
        return "\n".join(lines)

    blocks = _build_intraday_stock_blocks(collected_at, reports, quotes_by_stock_code, compact=compact)
    visible_blocks = blocks[offset:] if limit is None else blocks[offset : offset + limit]
    if not visible_blocks:
        lines.append("- 표시할 종목이 없습니다")
        return "\n".join(lines)

    lines.append("")
    for index, block in enumerate(visible_blocks):
        lines.extend(block)
        if index < len(visible_blocks) - 1:
            lines.append("")

    remaining = len(blocks) - (offset + len(visible_blocks))
    if remaining > 0:
        lines.append("")
        lines.append(f"나머지 {remaining}개 종목 있음")
        lines.append("다음, 전부, 처음")

    return "\n".join(lines)


def format_stock_research_lookup_message(
    stock_code: str,
    stock_name: str | None,
    entries: list[StockResearchEntry],
    *,
    lookback_days: int,
    quote: StockQuoteSnapshot | None = None,
    entry_limit: int = 5,
) -> str:
    display_name = _format_stock_name(stock_name or "종목", stock_code)
    header = f"종목 리포트 조회 ({display_name} | 최근 {lookback_days}일)"
    quote_fragment = _format_quote_fragment(quote)

    if not entries:
        first_line = display_name if quote_fragment is None else f"{display_name} | {quote_fragment}"
        return "\n".join([header, "", first_line, "0건 | 리포트 없음", "목표가 - | 의견 없음"])

    target_values = sorted(entry.target_price_value for entry in entries if entry.target_price_value is not None)
    opinion_counts = Counter(entry.opinion_normalized for entry in entries if entry.opinion_normalized != "N/A")
    dominant_opinion = (
        max(
            opinion_counts.items(),
            key=lambda item: (item[1], OPINION_PRIORITY.get(item[0], -1)),
        )[0]
        if opinion_counts
        else "N/A"
    )

    unique_brokers: list[str] = []
    for entry in entries:
        if entry.broker_name not in unique_brokers:
            unique_brokers.append(entry.broker_name)

    first_line = display_name if quote_fragment is None else f"{display_name} | {quote_fragment}"
    lines = [
        header,
        "",
        first_line,
        f"{len(entries)}건 | {_truncate_broker_names(unique_brokers)}",
        f"목표가 {_format_target_values(target_values[0] if target_values else None, target_values[-1] if target_values else None)} | {_format_opinion(dominant_opinion)}",
    ]

    visible_entries = entries[:entry_limit]
    if visible_entries:
        lines.extend(["", "최근 리포트"])
        for entry in visible_entries:
            lines.append(
                f"- {_format_short_date(entry.write_date)} | {entry.broker_name} | "
                f"목표가 {_format_target_values(entry.target_price_value, entry.target_price_value)} | "
                f"{_format_opinion(entry.opinion_normalized)} | {entry.title}"
            )

    remaining = len(entries) - len(visible_entries)
    if remaining > 0:
        lines.extend(["", f"추가 {remaining}건은 생략"])

    return "\n".join(lines)


def format_stock_code_lookup_message(query: str, candidates: list[StockCodeLookupEntry]) -> str:
    header = f"종목코드 조회 ({query})"
    if not candidates:
        return "\n".join([header, "", "- 검색 결과 없음"])

    lines = [header, "", f"후보 {len(candidates)}건"]
    for candidate in candidates:
        market_suffix = f" | {candidate.market_type}" if candidate.market_type else ""
        lines.append(f"- {candidate.stock_name}({candidate.stock_code}){market_suffix}")
    return "\n".join(lines)


def format_stock_selection_message(query: str, candidates: list[StockCodeLookupEntry]) -> str:
    header = f"종목 선택 ({query})"
    if not candidates:
        return "\n".join(
            [
                header,
                "",
                "- 검색 결과 없음",
                "/종목검색 삼성전자 또는 /종목검색 005930",
            ]
        )

    lines = [header, "", f"후보 {len(candidates)}건"]
    for index, candidate in enumerate(candidates, start=1):
        market_suffix = f" | {candidate.market_type}" if candidate.market_type else ""
        lines.append(f"{index}. {candidate.stock_name}({candidate.stock_code}){market_suffix}")
    lines.extend(
        [
            "",
            "몇 번으로 선택할까요?",
            "숫자만 입력하거나 /종목검색 종목코드를 다시 입력해보세요.",
        ]
    )
    return "\n".join(lines)

from __future__ import annotations

import json

from stock_monitor.operator_review_server import render_operator_review_html


def test_program_trades_browser_explicit_lookup_and_stale_results() -> None:
    from playwright.sync_api import sync_playwright

    candidate_one = {
        "stock_code": "005930",
        "stock_name": "<img src=x onerror=window.xss=true>",
        "report_count": 2,
        "brokers": "테스트 증권",
        "why_notable": ["<svg onload=window.xss=true>", "저장 관찰 근거"],
        "stored_flow": {
            "reference_date": "2026-11-30",
            "foreign_net_buy_amount": "900719925474099312345",
            "institution_net_buy_amount": None,
        },
    }
    candidate_two = {
        "stock_code": "000660",
        "stock_name": "두 번째 종목",
        "report_count": 1,
        "brokers": "테스트 증권",
        "why_notable": [],
        "stored_flow": None,
    }
    candidate_three = {
        "stock_code": "0101N0",
        "stock_name": "혼합 코드 종목",
        "report_count": 1,
        "brokers": "테스트 증권",
        "why_notable": [],
        "stored_flow": None,
    }
    records = [
        {
            "date": "2026-11-30",
            "arbitrage": {
                "buy_volume": "900719925474099312345",
                "sell_volume": "0",
                "net_buy_volume": "900719925474099312345",
            },
            "non_arbitrage": {
                "buy_volume": "2",
                "sell_volume": "7",
                "net_buy_volume": "-5",
            },
            "total_net_buy_volume": "900719925474099312340",
        },
        {
            "date": "2026-11-27",
            "arbitrage": {
                "buy_volume": "10",
                "sell_volume": "20",
                "net_buy_volume": "-10",
            },
            "non_arbitrage": {
                "buy_volume": "4",
                "sell_volume": "1",
                "net_buy_volume": "3",
            },
            "total_net_buy_volume": "-7",
        },
    ]
    success_payload = {
        "source": "toss_openapi",
        "provider_operation": "getStockProgramTrades",
        "symbol": "005930",
        "stock_name": candidate_one["stock_name"],
        "report_business_date": "2026-11-30",
        "fetched_at_kst": "2026-12-01T09:00:00+09:00",
        "market_scope": "KRX_ONLY",
        "unit": "shares",
        "provider_finality": "unknown",
        "data_state": "SUCCESS",
        "records": records,
        "aggregates": {
            "record_count": 2,
            "first_date": "2026-11-27",
            "last_date": "2026-11-30",
            "arbitrage_net_buy_volume": "900719925474099312335",
            "non_arbitrage_net_buy_volume": "-2",
            "total_net_buy_volume": "900719925474099312333",
            "report_day_net_buy_volume": "900719925474099312340",
        },
        "report_day_record_state": "PRESENT",
    }
    no_data_payload = {
        **success_payload,
        "data_state": "NO_DATA",
        "records": [],
        "aggregates": None,
        "report_day_record_state": "MISSING",
    }
    missing_report_day_payload = {
        **success_payload,
        "data_state": "REPORT_DAY_MISSING",
        "records": [
            {**records[1], "date": "2026-10-02"},
            {**records[0], "date": "2026-10-01"},
        ],
        "aggregates": {
            "record_count": 2,
            "first_date": "2026-10-01",
            "last_date": "2026-10-02",
            "arbitrage_net_buy_volume": "900719925474099312335",
            "non_arbitrage_net_buy_volume": "-2",
            "total_net_buy_volume": "900719925474099312333",
            "report_day_net_buy_volume": None,
        },
        "report_day_record_state": "MISSING",
    }
    base_candidate = {
        "stock_code": "005930",
        "stock_name": "저장 후보",
        "observation_priority": "관찰 후보",
        "report_summary": {
            "report_count": 2,
            "source": "Naver",
            "reference_date": "2026-11-30",
            "freshness": "selected_date",
        },
        "why_notable": ["저장 근거"],
        "evidence_layers": {"primary": [], "support": []},
        "missing_information": [],
        "market_reference": {"reference_date": None, "freshness": "missing", "close_price": None},
        "flow_reference": {
            "reference_date": None,
            "status": "missing",
            "provisional": False,
            "foreign_net_buy_amount": None,
            "amount_unit": "KRW",
        },
        "news_evidence": {
            "reference_date": "2026-11-30",
            "status": "missing",
            "direct_count": 0,
            "caution_count": 0,
            "market_context_count": 0,
            "latest_collection_at": None,
        },
        "toss_baseline": {"reference_date": None, "freshness": "missing", "last_price": None},
    }
    base_payload = {
        "business_date": "2026-11-30",
        "source": "stored_review",
        "empty_state": "저장된 후보가 없습니다.",
        "candidates": [base_candidate],
        "program_trade_candidates": [candidate_one, candidate_two, candidate_three],
    }
    html = render_operator_review_html(
        "2026-11-30", investor_rankings_enabled=False, program_trades_enabled=True,
    )

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        try:
            page = browser.new_page()
            init_script = """
              window.programTradeCalls = JSON.parse(
                sessionStorage.getItem('programTradeCalls') || '[]'
              );
              window.pendingProgramTradeResponses = [];
              window.baseCalls = JSON.parse(sessionStorage.getItem('baseCalls') || '[]');
              window.__basePayload = __BASE_PAYLOAD__;
              window.fetch = (url, options = {}) => {
                if (url.startsWith('/api/operator-review?')) {
                  window.baseCalls.push({url, headers: options.headers});
                  sessionStorage.setItem('baseCalls', JSON.stringify(window.baseCalls));
                  return Promise.resolve({
                    ok: true, status: 200, json: async () => window.__basePayload,
                  });
                }
                window.programTradeCalls.push({url, headers: options.headers});
                sessionStorage.setItem('programTradeCalls', JSON.stringify(window.programTradeCalls));
                return new Promise(resolve => {
                  window.pendingProgramTradeResponses.push((status, payload) => resolve({
                    ok: status >= 200 && status < 300,
                    status,
                    json: async () => payload,
                  }));
                });
              };
              window.resolveProgramTradeResponse = (index, status, payload) =>
                window.pendingProgramTradeResponses[index](status, payload);
            """.replace("__BASE_PAYLOAD__", json.dumps(base_payload, ensure_ascii=False))
            page.add_init_script(script=init_script)
            page.route(
                "http://operator-review.test/**",
                lambda route: route.fulfill(status=200, content_type="text/html", body=html),
            )
            page.goto("http://operator-review.test/?date=2026-11-30")
            page.wait_for_function(
                "window.baseCalls?.length === 1 && document.querySelectorAll('#program-trades-symbol option').length === 4"
            )
            assert page.evaluate("window.programTradeCalls.length") == 0
            page.reload()
            page.wait_for_function(
                "window.baseCalls?.length === 2 && document.querySelectorAll('#program-trades-symbol option').length === 4"
            )
            assert page.evaluate("window.programTradeCalls.length") == 0
            assert page.locator("#cards article").count() == 1

            assert page.evaluate("window.programTradeCalls.length") == 0
            assert page.locator("#program-trades-lookup").is_disabled()
            page.evaluate("window.setProgramTradeCandidates([], 'unavailable')")
            assert "자료를 읽을 수 없습니다" in page.locator("#program-trades-status").inner_text()
            page.evaluate("window.setProgramTradeCandidates([], 'available')")
            assert "저장된 리포트 후보가 없습니다" in page.locator("#program-trades-status").inner_text()
            page.evaluate("payload => window.setProgramTradeCandidates(payload.program_trade_candidates)", base_payload)

            page.locator("#program-trades-symbol").select_option("005930")
            select = page.locator("#program-trades-symbol")
            select.focus()
            select.press("End")
            select.press("Enter")
            assert select.input_value() == "0101N0"
            assert "혼합 코드 종목 · 0101N0" in page.locator("#program-trades-candidate").inner_text()
            assert page.evaluate("window.programTradeCalls.length") == 0
            select.select_option("005930")
            candidate_text = page.locator("#program-trades-candidate").inner_text()
            assert "저장된 투자자 수급 참고" in candidate_text
            assert "900,719,925,474,099,312,345원" in candidate_text
            assert page.locator("#program-trades-candidate img").count() == 0
            assert "<img src=x onerror=window.xss=true>" in candidate_text

            button = page.locator("#program-trades-lookup")
            button.click()
            page.wait_for_function("document.getElementById('program-trades-lookup').disabled")
            page.evaluate("document.getElementById('program-trades-lookup').dispatchEvent(new Event('click'))")
            assert page.evaluate("window.programTradeCalls.length") == 1
            call = page.evaluate("window.programTradeCalls[0]")
            assert call["url"] == "/api/operator-review/program-trades?date=2026-11-30&symbol=005930"
            assert call["headers"]["X-Operator-Review-Action"] == "program-trades"

            page.evaluate(
                "([status, payload]) => window.resolveProgramTradeResponse(0, status, payload)",
                [200, success_payload],
            )
            page.wait_for_function("!document.getElementById('program-trades-results').hidden")
            assert "2개 · 2026-11-27 ~ 2026-11-30" in page.locator("#program-trades-summary").inner_text()
            assert "900,719,925,474,099,312,333주" in page.locator("#program-trades-summary").inner_text()
            assert page.locator("#program-trades-chart-report-day").get_attribute("aria-label") == "2026-11-30 리포트 발표일"
            assert "2026-11-30" in page.locator("#program-trades-rows").inner_text()
            assert "900,719,925,474,099,312,345주" in page.locator("#program-trades-rows").inner_text()
            assert page.locator("#program-trades-chart [aria-label*='순매수']").count() == 2
            assert "리포트 발표일" in page.locator("#program-trades-chart").evaluate("node => node.textContent")
            assert "KRX 거래만 집계" in page.locator("#program-trades-provenance").inner_text()

            page.locator("#program-trades-symbol").select_option("000660")
            button.click()
            page.wait_for_function("window.programTradeCalls.length === 2")
            page.locator("#program-trades-symbol").select_option("005930")
            assert button.is_disabled()
            page.evaluate(
                "([status, payload]) => window.resolveProgramTradeResponse(1, status, payload)",
                [200, success_payload],
            )
            page.wait_for_function("!document.getElementById('program-trades-lookup').disabled")
            page.wait_for_timeout(50)
            assert page.locator("#program-trades-results").is_hidden()
            assert page.locator("#program-trades-status").inner_text() == "선택된 후보의 프로그램매매 자료를 조회할 수 있습니다."

            button.click()
            page.wait_for_function("window.programTradeCalls.length === 3")
            page.locator("#business-date").evaluate(
                "node => { node.value = '2026-12-01'; node.dispatchEvent(new Event('input', {bubbles: true})); }"
            )
            assert button.is_disabled()
            assert page.locator("#program-trades-symbol").is_disabled()
            page.evaluate(
                "([status, payload]) => window.resolveProgramTradeResponse(2, status, payload)",
                [200, success_payload],
            )
            page.wait_for_timeout(50)
            assert page.locator("#program-trades-results").is_hidden()
            assert "기준일을 불러온 뒤" in page.locator("#program-trades-status").inner_text()

            page.locator("#business-date").evaluate(
                "node => { node.value = '2026-11-30'; node.dispatchEvent(new Event('input', {bubbles: true})); }"
            )
            page.locator("#program-trades-symbol").select_option("005930")
            button.click()
            page.wait_for_function("window.programTradeCalls.length === 4")
            page.evaluate(
                "([status, payload]) => window.resolveProgramTradeResponse(3, status, payload)",
                [200, no_data_payload],
            )
            page.wait_for_function("!document.getElementById('program-trades-results').hidden")
            assert page.locator("#program-trades-status").inner_text() == "프로그램매매 기록이 없습니다."
            assert page.locator("#program-trades-rows tr").count() == 0
            assert page.locator("#program-trades-chart-section").is_hidden()
            assert page.locator("#program-trades-table-section").is_hidden()

            button.click()
            page.wait_for_function("window.programTradeCalls.length === 5")
            page.evaluate(
                "([status, payload]) => window.resolveProgramTradeResponse(4, status, payload)",
                [200, missing_report_day_payload],
            )
            page.wait_for_function("!document.getElementById('program-trades-results').hidden")
            assert "리포트 기준일 기록은 없습니다" in page.locator("#program-trades-status").inner_text()
            assert "기록 없음" in page.locator("#program-trades-chart").evaluate("node => node.textContent")
            assert page.locator("#program-trades-chart-report-day").get_attribute("aria-label") == "2026-11-30 리포트 발표일"
            arbitrage_x = page.locator("#program-trades-chart .program-trades-arbitrage[aria-label]").evaluate_all(
                "nodes => nodes.map(node => Number(node.getAttribute('x')))"
            )
            assert len(arbitrage_x) == 2
            assert arbitrage_x[1] - arbitrage_x[0] > 100
            assert "관측일을 순서대로 같은 간격에 표시합니다" in page.locator("#program-trades-chart-axis-caption").inner_text()

            button.click()
            page.wait_for_function("window.programTradeCalls.length === 6")
            page.evaluate(
                "([status, payload]) => window.resolveProgramTradeResponse(5, status, payload)",
                [200, {"data_state": "NO_CANDIDATES", "records": [], "report_day_record_state": "UNKNOWN"}],
            )
            assert "저장된 리포트 후보가 없습니다" in page.locator("#program-trades-status").inner_text()
            assert page.locator("#program-trades-chart-section").is_hidden()
            assert page.locator("#program-trades-table-section").is_hidden()

            button.click()
            page.wait_for_function("window.programTradeCalls.length === 7")
            page.evaluate(
                "([status, payload]) => window.resolveProgramTradeResponse(6, status, payload)",
                [502, {"data_state": "AUTH_ERROR"}],
            )
            page.wait_for_function(
                "!document.getElementById('program-trades-lookup').disabled"
            )
            assert "Toss 인증 오류" in page.locator("#program-trades-status").inner_text()
            assert page.evaluate("window.xss === true") is False

            html = render_operator_review_html(
                "2026-11-30", investor_rankings_enabled=False, program_trades_enabled=False,
            )
            page.goto("http://operator-review.test/disabled?date=2026-11-30")
            page.wait_for_function("window.baseCalls.length === 3")
            assert page.locator("#program-trades-lookup").is_disabled()
            assert page.locator("#program-trades-status").inner_text() == "이 세션에서는 Toss 조회가 꺼져 있습니다."
            assert page.evaluate("window.programTradeCalls.length") == 7

            html = render_operator_review_html(
                None, investor_rankings_enabled=False, program_trades_enabled=True,
            )
            page.goto("http://operator-review.test/no-date")
            assert page.locator("#program-trades-lookup").is_disabled()
            assert page.locator("#program-trades-status").inner_text() == "저장된 리포트 영업일을 선택하세요."
            assert page.evaluate("window.programTradeCalls.length") == 7
        finally:
            browser.close()


def test_operator_review_ignores_stored_response_after_date_changes() -> None:
    from playwright.sync_api import sync_playwright

    payload = {
        "business_date": "2026-11-30",
        "source": "stored_review",
        "empty_state": "OLD DATE BRIEFING",
        "candidates": [],
        "program_trade_candidates": [{
            "stock_code": "005930",
            "stock_name": "OLD DATE CANDIDATE",
            "report_count": 1,
            "brokers": "테스트 증권",
            "why_notable": ["이전 날짜 근거"],
            "stored_flow": None,
        }],
    }
    html = render_operator_review_html(
        "2026-11-30", investor_rankings_enabled=False, program_trades_enabled=True,
    )
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        try:
            page = browser.new_page()
            page.add_init_script(script="""
              window.baseRequestStarted = false;
              window.resolveBaseRequest = null;
              window.fetch = () => new Promise(resolve => {
                window.baseRequestStarted = true;
                window.resolveBaseRequest = payload => resolve({
                  ok: true, status: 200, json: async () => payload,
                });
              });
            """)
            page.route(
                "http://operator-review.test/**",
                lambda route: route.fulfill(status=200, content_type="text/html", body=html),
            )
            page.goto("http://operator-review.test/?date=2026-11-30")
            page.wait_for_function(
                "window.baseRequestStarted === true && typeof window.resolveBaseRequest === 'function'",
                timeout=3000,
            )
            page.locator("#business-date").fill("2026-12-01")
            page.evaluate("""async payload => {
              window.resolveBaseRequest(payload);
              await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            }""", payload)
            assert "OLD DATE BRIEFING" not in page.locator("#cards").inner_text()
            assert page.locator("#program-trades-symbol option").count() == 1
            assert page.locator("#program-trades-lookup").is_disabled()
        finally:
            browser.close()

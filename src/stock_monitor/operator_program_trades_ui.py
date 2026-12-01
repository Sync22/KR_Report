PROGRAM_TRADES_STYLE = """
  #program-trades-review { border-block: 1px solid #34445a; padding-block: 12px; margin-block: 16px; }
  #program-trades-review h2 { margin: 0 0 8px; font-size: 1.15rem; }
  #program-trades-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
  #program-trades-symbol { font: inherit; padding: 9px 12px; border: 1px solid #34445a; border-radius: 8px; background: #182332; color: inherit; }
  #program-trades-lookup:disabled { cursor: default; opacity: .65; }
  #program-trades-status { min-height: 1.5em; }
  #program-trades-meta, #program-trades-summary { display: grid; gap: 8px; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); }
  .program-trades-fact { border-top: 1px solid #34445a; padding-top: 8px; }
  .program-trades-fact dt { color: #aab7c7; font-size: .88rem; }
  .program-trades-fact dd { margin: 3px 0 0; overflow-wrap: anywhere; }
  #program-trades-chart-scroll, #program-trades-table-scroll { max-width: 100%; overflow-x: auto; }
  #program-trades-chart-section[hidden], #program-trades-table-section[hidden] { display: none; }
  #program-trades-chart { display: block; max-width: none; }
  #program-trades-chart text { fill: #edf2f7; font: 12px Segoe UI, sans-serif; }
  .program-trades-chart-axis { stroke: #77879b; stroke-width: 1; }
  .program-trades-chart-grid { stroke: #34445a; stroke-width: 1; }
  .program-trades-chart-report-day { stroke: #f0c674; stroke-width: 2; stroke-dasharray: 5 4; }
  .program-trades-arbitrage { fill: #70c9e4; }
  .program-trades-non-arbitrage { fill: #d5a4f5; }
  #program-trades-table { border-collapse: collapse; min-width: 900px; width: 100%; font-variant-numeric: tabular-nums; }
  #program-trades-table th, #program-trades-table td { border-top: 1px solid #34445a; padding: 8px; text-align: right; white-space: nowrap; }
  #program-trades-table th:first-child, #program-trades-table td:first-child { text-align: left; }
  #program-trades-table th { color: #aab7c7; }
  #program-trades-observations { padding-left: 20px; }
  #program-trades-provenance { color: #aab7c7; font-size: .9rem; }
  @media (max-width: 560px) {
    #program-trades-review { margin-inline: -4px; }
    #program-trades-controls > label { flex-basis: 100%; }
  }
"""


PROGRAM_TRADES_HTML = """
  <section id="program-trades-review" aria-labelledby="program-trades-heading">
    <h2 id="program-trades-heading">리포트 × 프로그램매매 타임라인</h2>
    <p>선택한 리포트 후보의 KRX 프로그램매매 수량을 발표일까지 확인합니다. 거래대금과 투자자 구분은 제공되지 않으며, 장중 값은 갱신될 수 있습니다.</p>
    <div id="program-trades-controls">
      <label for="program-trades-symbol">저장된 리포트 후보</label>
      <select id="program-trades-symbol" aria-label="저장된 리포트 후보" disabled>
        <option value="">후보가 없습니다.</option>
      </select>
      <button id="program-trades-lookup" type="button" disabled>프로그램매매 10개 기록 조회</button>
    </div>
    <p id="program-trades-date"></p>
    <div id="program-trades-candidate"></div>
    <p id="program-trades-status" role="status" aria-live="polite">저장된 후보를 불러오는 중입니다.</p>
    <div id="program-trades-results" hidden>
      <dl id="program-trades-summary"></dl>
      <ul id="program-trades-observations"></ul>
      <p id="program-trades-provenance"></p>
      <section id="program-trades-chart-section" aria-labelledby="program-trades-chart-heading" hidden>
        <h3 id="program-trades-chart-heading">일별 순매수 수량</h3>
        <p>양수는 순매수, 음수는 순매도입니다. 파란 계열은 차익, 보라 계열은 비차익입니다.</p>
        <p id="program-trades-chart-axis-caption">관측일을 순서대로 같은 간격에 표시합니다.</p>
        <div id="program-trades-chart-scroll" role="region" aria-label="프로그램매매 일별 막대 차트" tabindex="0"></div>
      </section>
      <section id="program-trades-table-section" aria-labelledby="program-trades-table-heading" hidden>
        <h3 id="program-trades-table-heading">날짜별 수량</h3>
        <div id="program-trades-table-scroll" role="region" aria-label="날짜별 프로그램매매 수량 표" tabindex="0">
          <table id="program-trades-table">
            <thead><tr>
              <th scope="col">날짜</th>
              <th scope="col">차익 매수</th>
              <th scope="col">차익 매도</th>
              <th scope="col">차익 순매수</th>
              <th scope="col">비차익 매수</th>
              <th scope="col">비차익 매도</th>
              <th scope="col">비차익 순매수</th>
              <th scope="col">합계 순매수</th>
            </tr></thead>
            <tbody id="program-trades-rows"></tbody>
          </table>
        </div>
      </section>
    </div>
  </section>
"""


PROGRAM_TRADES_SCRIPT = r"""
    const programTradeEnabled = __PROGRAM_TRADES_ENABLED__;
    const programTradeSelect = document.getElementById('program-trades-symbol');
    const programTradeButton = document.getElementById('program-trades-lookup');
    const programTradeStatus = document.getElementById('program-trades-status');
    const programTradeCandidateNode = document.getElementById('program-trades-candidate');
    const programTradeResults = document.getElementById('program-trades-results');
    const programTradeSummary = document.getElementById('program-trades-summary');
    const programTradeObservations = document.getElementById('program-trades-observations');
    const programTradeProvenance = document.getElementById('program-trades-provenance');
    const programTradeChart = document.getElementById('program-trades-chart-scroll');
    const programTradeRows = document.getElementById('program-trades-rows');
    const programTradeChartSection = document.getElementById('program-trades-chart-section');
    const programTradeTableSection = document.getElementById('program-trades-table-section');
    const programTradeNumberFormat = new Intl.NumberFormat('ko-KR');
    let programTradeCandidates = [];
    let programTradeCandidate = null;
    let programTradeRequestId = 0;
    let programTradeLoading = false;

    document.getElementById('program-trades-date').textContent =
      '선택 리포트 영업일 · ' + (selectedDate || '없음');

    function programTradeText(parent, tag, value, className) {
      const node = document.createElement(tag);
      node.textContent = String(value ?? '자료 없음');
      if (className) node.className = className;
      parent.appendChild(node);
      return node;
    }

    function programTradeInteger(value) {
      if (typeof value !== 'string' || !/^-?[0-9]+$/.test(value)) {
        throw new Error('유효하지 않은 수량입니다.');
      }
      return BigInt(value);
    }

    function programTradeQuantity(value, signed = false) {
      const amount = typeof value === 'bigint' ? value : programTradeInteger(value);
      const prefix = signed && amount > 0n ? '+' : '';
      return prefix + programTradeNumberFormat.format(amount) + '주';
    }

    function programTradeStoredWon(value) {
      if (value == null || !/^-?[0-9]+$/.test(String(value))) return '자료 없음';
      return programTradeNumberFormat.format(BigInt(String(value))) + '원';
    }

    function clearProgramTradeResults() {
      programTradeResults.hidden = true;
      programTradeChartSection.hidden = true;
      programTradeTableSection.hidden = true;
      programTradeSummary.replaceChildren();
      programTradeObservations.replaceChildren();
      programTradeProvenance.textContent = '';
      programTradeChart.replaceChildren();
      programTradeRows.replaceChildren();
    }

    function invalidateProgramTradeRequest() {
      programTradeRequestId += 1;
      clearProgramTradeResults();
      updateProgramTradeButton();
    }

    function updateProgramTradeButton() {
      programTradeSelect.disabled = input.value !== selectedDate || !programTradeCandidates.length;
      programTradeButton.disabled = !programTradeEnabled || !selectedDate
        || input.value !== selectedDate || !programTradeCandidate || programTradeLoading;
      programTradeButton.textContent = programTradeLoading
        ? '프로그램매매 조회 중…' : '프로그램매매 10개 기록 조회';
    }

    function renderProgramTradeCandidate(candidate) {
      programTradeCandidateNode.replaceChildren();
      if (!candidate) return;
      const title = programTradeText(programTradeCandidateNode, 'h3',
        candidate.stock_name + ' · ' + candidate.stock_code);
      title.id = 'program-trades-candidate-heading';
      const metadata = document.createElement('p');
      metadata.className = 'meta';
      metadata.textContent = '리포트 기준일 ' + selectedDate
        + ' · 리포트 ' + String(candidate.report_count ?? '자료 없음') + '건'
        + ' · ' + String(candidate.brokers || '증권사 자료 없음');
      programTradeCandidateNode.appendChild(metadata);
      const reasons = Array.isArray(candidate.why_notable)
        ? candidate.why_notable.filter(Boolean) : [candidate.why_notable].filter(Boolean);
      if (reasons.length) {
        programTradeText(programTradeCandidateNode, 'p', '저장 관찰 근거 · ' + reasons.join(' · '));
      }
      const flow = candidate.stored_flow;
      if (flow) {
        const amounts = [
          ['외국인', flow.foreign_net_buy_amount],
          ['기관', flow.institution_net_buy_amount],
        ].filter(([, amount]) => amount != null);
        const stored = amounts.length
          ? amounts.map(([name, amount]) => name + ' ' + programTradeStoredWon(amount)).join(' · ')
          : '자료 없음';
        programTradeText(programTradeCandidateNode, 'p',
          '저장된 투자자 수급 참고 · ' + String(flow.reference_date || '기준일 없음')
            + ' · KRW ' + stored + ' · 프로그램매매와 별도 자료', 'meta');
      } else {
        programTradeText(programTradeCandidateNode, 'p', '저장된 투자자 수급 참고 · 자료 없음', 'meta');
      }
    }

    function programTradeFact(parent, label, value) {
      const wrapper = document.createElement('div');
      wrapper.className = 'program-trades-fact';
      programTradeText(wrapper, 'dt', label);
      programTradeText(wrapper, 'dd', value);
      parent.appendChild(wrapper);
    }

    function renderProgramTradeChart(records, reportDate, reportDayState) {
      const svgNamespace = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(svgNamespace, 'svg');
      const ascending = [...records].sort((first, second) => first.date.localeCompare(second.date));
      const reportDayIndex = ascending.findIndex(record => record.date === reportDate);
      const reportDayPresent = reportDayState === 'PRESENT' && reportDayIndex >= 0;
      const slotCount = ascending.length + (reportDayPresent ? 0 : 1);
      const width = Math.max(700, (slotCount - 1) * 90 + 130);
      const height = 260;
      const left = 54;
      const right = width - 30;
      const baseline = 128;
      const maxBarHeight = 74;
      const xForSlot = slot => slotCount === 1
        ? (left + right) / 2
        : left + slot * (right - left) / (slotCount - 1);
      const values = ascending.flatMap(record => [
        programTradeInteger(record.arbitrage.net_buy_volume),
        programTradeInteger(record.non_arbitrage.net_buy_volume),
      ]);
      const maximum = values.reduce((current, amount) => {
        const absolute = amount < 0n ? -amount : amount;
        return absolute > current ? absolute : current;
      }, 0n);
      svg.setAttribute('id', 'program-trades-chart');
      svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
      svg.setAttribute('width', String(width));
      svg.setAttribute('height', String(height));
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', '차익과 비차익의 일별 순매수량 및 리포트 발표일');
      const chartTitle = document.createElementNS(svgNamespace, 'title');
      chartTitle.textContent = '일별 순매수 수량. 위쪽은 순매수, 아래쪽은 순매도입니다.';
      svg.appendChild(chartTitle);
      const grid = document.createElementNS(svgNamespace, 'line');
      grid.setAttribute('x1', String(left));
      grid.setAttribute('x2', String(right));
      grid.setAttribute('y1', String(baseline));
      grid.setAttribute('y2', String(baseline));
      grid.setAttribute('class', 'program-trades-chart-axis');
      svg.appendChild(grid);
      const zeroLabel = document.createElementNS(svgNamespace, 'text');
      zeroLabel.setAttribute('x', String(left - 8));
      zeroLabel.setAttribute('y', String(baseline + 4));
      zeroLabel.setAttribute('text-anchor', 'end');
      zeroLabel.textContent = '0 기준';
      svg.appendChild(zeroLabel);
      const legend = [
        ['program-trades-arbitrage', '차익'],
        ['program-trades-non-arbitrage', '비차익'],
      ];
      legend.forEach(([className, label], index) => {
        const sample = document.createElementNS(svgNamespace, 'rect');
        sample.setAttribute('x', String(left + index * 82));
        sample.setAttribute('y', '8');
        sample.setAttribute('width', '12');
        sample.setAttribute('height', '12');
        sample.setAttribute('class', className);
        svg.appendChild(sample);
        const text = document.createElementNS(svgNamespace, 'text');
        text.setAttribute('x', String(left + 17 + index * 82));
        text.setAttribute('y', '19');
        text.textContent = label;
        svg.appendChild(text);
      });
      ascending.forEach((record, index) => {
        const center = xForSlot(index);
        const series = [
          ['arbitrage', '차익', 'program-trades-arbitrage', record.arbitrage.net_buy_volume, -16],
          ['non_arbitrage', '비차익', 'program-trades-non-arbitrage', record.non_arbitrage.net_buy_volume, 4],
        ];
        series.forEach(([, label, className, rawValue, offset]) => {
          const amount = programTradeInteger(rawValue);
          const absolute = amount < 0n ? -amount : amount;
          const barHeight = maximum === 0n || absolute === 0n ? 0
            : Math.max(1, Number(absolute * BigInt(maxBarHeight) / maximum));
          const bar = document.createElementNS(svgNamespace, 'rect');
          const x = center + offset;
          const y = amount > 0n ? baseline - barHeight : baseline;
          bar.setAttribute('x', String(x));
          bar.setAttribute('y', String(y));
          bar.setAttribute('width', '12');
          bar.setAttribute('height', String(barHeight));
          bar.setAttribute('class', className);
          bar.setAttribute('tabindex', '0');
          bar.setAttribute('aria-label', record.date + ' ' + label + ' '
            + (amount > 0n ? '순매수 ' : amount < 0n ? '순매도 ' : '보합 ')
            + programTradeQuantity(amount, true));
          const title = document.createElementNS(svgNamespace, 'title');
          title.textContent = bar.getAttribute('aria-label');
          bar.appendChild(title);
          svg.appendChild(bar);
        });
        const tick = document.createElementNS(svgNamespace, 'text');
        tick.setAttribute('x', String(center));
        tick.setAttribute('y', String(height - 14));
        tick.setAttribute('text-anchor', 'middle');
        tick.textContent = record.date.slice(5);
        tick.setAttribute('aria-label', record.date);
        svg.appendChild(tick);
      });
      const marker = document.createElementNS(svgNamespace, 'line');
      const reportDaySlot = reportDayPresent ? reportDayIndex : ascending.length;
      const markerX = xForSlot(reportDaySlot);
      marker.setAttribute('id', 'program-trades-chart-report-day');
      marker.setAttribute('x1', String(markerX));
      marker.setAttribute('x2', String(markerX));
      marker.setAttribute('y1', '28');
      marker.setAttribute('y2', String(height - 28));
      marker.setAttribute('class', 'program-trades-chart-report-day');
      marker.setAttribute('aria-label', reportDate + ' 리포트 발표일');
      svg.appendChild(marker);
      const markerLabel = document.createElementNS(svgNamespace, 'text');
      markerLabel.setAttribute('x', String(markerX - 5));
      markerLabel.setAttribute('text-anchor', 'end');
      markerLabel.setAttribute('y', '36');
      markerLabel.textContent = reportDayPresent ? '리포트 발표일'
        : reportDayState === 'MISSING' ? '리포트일 · 기록 없음' : '리포트일 · 기록 상태 확인 불가';
      svg.appendChild(markerLabel);
      if (!reportDayPresent) {
        const reportTick = document.createElementNS(svgNamespace, 'text');
        reportTick.setAttribute('x', String(markerX));
        reportTick.setAttribute('y', String(height - 14));
        reportTick.setAttribute('text-anchor', 'middle');
        reportTick.textContent = reportDate.slice(5);
        reportTick.setAttribute('aria-label', reportDate);
        svg.appendChild(reportTick);
      }
      const xAxis = document.createElementNS(svgNamespace, 'line');
      xAxis.setAttribute('x1', String(left));
      xAxis.setAttribute('x2', String(right));
      xAxis.setAttribute('y1', String(height - 34));
      xAxis.setAttribute('y2', String(height - 34));
      xAxis.setAttribute('class', 'program-trades-chart-axis');
      svg.appendChild(xAxis);
      programTradeChart.replaceChildren(svg);
    }

    function renderProgramTradeResults(payload) {
      const records = Array.isArray(payload.records) ? payload.records : [];
      if (payload.data_state === 'INVALID_RESPONSE') throw new Error('Toss 응답 검증에 실패했습니다.');
      if (payload.data_state === 'NO_CANDIDATES') {
        programTradeResults.hidden = false;
        programTradeChartSection.hidden = true;
        programTradeTableSection.hidden = true;
        programTradeSummary.replaceChildren();
        programTradeFact(programTradeSummary, '조회 기록', '자료 없음');
        programTradeFact(programTradeSummary, '리포트 기준일 기록', '확인할 수 없음');
        programTradeStatus.textContent = '선택한 영업일에 저장된 리포트 후보가 없습니다.';
        programTradeProvenance.textContent = '';
        return;
      }
      if (records.some(record => record.date > payload.report_business_date)) {
        throw new Error('리포트 기준일 이후의 자료가 포함되어 있습니다.');
      }
      programTradeResults.hidden = false;
      programTradeSummary.replaceChildren();
      programTradeObservations.replaceChildren();
      programTradeRows.replaceChildren();
      const aggregate = payload.aggregates;
      if (!records.length) {
        programTradeChartSection.hidden = true;
        programTradeTableSection.hidden = true;
        programTradeFact(programTradeSummary, '조회 기록', '자료 없음');
        const reportDayText = payload.report_day_record_state === 'MISSING'
          ? '기록 없음' : '확인할 수 없음';
        programTradeFact(programTradeSummary, '리포트 기준일 기록', reportDayText);
        programTradeStatus.textContent = '프로그램매매 기록이 없습니다.';
      } else {
        programTradeChartSection.hidden = false;
        programTradeTableSection.hidden = false;
        const dates = records.map(record => record.date).sort();
        programTradeFact(programTradeSummary, '조회 기록', records.length + '개 · ' + dates[0] + ' ~ ' + dates.at(-1));
        programTradeFact(programTradeSummary, '차익 순매수 합계',
          programTradeQuantity(aggregate.arbitrage_net_buy_volume, true));
        programTradeFact(programTradeSummary, '비차익 순매수 합계',
          programTradeQuantity(aggregate.non_arbitrage_net_buy_volume, true));
        programTradeFact(programTradeSummary, '프로그램 순매수 합계',
          programTradeQuantity(aggregate.total_net_buy_volume, true));
        const reportDayText = payload.report_day_record_state === 'PRESENT'
          ? programTradeQuantity(aggregate.report_day_net_buy_volume, true)
          : payload.report_day_record_state === 'MISSING' ? '기록 없음' : '확인할 수 없음';
        programTradeFact(programTradeSummary, '리포트 기준일 순매수', reportDayText);
        programTradeStatus.textContent = payload.data_state === 'REPORT_DAY_MISSING'
          ? '과거 기록은 있으나 리포트 기준일 기록은 없습니다.'
          : '프로그램매매 조회를 완료했습니다.';
        if (records.length < 10) {
          programTradeText(programTradeObservations, 'li', '조회 기록이 10개 미만입니다.');
        }
        if (aggregate.arbitrage_net_buy_volume !== '0'
          && aggregate.non_arbitrage_net_buy_volume !== '0'
          && (programTradeInteger(aggregate.arbitrage_net_buy_volume) > 0n)
            !== (programTradeInteger(aggregate.non_arbitrage_net_buy_volume) > 0n)) {
          programTradeText(programTradeObservations, 'li', '조회 기간에 차익·비차익 순매수 방향이 서로 다릅니다.');
        }
        records.forEach(record => {
          const row = document.createElement('tr');
          const values = [
            record.date,
            programTradeQuantity(record.arbitrage.buy_volume),
            programTradeQuantity(record.arbitrage.sell_volume),
            programTradeQuantity(record.arbitrage.net_buy_volume, true),
            programTradeQuantity(record.non_arbitrage.buy_volume),
            programTradeQuantity(record.non_arbitrage.sell_volume),
            programTradeQuantity(record.non_arbitrage.net_buy_volume, true),
            programTradeQuantity(record.total_net_buy_volume, true),
          ];
          values.forEach((value, index) => programTradeText(row, index ? 'td' : 'th', value));
          if (row.firstElementChild.tagName === 'TH') row.firstElementChild.scope = 'row';
          programTradeRows.appendChild(row);
        });
        renderProgramTradeChart(records, payload.report_business_date, payload.report_day_record_state);
      }
      const fetched = payload.fetched_at_kst ? ' · 화면 조회 ' + payload.fetched_at_kst : '';
      programTradeProvenance.textContent = '출처 Toss Open API · getStockProgramTrades · KRX 거래만 집계'
        + ' · 단위 주 · 확정 시각 미제공' + fetched;
    }

    function programTradeErrorMessage(error) {
      return ({
        AUTH_ERROR: 'Toss 인증 오류. 세션의 토큰을 확인하세요.',
        PERMISSION_DENIED: 'Toss API 접근 권한을 확인하세요.',
        RATE_LIMITED: 'Toss 조회 제한 · ' + (error.retry_after_seconds || 1) + '초 후 다시 조회하세요.',
        LOOKUP_BUSY: '다른 Toss 조회가 진행 중입니다.',
        INVALID_RESPONSE: 'Toss 응답의 날짜 또는 수량 검증에 실패했습니다.',
        INVALID_REQUEST: '프로그램매매 조회 조건을 확인하세요.',
        NOT_CANDIDATE: '선택한 종목이 저장된 리포트 후보에 없습니다.',
        STORED_DATA_UNAVAILABLE: '선택 날짜의 저장 후보를 읽을 수 없습니다.',
        DISABLED: '이 세션에서는 Toss 조회가 꺼져 있습니다.',
        PROVIDER_ERROR: 'Toss API 오류로 조회할 수 없습니다.',
      })[error.data_state] || '프로그램매매 자료를 조회할 수 없습니다.';
    }

    const programTradeErrorStates = new Set([
      'AUTH_ERROR', 'PERMISSION_DENIED', 'RATE_LIMITED', 'LOOKUP_BUSY',
      'INVALID_RESPONSE', 'INVALID_REQUEST', 'NOT_CANDIDATE',
      'STORED_DATA_UNAVAILABLE', 'DISABLED', 'PROVIDER_ERROR',
    ]);

    function setProgramTradeCandidates(candidates, availability = 'available') {
      invalidateProgramTradeRequest();
      programTradeCandidates = (Array.isArray(candidates) ? candidates : []).slice(0, 10);
      programTradeCandidate = null;
      programTradeSelect.replaceChildren(new Option('종목을 선택하세요.', ''));
      programTradeCandidates.forEach(candidate => {
        const option = new Option(candidate.stock_name + ' · ' + candidate.stock_code, candidate.stock_code);
        programTradeSelect.appendChild(option);
      });
      programTradeSelect.disabled = programTradeCandidates.length === 0;
      renderProgramTradeCandidate(null);
      programTradeStatus.textContent = availability === 'unavailable'
        ? '저장된 후보 자료를 읽을 수 없습니다.'
        : availability === 'no-date'
          ? '저장된 리포트 영업일을 선택하세요.'
          : !programTradeEnabled
            ? '이 세션에서는 Toss 조회가 꺼져 있습니다.'
            : programTradeCandidates.length
              ? '후보를 선택한 뒤 조회 버튼을 누르면 Toss 자료를 요청합니다.'
              : '선택한 영업일에 저장된 리포트 후보가 없습니다.';
      updateProgramTradeButton();
    }

    window.setProgramTradeCandidates = setProgramTradeCandidates;

    programTradeSelect.addEventListener('change', () => {
      invalidateProgramTradeRequest();
      programTradeCandidate = programTradeCandidates.find(
        candidate => candidate.stock_code === programTradeSelect.value,
      ) || null;
      renderProgramTradeCandidate(programTradeCandidate);
      programTradeStatus.textContent = !programTradeEnabled
        ? '이 세션에서는 Toss 조회가 꺼져 있습니다.'
        : programTradeCandidate
          ? '선택된 후보의 프로그램매매 자료를 조회할 수 있습니다.'
          : '저장된 리포트 후보를 선택하세요.';
      updateProgramTradeButton();
    });

    input.addEventListener('input', () => {
      invalidateProgramTradeRequest();
      programTradeSelect.value = '';
      programTradeCandidate = null;
      renderProgramTradeCandidate(null);
      programTradeStatus.textContent = !programTradeEnabled
        ? '이 세션에서는 Toss 조회가 꺼져 있습니다.'
        : input.value === selectedDate
          ? '저장된 후보를 선택하세요.' : '기준일을 불러온 뒤 후보를 선택하세요.';
      updateProgramTradeButton();
    });

    programTradeButton.addEventListener('click', async () => {
      if (programTradeButton.disabled || !programTradeCandidate) return;
      programTradeLoading = true;
      const requestId = ++programTradeRequestId;
      const requestedDate = selectedDate;
      const requestedSymbol = programTradeCandidate.stock_code;
      updateProgramTradeButton();
      clearProgramTradeResults();
      programTradeStatus.textContent = '프로그램매매를 조회하는 중입니다.';
      try {
        const params = new URLSearchParams({date: requestedDate, symbol: requestedSymbol});
        const response = await fetch('/api/operator-review/program-trades?' + params, {
          headers: {Accept: 'application/json', 'X-Operator-Review-Action': 'program-trades'},
        });
        const payload = await response.json();
        if (requestId !== programTradeRequestId || input.value !== requestedDate
          || programTradeCandidate?.stock_code !== requestedSymbol) return;
        if (!response.ok || programTradeErrorStates.has(payload.data_state)) {
          programTradeStatus.textContent = programTradeErrorMessage(payload);
          return;
        }
        renderProgramTradeResults(payload);
      } catch (error) {
        if (requestId === programTradeRequestId && input.value === requestedDate
          && programTradeCandidate?.stock_code === requestedSymbol) {
          programTradeResults.hidden = true;
          programTradeStatus.textContent = error?.message === '유효하지 않은 수량입니다.'
            ? error.message : '프로그램매매 자료를 조회할 수 없습니다.';
        }
      } finally {
        programTradeLoading = false;
        updateProgramTradeButton();
      }
    });

    updateProgramTradeButton();
    if (!programTradeEnabled) {
      programTradeStatus.textContent = '이 세션에서는 Toss 조회가 꺼져 있습니다.';
    } else if (!selectedDate) {
      programTradeStatus.textContent = '저장된 리포트 영업일을 선택하세요.';
    }
"""

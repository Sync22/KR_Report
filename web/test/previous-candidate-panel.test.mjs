import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

function text(node) {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (typeof node.type === "function") return text(node.type(node.props));
  return `${node.props?.href ?? ""}${text(node.props?.children)}`;
}

function nodes(node, type, result = []) {
  if (node === null || node === undefined) return result;
  if (Array.isArray(node)) { node.forEach((item) => nodes(item, type, result)); return result; }
  if (typeof node !== "object") return result;
  if (node.type === type) result.push(node);
  nodes(node.props?.children, type, result);
  return result;
}

async function loadPanel() {
  const sourceUrl = new URL("../src/components/server/previous-candidate-panel.tsx", import.meta.url);
  const source = readFileSync(sourceUrl, "utf8");
  let compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  compiled = compiled
    .replace('import "server-only";', "")
    .replace(
      'import Link from "next/link";',
      'const Link = ({ href, children, ...props }) => globalThis.__trackingJsx("a", { href, ...props, children });',
    )
    .replace(
      'from "react/jsx-runtime"',
      'from "' + new URL("../node_modules/react/jsx-runtime.react-server.js", import.meta.url).href + '"',
    );
  const moduleUrl = "data:text/javascript;base64," + Buffer.from(compiled).toString("base64");
  return (await import(moduleUrl)).default;
}

test("previous-candidate panel reports origins and links stored reasons to each dated stock", async () => {
  globalThis.__trackingJsx = (type, props) => ({ type, props });
  try {
    const Panel = await loadPanel();
    const panel = Panel({
      detail: false,
      tracking: {
        date: "2026-12-01",
        previous_date: "2026-11-30",
        current_origin: "RECONSTRUCTED",
        previous_origin: "CAPTURED",
        today_top2: [{ stock_code: "005930", stock_name: "삼성전자" }],
        changes: [{
          stock_code: "000660", stock_name: "SK하이닉스", state: "CONTINUED",
          previous_date: "2026-11-30", current_date: "2026-12-01",
          previous_rank: 1, current_rank: 3, today_selected: false,
          selection_status: "TOP2_REMOVED",
          evidence_changes: ["TARGET_CONFLICT"],
          lifecycle: "TRACKING",
          data_gaps: ["EXCLUSION_UNEXPLAINED"],
          evidence_level: "RECONSTRUCTED",
          summary: "동일 증권사 목표가 상향과 하향이 엇갈립니다.",
          reasons: ["DISPLACED_BY_NEW_CANDIDATE", "DATA_INCOMPLETE"],
          explanations: [
            { label: "어제 관찰한 이유", text: "전일 증권사 목표가 범위 하향", dates: ["2026-11-30"] },
            { label: "오늘 달라진 사실", text: "A증권 목표가 100원에서 110원 상향", dates: ["2026-11-30", "2026-12-01"] },
            { label: "Top2 변화", text: "오늘 Top2에서 제외됐습니다.", dates: ["2026-11-30", "2026-12-01"] },
            { label: "확인되지 않은 자료", text: "Top2 제외 원인을 재현할 수 없습니다.", dates: ["2026-12-01"] },
            { label: "다음 확인", text: "같은 증권사 목표가와 수집 시각을 확인합니다", dates: [] },
          ],
        }],
        unavailable_reason: null,
      },
    });
    const markup = text(panel);
    assert.equal(panel.props["aria-labelledby"], "previous-candidate-heading");
    assert.match(markup, /이전 관찰 후보의 변화/);
    assert.match(markup, /저장 자료로 재구성/);
    assert.doesNotMatch(markup, /오늘 Top2에서 제외됐습니다/);
    assert.match(markup, /오늘 Top2 제외/);
    assert.match(markup, /동일 증권사 목표가 상향과 하향이 엇갈립니다\./);
    assert.match(markup, /근거 확인 · 저장 자료 재구성 · 선정 제외 원인 미확인/);
    assert.equal(markup.match(/선정 제외 원인 미확인/g)?.length, 1);
    assert.doesNotMatch(markup, /오늘 판단 기록의 Top2/);
    assert.equal(markup.match(/근거 2026-11-30/g)?.length, 1);
    assert.equal(markup.match(/근거 2026-12-01/g)?.length, 1);
    assert.match(markup, /세부 근거 확인/);
    assert.match(markup, /목표가 상충/);
    assert.match(markup, /Top2 제외 원인을 재현할 수 없습니다/);
    assert.ok(markup.includes('/daily/2026-11-30/stocks/000660'));
    assert.ok(markup.includes('/daily/2026-12-01/stocks/000660'));
    assert.match(markup, /근거 2026-12-01/);
    const mainDetails = nodes(panel, "details");
    assert.equal(mainDetails.length, 1);
    assert.equal(mainDetails[0].props.open, undefined);

    const unavailable = text(Panel({ tracking: {
      date: "2026-12-01", previous_date: null, current_origin: "RECONSTRUCTED",
      previous_origin: null, today_top2: [], changes: [], unavailable_reason: "MISSING_PRIOR_DECISION",
    } }));
    assert.match(unavailable, /전일 판단 기록 없음/);
    assert.match(unavailable, /기준 자료 부재를 약화로 처리하지 않음/);

    const watchPanel = Panel({ headingId: "watch-previous-candidate-heading", detail: true, tracking: {
      date: "2026-12-01", previous_date: "2026-11-30", current_origin: null,
      previous_origin: "CAPTURED", today_top2: [], unavailable_reason: "MISSING_CURRENT_DECISION",
      changes: [{
        stock_code: "000660", stock_name: "SK하이닉스", state: "UNDETERMINED",
        selection_status: "TOP2_UNKNOWN", evidence_changes: ["EVIDENCE_COMPARISON_UNAVAILABLE"],
        lifecycle: "LIFECYCLE_UNDETERMINED", data_gaps: ["CURRENT_DECISION_UNAVAILABLE"],
        evidence_level: "UNAVAILABLE", summary: "오늘 판단 기록이 없어 비교할 수 없습니다.",
        reasons: ["DATA_INCOMPLETE", "UNDETERMINED"],
        previous_date: "2026-11-30", current_date: "2026-12-01",
        previous_rank: 1, current_rank: null, today_selected: null,
        explanations: [
          { label: "어제 관찰한 이유", text: "저장된 리포트 집중 근거", dates: ["2026-11-30"] },
          { label: "오늘 달라진 사실", text: "오늘 판단 기록이 없습니다.", dates: ["2026-12-01"] },
          { label: "Top2 변화", text: "선정 상태를 확인할 수 없습니다.", dates: ["2026-12-01"] },
          { label: "확인되지 않은 자료", text: "당일 결정 자료가 없습니다.", dates: ["2026-12-01"] },
          { label: "다음 확인", text: "다음 수집 기록을 확인합니다.", dates: ["2026-12-01"] },
        ],
      }],
    } });
    assert.equal(watchPanel.props["aria-labelledby"], "watch-previous-candidate-heading");
    const missingCurrent = text(watchPanel);
    assert.match(missingCurrent, /오늘 Top2 미확인/);
    assert.match(missingCurrent, /오늘 판단 자료 없음/);
    assert.match(missingCurrent, /저장된 리포트 집중 근거/);
    assert.doesNotMatch(missingCurrent, /TOP2_UNKNOWN|LIFECYCLE_UNDETERMINED|EVIDENCE_COMPARISON_UNAVAILABLE/);
    assert.match(missingCurrent, /종료 여부 미확정/);
    assert.equal(nodes(watchPanel, "details")[0].props.open, true);

    assert.equal(Panel({ tracking: null }), null);
  } finally {
    delete globalThis.__trackingJsx;
  }
});

test("Watch selects one multi-day episode and distinguishes INITIAL from partial CLOSE", async () => {
  globalThis.__trackingJsx = (type, props) => ({ type, props });
  try {
    const Panel = await loadPanel();
    const checkpoint = {
      business_date: "2026-06-04",
      origin: "CAPTURED",
      decision_as_of: "2026-06-04T16:00:00+09:00",
      selection_status: "TOP2_REMOVED",
      selection_rank: 3,
      evidence_changes: ["TARGET_RAISED"],
      data_gaps: [],
      evidence_level: "CAPTURED",
      capture_outcome: "COMPLETE",
      data_completeness: { reports: "COMPLETE", news: "COMPLETE", toss_price: "PARTIAL", toss_flow: "NOT_RECORDED", close_snapshot: "NOT_RECORDED" },
      summary: "동일 증권사 목표가가 상향됐습니다.",
      details: [{ label: "오늘 달라진 사실", text: "A증권 목표가 660000원 → 700000원", dates: ["2026-01-21", "2026-06-04"] }],
      receipt_times: [{ kind: "REPORT", received_at: "2026-06-04T15:00:00+09:00" }],
      close_origin: "CAPTURED",
      close_decision_as_of: "2026-06-04T20:05:00+09:00",
      close_receipt_times: [{ kind: "PRICE", received_at: "2026-06-04T20:00:00+09:00" }],
      report_count: 1,
      close_capture_outcome: "PARTIAL",
      close_data_completeness: { reports: "COMPLETE", news: "PARTIAL", toss_price: "COMPLETE", toss_flow: "PARTIAL", close_snapshot: "PARTIAL" },
      close_top2_status: "TOP2_RETAINED",
      close_initial_comparison: {
        initial_decision_id: "decision-1",
        status: "COMPARED",
        initial_top2: ["128940", "000660"],
        close_top2: ["000660", "128940"],
        added: [],
        removed: [],
        order_changed: true,
      },
    };
    const hanmi = {
      observation_id: "128940:2026-01-21",
      stock_code: "128940",
      stock_name: "한미약품",
      started_on: "2026-01-21",
      start_origin: "CAPTURED",
      start_rank: 1,
      start_reason: ["증권사 리포트"],
      latest_selected_on: "2026-06-04",
      latest_selected_rank: 1,
      last_evidence_date: "2026-06-04",
      last_evidence_origin: "CAPTURED",
      selected_date_status: "TOP2_UNKNOWN",
      last_evidence_date: "2026-06-04",
      selected_date_status: "TOP2_UNKNOWN",
      baseline_comparison_date: "2026-06-04",
      baseline_comparison: {
        evidence_changes: ["TARGET_RAISED"],
        data_gaps: [],
        evidence_level: "CAPTURED",
        summary: "동일 증권사 목표가가 상향됐습니다.",
        details: [],
      },
      lifecycle: "TRACKING",
      ended_on: null,
      closure_reason: null,
      selection_status: "TOP2_REMOVED",
      evidence_level: "CAPTURED",
      summary: "동일 증권사 목표가가 상향됐습니다.",
      checkpoints: [checkpoint],
    };
    const other = {
      ...hanmi,
      observation_id: "271560:2026-02-12",
      stock_code: "271560",
      stock_name: "오리온",
      started_on: "2026-02-12",
      start_origin: "CAPTURED",
      latest_selected_on: "2026-06-02",
      last_evidence_date: "2026-06-02",
      last_evidence_origin: "CAPTURED",
      selected_date_status: "TOP2_UNKNOWN",
      last_evidence_date: "2026-06-02",
      selected_date_status: "TOP2_UNKNOWN",
      baseline_comparison_date: null,
      baseline_comparison: null,
      checkpoints: [{ ...checkpoint, business_date: "2026-06-02", close_capture_outcome: null, close_data_completeness: null, close_initial_comparison: null }],
    };
    const tracking = {
      date: "2026-06-05",
      previous_date: "2026-06-04",
      current_origin: "CAPTURED",
      previous_origin: "CAPTURED",
      today_top2: [],
      changes: [],
      observations: [hanmi, other],
      unavailable_reason: null,
    };
    const watchPanel = Panel({ tracking, detail: true, selectedObservationId: hanmi.observation_id });
    const markup = text(watchPanel);
    assert.match(markup, /한미약품 \(128940\)/);
    assert.match(markup, /선정 당시 대비/);
    assert.match(markup, /최초 선정 기록 당시 자료/);
    assert.match(markup, /최근 Top2 포함 06\.04 · 선택일 06\.05 Top2 미확인 · 마지막 근거일 06\.04/);
    assert.match(markup, /추적 중 · 종료 미확인/);
    assert.match(markup, /660000원 → 700000원/);
    assert.match(markup, /CLOSE 당시 기록 · 부분 완료/);
    assert.match(markup, /INITIAL 완료 · 보고서 완료 · 뉴스 완료 · Toss 가격 부분 완료 · Toss 수급 미기록 · 마감 미기록/);
    assert.match(markup, /종가 Top2 포함/);
    assert.match(markup, /Toss 수급 부분 완료 · 마감 부분 완료/);
    assert.match(markup, /INITIAL과 CLOSE 비교 · 종가 순서 변경/);
    assert.match(markup, /보고서 수신/);
    assert.match(markup, /CLOSE 가격 수신/);
    assert.ok(markup.includes(new Intl.DateTimeFormat("ko-KR", {
      dateStyle: "short", timeStyle: "short", timeZone: "Asia/Seoul",
    }).format(new Date("2026-06-04T15:00:00+09:00"))));
    assert.equal(markup.match(/660000원 → 700000원/g)?.length, 1);
    assert.ok(markup.includes("observation=128940%3A2026-01-21"));
    const mainPanel = Panel({ tracking, detail: false });
    const mainMarkup = text(mainPanel);
    assert.match(mainMarkup, /한미약품/);
    assert.match(mainMarkup, /오리온/);
    assert.match(mainMarkup, /최근 Top2 포함 06\.04 · 선택일 06\.05 Top2 미확인 · 마지막 근거일 06\.04/);
    assert.match(mainMarkup, /목표가 상향/);
    assert.doesNotMatch(mainMarkup, /660000원 → 700000원/);
    const reconstructedPanel = Panel({ tracking: {
      ...tracking,
      observations: [{
        ...hanmi,
        start_origin: "RECONSTRUCTED",
        last_evidence_origin: "RECONSTRUCTED",
        checkpoints: [{
          ...checkpoint,
          close_origin: "RECONSTRUCTED",
          close_decision_as_of: null,
          close_capture_outcome: null,
          close_data_completeness: null,
        }],
      }],
    }, detail: true });
    assert.match(text(reconstructedPanel), /CLOSE 저장 자료 재구성/);
    assert.match(text(reconstructedPanel), /최초 선정 저장 자료로 재구성/);
    assert.match(text(reconstructedPanel), /마지막 저장 근거일 06\.04/);
    assert.doesNotMatch(text(reconstructedPanel), /CLOSE 저장 자료 재구성 · 완료/);
    const endedPanel = Panel({ tracking: {
      ...tracking,
      observations: [{
        ...hanmi,
        lifecycle: "EXPLICITLY_ENDED",
        ended_on: "2026-06-04",
        closure_reason: "명시적 종료 확인",
        selected_date_status: "TOP2_RETAINED",
      }],
    }, detail: true });
    assert.match(text(endedPanel), /선택일 06\.05 Top2 포함/);
    assert.match(text(endedPanel), /명시적 관찰 종료/);
    assert.match(text(endedPanel), /종료 확인 2026-06-04 · 명시적 종료 확인/);
  } finally {
    delete globalThis.__trackingJsx;
  }
});

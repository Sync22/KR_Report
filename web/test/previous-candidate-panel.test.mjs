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
    assert.match(missingCurrent, /생애주기 미확정/);
    assert.equal(nodes(watchPanel, "details")[0].props.open, true);

    assert.equal(Panel({ tracking: null }), null);
  } finally {
    delete globalThis.__trackingJsx;
  }
});

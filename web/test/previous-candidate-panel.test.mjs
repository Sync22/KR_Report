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
          reasons: ["DISPLACED_BY_NEW_CANDIDATE", "DATA_INCOMPLETE"],
          explanations: [
            { label: "관찰 이유", text: "전일 증권사 목표가 상향", dates: ["2026-11-30"] },
            { label: "오늘 달라진 점", text: "신규 후보가 Top2에 포함됐습니다", dates: ["2026-12-01"] },
            { label: "확인 공백", text: "오늘 종목 수급 저장 자료가 없습니다", dates: ["2026-12-01"] },
            { label: "Top2 변화", text: "오늘 Top2 밖", dates: ["2026-11-30", "2026-12-01"] },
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
    assert.match(markup, /선정 순위와 실제 근거 변화는 별도/);
    assert.match(markup, /오늘 판단 기록의 Top2/);
    assert.match(markup, /2026-11-30.*Top2/);
    assert.match(markup, /2026-12-01.*Top2 밖/);
    assert.match(markup, /종목 수급 저장 자료가 없습니다/);
    assert.ok(markup.includes('/daily/2026-11-30/stocks/000660'));
    assert.ok(markup.includes('/daily/2026-12-01/stocks/000660'));
    assert.ok(markup.includes('/daily/2026-12-01/stocks/005930'));
    assert.match(markup, /다음 확인 2026-12-01/);

    const unavailable = text(Panel({ tracking: {
      date: "2026-12-01", previous_date: null, current_origin: "RECONSTRUCTED",
      previous_origin: null, today_top2: [], changes: [], unavailable_reason: "MISSING_PRIOR_DECISION",
    } }));
    assert.match(unavailable, /전일 판단 기록 없음/);
    assert.match(unavailable, /기준 자료 부재를 약화로 처리하지 않음/);

    const watchPanel = Panel({ headingId: "watch-previous-candidate-heading", tracking: {
      date: "2026-12-01", previous_date: "2026-11-30", current_origin: null,
      previous_origin: "CAPTURED", today_top2: [], unavailable_reason: "MISSING_CURRENT_DECISION",
      changes: [{
        stock_code: "000660", stock_name: "SK하이닉스", state: "UNDETERMINED",
        reasons: ["DATA_INCOMPLETE", "UNDETERMINED"],
        previous_date: "2026-11-30", current_date: "2026-12-01",
        previous_rank: 1, current_rank: null, today_selected: null,
        explanations: [{ label: "어제 관찰한 이유", text: "저장된 리포트 집중 근거", dates: ["2026-11-30"] }],
      }],
    } });
    assert.equal(watchPanel.props["aria-labelledby"], "watch-previous-candidate-heading");
    const missingCurrent = text(watchPanel);
    assert.match(missingCurrent, /오늘 선정 자료 없음/);
    assert.match(missingCurrent, /오늘 판단 자료 없음/);
    assert.match(missingCurrent, /저장된 리포트 집중 근거/);

    assert.equal(Panel({ tracking: null }), null);
  } finally {
    delete globalThis.__trackingJsx;
  }
});

import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { evaluateTargetObservation, targetTradingDaysAfter, targetWindowEnd } from "../src/server/target-observation.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const fixture = JSON.parse(readFileSync(resolve(root, "tests/fixtures/target_observation_contract.json"), "utf8"));

test("shared Python and Next target observation contract fixtures", () => {
  assert.ok(fixture.cases.length >= 32);
  const names = new Set(fixture.cases.map((item) => item.name));
  for (const required of [
    "D0 preopen",
    "missing session retains D2",
    "August 17 holiday",
    "confirmed suspension",
    "intraday D0 ambiguous high",
    "after-close publication",
    "missing high qualifying close",
    "missing high low close leaves first unknowable",
    "complete verified D20",
    "expired D20 with gap",
    "D0 closes at target baseline",
    "decision excludes later receipt",
    "later missing session does not change verified first crossing",
  ]) assert.ok(names.has(required), `missing shared fixture: ${required}`);
  for (const item of fixture.cases) {
    const actual = evaluateTargetObservation(item.input);
    for (const [key, expected] of Object.entries(item.expected)) {
      assert.deepEqual(actual[key], expected, `${item.name}: ${key}`);
    }
  }
});

test("Python and Next return the same complete contract for shared fixtures", () => {
  const localPython=resolve(root, ".venv/Scripts/python.exe");
  const python = spawnSync(existsSync(localPython) ? localPython : "python", ["-c", String.raw`
import json, sys
from stock_monitor.analysis.target_observation import evaluate_target_observation
fixture = json.load(open(sys.argv[1], encoding="utf-8"))
print(json.dumps([evaluate_target_observation(case["input"]) for case in fixture["cases"]], ensure_ascii=False))
`, resolve(root, "tests/fixtures/target_observation_contract.json")], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PYTHONPATH: resolve(root, "src"), PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(python.status, 0, python.stderr || python.error?.message);
  const pythonResults = JSON.parse(python.stdout);
  const nextResults = fixture.cases.map((item) => evaluateTargetObservation(item.input));
  assert.deepEqual(nextResults, pythonResults);
});

test("D+20 is a proposed session window and includes the August 17, 2026 closure", () => {
  assert.equal(targetTradingDaysAfter("2026-08-14", "2026-08-14"), 0);
  assert.equal(targetTradingDaysAfter("2026-08-14", "2026-08-17"), 0);
  assert.equal(targetTradingDaysAfter("2026-08-14", "2026-08-18"), 1);
  assert.equal(targetWindowEnd("2026-08-14", 20), "2026-09-14");
});
test("target contract uses the same published holiday set regardless of runtime overrides", () => {
  const previous = process.env.STOCK_MONITOR_HOLIDAYS;
  try {
    process.env.STOCK_MONITOR_HOLIDAYS = "2026-08-18";
    assert.equal(targetWindowEnd("2026-08-14", 1), "2026-08-18");
  } finally {
    if (previous === undefined) delete process.env.STOCK_MONITOR_HOLIDAYS;
    else process.env.STOCK_MONITOR_HOLIDAYS = previous;
  }
});

test("target calendar limits coverage without estimating the next year's sessions", () => {
  assert.equal(targetWindowEnd("2024-04-09", 1), "2024-04-11");
  assert.equal(targetWindowEnd("2025-01-24", 1), "2025-01-31");
  assert.equal(targetWindowEnd("2026-12-30", 0), "2026-12-30");
  assert.equal(targetWindowEnd("2026-12-30", 1), null);
  assert.equal(targetTradingDaysAfter("2026-12-30", "2027-01-04"), null);
  assert.equal(targetWindowEnd("2027-01-04", 0), null);
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { comparePreviousCandidates } from "../src/domain/candidate-change.ts";
import { sealCandidateDecision } from "../src/server/candidate-decision-ledger.ts";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/candidate-interpretation-review.json", import.meta.url), "utf8"));

function review(date) {
  const evidence = fixture.cases.find(({ current }) => current.business_date === date);
  assert.ok(evidence, date);
  const changes = comparePreviousCandidates(sealCandidateDecision(evidence.previous), sealCandidateDecision(evidence.current), date);
  return { evidence, changes: new Map(changes.map((row) => [row.stock_code, row])) };
}

function details(change) {
  return [change.summary, ...change.explanations.map((line) => line.text)].join(" ");
}

function checkCompactFact(change) {
  assert.ok(change.summary);
  assert.doesNotMatch(change.summary, /Top2|관찰 생애주기/i);
}

function checkAbsent(change) {
  assert.equal(change.selection_status, "TOP2_REMOVED");
  assert.ok(change.data_gaps.includes("CURRENT_POPULATION_ABSENT"));
  assert.ok(change.data_gaps.includes("EXCLUSION_UNEXPLAINED"));
  assert.ok(!change.data_gaps.includes("COLLECTION_FAILED"));
  assert.deepEqual(change.evidence_changes, ["EVIDENCE_COMPARISON_UNAVAILABLE"]);
  assert.notEqual(change.lifecycle, "EXPLICITLY_ENDED");
  assert.equal(change.evidence_level, "UNAVAILABLE");
  checkCompactFact(change);
  assert.match(change.summary, /후보 (?:모집단|집합|목록|행)/);
}

test("2026-11-16 distinguishes HMM's absence from DoubleU Games' conflicting broker changes", () => {
  const { evidence, changes } = review("2026-11-16");
  assert.ok(!evidence.current.population.some((row) => row.stock_code === "011200"));
  checkAbsent(changes.get("011200"));
  const mixed = changes.get("192080");
  assert.equal(mixed.selection_status, "TOP2_REMOVED");
  assert.ok(mixed.evidence_changes.includes("TARGET_CONFLICT"));
  assert.ok(mixed.data_gaps.includes("EXCLUSION_UNEXPLAINED"));
  assert.equal(mixed.evidence_level, "RECONSTRUCTED");
  checkCompactFact(mixed);
  assert.match(details(mixed), /SK증권.*62,?000.*74,?000/);
  assert.match(details(mixed), /신한투자증권.*110,?000.*84,?000/);
  assert.doesNotMatch(details(mixed), /근거 (?:강화|약화)/);
});

test("2026-11-24 does not imply failed collection or weaker evidence from two absent rows", () => {
  const { evidence, changes } = review("2026-11-24");
  for (const code of ["271560", "095570"]) {
    assert.ok(!evidence.current.population.some((row) => row.stock_code === code));
    checkAbsent(changes.get(code));
  }
});

test("2026-06-04 keeps Hanmi's ranking separate from a revised target and Olix's lifecycle", () => {
  const { evidence, changes } = review("2026-06-04");
  assert.equal(evidence.previous.business_date, "2026-06-02");
  const hanmi = changes.get("128940");
  assert.equal(hanmi.selection_status, "TOP2_RETAINED");
  assert.ok(hanmi.evidence_changes.includes("TARGET_RAISED"));
  checkCompactFact(hanmi);
  assert.match(details(hanmi), /미래에셋증권.*660,?000.*700,?000/);
  const olix = changes.get("226950");
  assert.equal(olix.selection_status, "TOP2_REMOVED");
  assert.notEqual(olix.lifecycle, "EXPLICITLY_ENDED");
  assert.doesNotMatch(details(olix), /관찰 유지|근거 유지/);
});

import assert from "node:assert/strict";
import test from "node:test";
import { sectorOperatorWindow } from "../src/server/toss-sector-operator.ts";
const n = "a".repeat(64);
const env = { STOCK_MONITOR_SECTOR_OPERATOR_NONCE: n, STOCK_MONITOR_SECTOR_OPERATOR_MARKET: "US",
  STOCK_MONITOR_SECTOR_OPERATOR_FROM: "2026-12-14T14:30:00Z", STOCK_MONITOR_SECTOR_OPERATOR_UNTIL: "2026-12-14T15:00:00Z" };
const clock = Date.parse("2026-12-14T14:45:00Z");
const h = (extra={}) => new Headers({host:"127.0.0.1:8780", "x-kr-sector-operator":n, ...extra});
test("only armed local operator headers and approved market window permit a grant", (t) => {
  t.mock.timers.enable({apis:["Date"],now:clock});
  const us=sectorOperatorWindow(h(), "US", clock, env);
  const kr=sectorOperatorWindow(h(), "KR", clock, {...env, STOCK_MONITOR_SECTOR_OPERATOR_MARKET:"KR"});
  assert.match(us.approvalId,/^[a-f0-9]{64}$/);
  assert.match(kr.approvalId,/^[a-f0-9]{64}$/);
  assert.notEqual(us.approvalId,kr.approvalId);
  assert.doesNotThrow(us.assertOpen);
  t.mock.timers.setTime(clock+3600000);
  assert.throws(us.assertOpen,/closed/);
  for (const headers of [new Headers({host:"127.0.0.1:8780"}), h({host:"public.example.invalid"}), h({"x-forwarded-for":"203.0.113.7"}),
    h({"cf-connecting-ip":"127.0.0.1"}),h({"purpose":"prefetch"}),h({"sec-fetch-site":"same-origin"}),h({"x-kr-sector-operator":"b".repeat(64)})]) {
    assert.equal(sectorOperatorWindow(headers, "US", clock, env), undefined);
  }
  assert.equal(sectorOperatorWindow(h(), "KR", clock, env), undefined);
  assert.equal(sectorOperatorWindow(h(), "US", clock, {}), undefined);
  assert.equal(sectorOperatorWindow(h(), "US", clock + 3600000, env), undefined);
});
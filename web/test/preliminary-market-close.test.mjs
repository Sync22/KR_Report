import test from "node:test";
import assert from "node:assert/strict";
import { parsePreliminaryClose, closeMetric, closeWrap, closeRefreshTimes } from "../src/domain/preliminary-market-close.ts";
const date = "2026-12-08";
const at = (clock) => Date.parse(`${date}T${clock}:00+09:00`);
const sample = { version: 1, date, kospi: { value: -1.2, capturedAt: "2026-12-08T16:05:00+09:00" },
  kosdaq: null, foreignFlow: { value: 0, capturedAt: "2026-12-08T16:05:00+09:00", sourceAt: "2026-12-08T15:50:00+09:00" } };

test("same-day provisional is kept even when final hasn't arrived, but exact final wins per field", () => {
  const p = parsePreliminaryClose(sample, date, at("20:50"));
  assert.equal(closeMetric(null, p.kospi).kind, "preliminary");
  assert.deepEqual(closeMetric(0, p.kospi), { kind: "saved", value: 0 });
  assert.equal(closeMetric(null, p.foreignFlow).value, 0);
  assert.equal(closeMetric(null, p.kosdaq), null);
  assert.equal(parsePreliminaryClose(sample, "2026-12-09", at("20:50")), null);
  assert.equal(parsePreliminaryClose(sample, date, at("16:04")).kospi, null);
});

test("wrap labels evidence and does not insert a fabricated missing market metric", () => {
  assert.equal(closeWrap(-1.2, null, 0), "코스피 하락 · 코스피 외국인 순매매 0원");
  assert.equal(closeWrap(null, null, null), null);
  assert.equal(closeWrap(1, -1, null), "코스피 상승·코스닥 하락");
  assert.ok(closeRefreshTimes(date, 0).every((time) => time >= at("16:06")));
});

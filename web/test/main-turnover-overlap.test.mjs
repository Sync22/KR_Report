import assert from "node:assert/strict";
import test from "node:test";
import { readTurnoverOverlap } from "../src/domain/turnover-overlap.ts";
import { readDailyTurnoverOverlap } from "../src/server/daily-market-commentary.ts";

const date = "2026-12-09";
const now = new Date("2026-12-09T12:30:00+09:00");
const code = "064400";
const row = { stock_code: code, stock_name: "LG씨엔에스", market: "KOSPI", current_price: 62000, trade_amount: 123456789, trade_time: "2026-12-09T12:29:00+09:00", stock_end_type: "stock" };
const base = { business_date: date, stocks: [{ stock_code: code, stock_name: row.stock_name, mention_count: 1 }],
  priority_candidate_evidence: { rows: [{ selected: true, stock_code: "005930" }] },
  market_commentary: { business_date: date, same_day_report_status: { business_date: date, can_overlap_intraday_market_top: true } } };

test("non-Top2 overlap is visible, marked separately, with no separate Top2 quote fetch", async () => {
  let reads = 0, quotes = 0;
  const deps = { now, clock: () => 100, timezone: "Asia/Seoul", delaySeconds: 0,
    fetchPage: async (market) => { reads++; return market === "KOSPI" ? [row] : []; },
    fetchQuote: async () => { quotes++; throw Error("must not fetch"); } };
  const responses = await Promise.all([readDailyTurnoverOverlap(base, date, deps), readDailyTurnoverOverlap(base, date, deps)]);
  assert.equal(reads, 2);
  assert.equal(quotes, 0);
  const view = readTurnoverOverlap(responses[0], date, ["005930"]);
  assert.deepEqual(view.items.map(x => [x.code, x.name, x.top2, x.mentions]), [[code, "LG씨엔에스", false, 1]]);
  assert.equal(readTurnoverOverlap(responses[1], date, [code]).items[0].top2, true);
  assert.equal(readTurnoverOverlap(responses[1], date, []).items.length, 1);
  assert.deepEqual(base.priority_candidate_evidence.rows, [{ selected: true, stock_code: "005930" }]);
});

test("prior dates, midnight placeholder and duplicate symbols are not promoted to today's overlap", () => {
  const item = { ...row, rank: 3, mention_count: 1 };
  const payload = { date, checkedAt: "2026-12-09T12:30:00+09:00", partial: false,
    items: [item, item, { ...item, stock_code: "005930", trade_time: "2026-12-08T23:59:00+09:00" },
      { ...item, stock_code: "000660", trade_time: "2026-12-09T00:00:00+09:00" }] };
  assert.deepEqual(readTurnoverOverlap(payload, date, []).items.map(x => x.code), [code]);
  assert.equal(readTurnoverOverlap(payload, "2026-12-08", []), null);
});

test("compact overlap does not request rankings before open or after close", async () => {
  const fail = async () => assert.fail("out-of-session upstream fetch");
  for (const at of ["08:59:59", "15:30:00"]) assert.equal(await readDailyTurnoverOverlap(base, date,
    { now: new Date(date+"T"+at+"+09:00"), fetchPage: fail }), null);
});

test("the real LG snapshot shape keeps an OPEN ranking with no source timestamp, separately labeled", async () => {
  const p = {
    date, checkedAt: "2026-12-09T12:37:39+09:00", partial: false,
    items: [
      { ...row, market_status: "OPEN", trade_time: null, rank: 18, mention_count: 1, trade_amount: 166836000000 },
      { ...row, stock_code:"000660", market_status: "CLOSE", trade_time: null, rank: 1, mention_count: 3 },
    ],
  };
  const result = readTurnoverOverlap(p, date, ["051370", "090460"]);
  assert.deepEqual(result.items.map(item => [item.code, item.tradedAt]), [[code, null]]);
  assert.equal(result.partial, true);
});

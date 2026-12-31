import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSectorRefresh, sectorSessions } from "../src/server/toss-sector-refresh.ts";
import { readSectorBoard } from "../src/server/toss-sectors.ts";

const date = "2026-12-14";
const winter = { startTime: "2026-12-14T23:30:00+09:00", endTime: "2026-12-15T06:00:00+09:00" };
function calendar(market, interval = winter) {
  const day = (date, regularMarket) => market === "US"
    ? { date, dayMarket: null, preMarket: null, regularMarket, afterMarket: null }
    : { date, integrated: regularMarket ? { regularMarket } : null };
  return { today: day(date, interval), previousBusinessDay: day("2026-12-11", null), nextBusinessDay: day("2026-12-15", null) };
}

function scenario(t) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-14T23:59:00+09:00") });
  const dir = mkdtempSync(join(tmpdir(), "sector-refresh-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const calls = [];
  function reply(result) { return { result, rateLimit: { limit: "5" } }; }
  const client = {
    hasExistingToken: async () => true,
    async getSectorCalendar(market, requestedDate) {
      calls.push(["calendar", market, requestedDate]);
      return reply(calendar(market, market === "US" ? winter : null));
    },
    async getSectorCatalog() { calls.push(["catalog"]); return reply({ sectors: [] }); },
    async getSectorRankings(input) { calls.push(["ranking", input.marketCountry, input.duration, input.type]); return reply({ rankings: [] }); },
  };
  return { dir, calls, client, refresh: createSectorRefresh(client, dir) };
}

test("US runs without a KR read, coalesces concurrent clicks and keeps its trading day across KST midnight", async t => {
  const { dir, calls, refresh } = scenario(t);
  const first = refresh("US");
  assert.equal(first, refresh("US"));
  assert.equal(await first, "updated");
  assert.deepEqual(calls[0], ["calendar", "US", date]);
  assert.equal(calls.filter(([k]) => k === "ranking").length, 12);
  assert.ok(calls.every(([,market]) => !market || market === "US"));
  assert.equal(calls.filter(([k,m,d])=>k==="ranking"&&m==="US"&&d==="6mo").length,2);
  assert.equal(await refresh("KR"), "closed");
  assert.ok(!readdirSync(dir).some(file => file.startsWith("KR-")));
  t.mock.timers.tick(2 * 60_000);
  assert.equal(await refresh("US"), "cached");
  assert.equal(calls.filter(([k]) => k === "ranking").length, 12);
  t.mock.timers.tick(14 * 60_000);
  assert.equal(await refresh("US"), "updated");
  assert.equal(calls.filter(([k]) => k === "ranking").length, 24);
  assert.equal(calls.filter(([k,m]) => k === "calendar" && m === "US").length, 1);
  const board = readSectorBoard({market:"US"}, dir);
  assert.equal(board.tradingDate, date);
  assert.equal(board.comparisons.size, 6);
  const saved = JSON.parse(readFileSync(join(dir,"US-1d-TOP_GAINERS.json"),"utf8"));
  assert.equal(saved.tradingDate, date);
});

test("missing token, closed market and unavailable calendar are distinct", async t => {
  const { client, calls, refresh } = scenario(t);
  client.hasExistingToken = async () => false;
  assert.equal(await refresh("US"), "no_session");
  assert.deepEqual(calls, []);
  client.hasExistingToken = async () => true;
  assert.equal(await refresh("KR"), "closed");
  client.getSectorCalendar = async () => ({ result: {}, rateLimit: {} });
  assert.equal(await refresh("US"), "calendar_error");
});

test("401 has no retry and does not block the other market's independent check", async t => {
  const { client, calls, refresh } = scenario(t);
  client.getSectorCatalog = async () => { calls.push(["401"]); throw Object.assign(new Error(), {statusCode:401}); };
  assert.equal(await refresh("US"), "unauthorized");
  assert.equal(await refresh("US"), "unauthorized");
  assert.equal(await refresh("KR"), "closed");
  assert.deepEqual(calls.map(([kind]) => kind), ["calendar","401","calendar"]);
});

test("KR uses integrated hours and US uses the provider's offset, including half days and summer time", () => {
  const early = {startTime:"2026-12-14T22:30:00+09:00",endTime:"2026-12-15T02:00:00+09:00"};
  const us = calendar("US", early);
  us.nextBusinessDay.dayMarket = { startTime: "2026-12-15T10:00:00+09:00", endTime: "2026-12-15T18:00:00+09:00" };
  const intervals = sectorSessions("US", date, us);
  assert.equal(intervals[0].end, Date.parse(early.endTime));
  assert.equal(intervals[1].tradingDate,"2026-12-15");
  assert.deepEqual(sectorSessions("KR",date,calendar("KR",null)), []);
  const kr = calendar("KR",null);
  kr.today.integrated = {afterMarket:{ startTime:"2026-12-14T15:40:00+09:00",endTime:"2026-12-14T20:00:00+09:00" }};
  assert.equal(sectorSessions("KR",date,kr)[0].end, Date.parse("2026-12-14T11:00:00Z"));
  assert.throws(() => sectorSessions("US",date,calendar("US",{startTime:"bad",endTime:"bad"})));
});

test("KR can refresh on its own without a US calendar or a market-context request", async t => {
  const { client, calls, refresh, dir } = scenario(t);
  t.mock.timers.setTime(Date.parse("2026-12-14T10:00:00+09:00"));
  client.getSectorCalendar = async market => {
    assert.equal(market, "KR");
    return { result: calendar(market, { startTime: "2026-12-14T09:00:00+09:00", endTime: "2026-12-14T15:30:00+09:00" }), rateLimit: {} };
  };
  assert.equal(await refresh("KR"), "updated");
  assert.equal(calls.filter(([k,m]) => k === "ranking" && m === "KR").length, 12);
  assert.ok(!readdirSync(dir).some(file => file.startsWith("US-")));
  t.mock.timers.setTime(Date.parse("2026-12-14T15:30:00+09:00"));
  assert.equal(await refresh("KR"), "closed");
});

test("429 respects the provider delay, does not retry, and preserves the first completed file", async t => {
  const { client, calls, refresh, dir } = scenario(t);
  client.getSectorRankings = async () => {
    calls.push(["rate-limited"]);
    throw Object.assign(new Error(), { statusCode: 429, retryAfter: "180" });
  };
  assert.equal(await refresh("US"), "limited");
  t.mock.timers.tick(90_000);
  assert.equal(await refresh("US"), "limited");
  assert.equal(calls.filter(([key]) => key === "rate-limited").length, 1);
  assert.deepEqual(readdirSync(dir), ["catalog.json"]);
});

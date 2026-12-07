import assert from "node:assert/strict";
import test from "node:test";

import * as route from "../src/app/api/toss-top2-intraday-prices/route.ts";
import { isTop2PriceOld, isTop2PriceSnapshot, TOP2_PRICE_INTERVAL_MS } from "../src/domain/top2-intraday-prices.ts";
import { readTossOpenApiConfig, TossOpenApiClient } from "../src/server/toss-openapi.ts";
import { currentTop2PriceSession, top2PriceSession, TossTop2IntradayPricesService } from "../src/server/toss-top2-intraday-prices.ts";

const date = "2026-12-07";
const symbols = ["005930", "000660"];
const at = (time) => Date.parse(date + "T" + time + "+09:00");
const config = readTossOpenApiConfig({
  STOCK_MONITOR_TOSS_OPENAPI_LIVE_ENABLED: "true",
  STOCK_MONITOR_TOSS_OPENAPI_CLIENT_ID: "mock-only-id",
  STOCK_MONITOR_TOSS_OPENAPI_CLIENT_SECRET: "mock-only-secret",
});
const accessToken = () => Response.json({ access_token: "mock-only-token", token_type: "Bearer", expires_in: 3_600 });

function quote(symbol, lastPrice, timestamp, currency = "KRW") {
  return { symbol, lastPrice, timestamp, currency };
}

function harness(upstream, options = {}) {
  let now = at("09:00:01");
  let latest = date;
  let activeSymbols = symbols;
  const calls = [];
  const client = new TossOpenApiClient(options.config ?? config, async (input) => {
    const url = new URL(input);
    calls.push(url.pathname);
    if (url.pathname === "/oauth2/token") return options.token ? options.token() : accessToken();
    assert.equal(url.pathname, "/api/v1/prices");
    assert.equal(url.searchParams.get("symbols"), activeSymbols.join(","));
    return upstream(now);
  }, () => now);
  const service = new TossTop2IntradayPricesService(client,
    () => ({ latestBusinessDate: latest, symbols: activeSymbols }), () => now);
  return {
    service, calls, now: () => now,
    setTime: (value) => { now = value; },
    setLatest: (value) => { latest = value; },
    setSymbols: (value) => { activeSymbols = value; },
  };
}

test("auto KRX gate independently checks local date, holidays, late opens, close and latest selection", async () => {
  const h = harness(() => Response.json({ result: [] }));
  for (const time of ["08:59:59", "15:30:00", "15:30:01"]) {
    h.setTime(at(time));
    assert.equal((await h.service.getPrices(date)).status, "ineligible");
  }
  h.setTime(at("10:00:00"));
  assert.equal((await h.service.getPrices("2026-12-04")).status, "ineligible");
  h.setLatest("2026-12-08");
  assert.equal((await h.service.getPrices(date)).status, "ineligible");
  h.setLatest(null);
  assert.equal((await h.service.getPrices(date)).status, "ineligible");
  h.setLatest(date);
  h.setSymbols([]);
  assert.equal((await h.service.getPrices(date)).status, "ineligible");
  assert.equal(h.calls.length, 0);
  for (const day of ["2026-12-05", "2026-12-25", "2026-12-31", "2027-01-04"]) {
    h.setTime(Date.parse(day + "T10:00:00+09:00"));
    h.setLatest(day);
    h.setSymbols(symbols);
    assert.equal(top2PriceSession(day), null);
    assert.equal((await h.service.getPrices(day)).status, "ineligible");
  }
  const before = process.env.STOCK_MONITOR_HOLIDAYS;
  try {
    process.env.STOCK_MONITOR_HOLIDAYS = date;
    assert.equal(top2PriceSession(date), null);
  } finally {
    if (before === undefined) delete process.env.STOCK_MONITOR_HOLIDAYS;
    else process.env.STOCK_MONITOR_HOLIDAYS = before;
  }
  assert.equal(top2PriceSession("2026-11-19").start, Date.parse("2026-11-19T10:00:00+09:00"));
  assert.equal(top2PriceSession("2026-01-02").start, Date.parse("2026-01-02T10:00:00+09:00"));
  assert.equal(currentTop2PriceSession(date, new Date(at("08:59:59"))).start, at("09:00:00"));
  assert.equal(currentTop2PriceSession(date, new Date("2026-12-08T00:00:00+09:00")), null);
  assert.equal(h.calls.length, 0);

  h.setLatest(date);
  h.setTime(at("09:00:00"));
  await h.service.getPrices(date);
  h.setTime(at("15:29:59"));
  await h.service.getPrices(date);
  assert.deepEqual(h.calls, ["/oauth2/token", "/api/v1/prices", "/oauth2/token", "/api/v1/prices"]);
});

test("concurrent tabs share one price request, support partial quotes and do not extend TTL on hits", async () => {
  let finish;
  const h = harness(() => new Promise((resolve) => { finish = resolve; }));
  const calls = Array.from({ length: 12 }, () => h.service.getPrices(date));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.calls, ["/oauth2/token", "/api/v1/prices"]);
  finish(Response.json({ result: [
    quote("005930", "71100", date + "T09:00:00+09:00"),
    quote("000660", 220000, "2026-12-04T15:29:00+09:00"),
  ] }));
  const results = await Promise.all(calls);
  assert.ok(results.every((result) => JSON.stringify(result) === JSON.stringify(results[0])));
  assert.deepEqual(results[0], { date, status: "ok", prices: [{
    symbol: "005930", price: 71100, fetchedAt: "2026-12-07T00:00:01.000Z", providerAsOf: "2026-12-07T00:00:00.000Z", stale: false,
  }] });
  assert.equal(isTop2PriceSnapshot(results[0], date, symbols), true);
  assert.equal(isTop2PriceSnapshot(results[0], "2026-12-04", symbols), false);
  assert.equal(isTop2PriceSnapshot(results[0], date, ["000660"]), false);

  h.setTime(at("09:05:00"));
  assert.equal((await h.service.getPrices(date)).prices[0].stale, true);
  assert.equal(isTop2PriceOld(results[0].prices[0], h.now()), true);
  h.setTime(at("09:05:01"));
  const request = h.service.getPrices(date);
  await new Promise((resolve) => setImmediate(resolve));
  finish(Response.json({ result: [quote("000660", "222500", null)] }));
  const next = await request;
  assert.equal(next.prices[0].stale, true);
  assert.equal(next.prices[1].providerAsOf, null);
  assert.equal(next.prices[1].price, 222500);
  assert.equal(h.calls.length, 3);
});

test("empty results, invalid and future quotes, and changed selection never invent a price", async () => {
  let response = [quote("005930", "0", null), quote("000660", 1234, date + "T15:30:00+09:00")];
  const h = harness(() => Response.json({ result: response }));
  assert.deepEqual(await h.service.getPrices(date), { date, status: "unavailable", prices: [] });
  response = [quote("005930", "70000", null), quote("005930", 71000, null)];
  h.setTime(h.now() + TOP2_PRICE_INTERVAL_MS);
  assert.deepEqual((await h.service.getPrices(date)).prices, []);
  response = [quote("005930", "70000", null), quote("000660", 100, null, "USD")];
  h.setTime(h.now() + TOP2_PRICE_INTERVAL_MS);
  assert.deepEqual((await h.service.getPrices(date)).prices.map((price) => price.symbol), ["005930"]);
  h.setSymbols(["000660", "035420"]);
  assert.deepEqual((await h.service.getPrices(date)).prices, []);
  assert.equal(h.calls.length, 4, "selection change cannot bypass the shared five-minute rate limit");
});

test("a failed refresh keeps same-session context stale, honors Retry-After, and does not retry 401 immediately", async () => {
  let failure = 0;
  const h = harness(() => failure ? new Response(null, { status: failure, headers: { "retry-after": "600" } })
    : Response.json({ result: [quote("005930", 71200, date + "T09:00:00+09:00")] }));
  await h.service.getPrices(date);
  failure = 429;
  h.setTime(at("09:05:01"));
  const failures = await Promise.all(Array.from({ length: 10 }, () => h.service.getPrices(date)));
  assert.ok(failures.every((result) => result.status === "unavailable" && result.prices[0].stale));
  assert.equal(h.calls.length, 3);
  h.setTime(at("09:14:59"));
  await h.service.getPrices(date);
  assert.equal(h.calls.length, 3);
  failure = 401;
  h.setTime(at("09:15:01"));
  await h.service.getPrices(date);
  assert.equal(h.calls.length, 4, "no second price request or token exchange on 401");
  for (let attempt = 0; attempt < 4; attempt += 1) await h.service.getPrices(date);
  assert.equal(h.calls.length, 4);
  h.setTime(Date.parse("2026-12-08T09:01:00+09:00"));
  h.setLatest("2026-12-08");
  assert.deepEqual((await h.service.getPrices("2026-12-08")).prices, []);
});

test("token completion after close cannot start prices; a late provider response cannot surface an open-session price", async () => {
  let finish;
  const h = harness(() => { throw new Error("price call after close"); }, {
    token: () => new Promise((resolve) => { finish = resolve; }),
  });
  h.setTime(at("15:29:59"));
  const initial = h.service.getPrices(date);
  h.setTime(at("15:30:00"));
  finish(accessToken());
  assert.equal((await initial).status, "ineligible");
  assert.deepEqual(h.calls, ["/oauth2/token"]);

  let finishPrice;
  const h2 = harness(() => new Promise((resolve) => { finishPrice = resolve; }));
  h2.setTime(at("15:29:59"));
  const pending = h2.service.getPrices(date);
  await new Promise((resolve) => setImmediate(resolve));
  h2.setTime(at("15:30:01"));
  finishPrice(Response.json({ result: [quote("005930", 71300, date + "T15:29:59+09:00")] }));
  assert.equal((await pending).status, "ineligible");
});

test("auto GET rejects caller-selected symbols and never fetches on HEAD", async () => {
  const url = "http://localhost/api/toss-top2-intraday-prices?date=";
  assert.equal((await route.GET(new Request(url + date + "&symbol=000660"))).status, 400);
  assert.equal((await route.GET(new Request(url + "2026-02-30"))).status, 400);
  assert.equal(route.HEAD().status, 405);
  assert.equal(route.OPTIONS().status, 405);
  const disabled = await route.GET(new Request(url + "2026-12-05"));
  assert.equal(disabled.headers.get("cache-control"), "no-store");
  assert.deepEqual(await disabled.json(), { date: "2026-12-05", prices: [], status: "ineligible" });
});

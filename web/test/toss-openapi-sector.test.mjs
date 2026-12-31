import assert from "node:assert/strict";
import test from "node:test";
import { TossOpenApiClient, TossOpenApiError, mainTossClient } from "../src/server/toss-openapi.ts";
import { TossMarketContextService } from "../src/server/toss-market-context.ts";

import {approvedFixture,testGrantJournal} from "./approved-toss-fixture.mjs";

const config = {
  clientId: "mock-client",
  clientSecret: "mock-secret",
  liveEnabled: true,
  baseUrl: "https://openapi.tossinvest.com",
  timeoutSeconds: 2,
  configured: true,
};

function jsonResponse(result, status = 200) {
  return new Response(JSON.stringify(status === 200 ? { result } : { message: "discarded" }), {
    status,
    headers: { "content-type": "application/json", "x-ratelimit-limit": "5", "x-ratelimit-remaining": "4" },
  });
}

function makeFetch(handler) {
  const calls = [];
  return {
    calls,
    fetch: async (input, init) => {
      const url = new URL(String(input));
      calls.push({ url, init });
      return handler(url, init);
    },
  };
}

function responseFor(url) {
  if (url.pathname === "/oauth2/token") return new Response(JSON.stringify({
    access_token: "mock-access-token", expires_in: 3600, token_type: "Bearer",
  }), { headers: { "content-type": "application/json" } });
  if (url.pathname === "/api/v1/prices") return jsonResponse([]);
  if (url.pathname === "/api/v1/market-calendar/US") return jsonResponse({
    today: { date: "2026-07-10", integrated: { regularMarket: { startTime: "2026-07-10T09:30:00-04:00", endTime: "2026-07-10T16:00:00-04:00" } } },
    previousBusinessDay: { date: "2026-07-09", integrated: null },
    nextBusinessDay: { date: "2026-07-13", integrated: null },
  });
  if (url.pathname === "/api/v1/sectors") return jsonResponse({ sectors: [
    { sectorId: "100", name: "IT", depth: 0, parentSectorId: null },
  ] });
  if (url.pathname === "/api/v1/sectors/rankings") return jsonResponse({ rankings: [
    { rank: 1, sectorId: "100", name: "IT", changeRate: "0.01", tradingAmount: "200", marketCapitalization: null, currency: "KRW" },
  ] });
  if (url.pathname === "/api/v1/sectors/100") return jsonResponse({
    sectorId: "100", name: "IT", depth: 0, parentSectorId: null, summary: null,
    performance: { changeRates: ["1d", "1w", "1mo", "3mo", "6mo", "1y"].map(duration => ({ duration, changeRate: null })) },
  });
  if (url.pathname === "/api/v1/sectors/100/stocks") return jsonResponse({ stocks: [
    { symbol: "005930", name: "Samsung", volume: "1", tradingAmount: null, marketCapitalization: "1000", currency: "KRW" },
  ] });
  if (url.pathname === "/api/v1/sectors/100/etfs") return jsonResponse({ etfs: [{ symbol: "091160", name: "Semiconductor ETF" }] });
  return jsonResponse({});
}

async function clientWithExistingToken(t,fetchHandler = responseFor) {
  const mocked = makeFetch(fetchHandler);
  const client = new TossOpenApiClient(config, mocked.fetch,Date.now,testGrantJournal(t));
  assert.equal(await client.ensureSectorOperatorSession(approvedFixture),true);
  await client.getPrices(["005930"]);
  return { client, calls: mocked.calls };
}

test("sector operations use the existing client token and fixed official GET routes", async (t) => {
  const { client, calls } = await clientWithExistingToken(t);
  const values = await Promise.all([
    client.getSectorCalendar("US", "2026-07-10"),
    client.getSectorCatalog(),
    client.getSectorRankings({ marketCountry: "KR", duration: "1d", type: "TOP_GAINERS" }),
    client.getSector({ sectorId: "100", marketCountry: "KR" }),
    client.getSectorStocks({ sectorId: "100", marketCountry: "KR" }),
    client.getSectorEtfs({ sectorId: "100", marketCountry: "KR" }),
  ]);
  const requests = calls.filter(({ url }) => url.pathname.startsWith("/api/v1/sectors"));
  const calendar = calls.find(({ url }) => url.pathname === "/api/v1/market-calendar/US");
  assert.equal(calls.filter(({ url }) => url.pathname === "/oauth2/token").length, 1);
  assert.equal(requests.length, 5);
  assert.equal(calendar.url.searchParams.get("date"), "2026-07-10");
  assert.equal(calendar.init.headers.authorization, "Bearer mock-access-token");
  assert.ok(requests.every(({ init }) => init.method === "GET" && init.headers.authorization === "Bearer mock-access-token"));
  assert.deepEqual(requests.map(({ url }) => url.pathname), [
    "/api/v1/sectors", "/api/v1/sectors/rankings", "/api/v1/sectors/100",
    "/api/v1/sectors/100/stocks", "/api/v1/sectors/100/etfs",
  ]);
  assert.deepEqual(values[2].rateLimit, { limit: "5", remaining: "4" });
  assert.equal(values[2].result.rankings[0].changeRate, "0.01");
});

test("sector operations fail when no existing session is cached", async (t) => {
  const mocked = makeFetch(responseFor);
  const client = new TossOpenApiClient(config, mocked.fetch);
  await assert.rejects(client.getSectorCatalog(), /Existing Toss session is unavailable/);
  await assert.rejects(client.getSectorCalendar("US", "2026-07-10"), /Existing Toss session is unavailable/);
  assert.equal(mocked.calls.length, 0);
});

test("a sector 401 neither invalidates the cached session nor grants or retries", async (t) => {
  let unauthorized = true;
  const { client, calls } = await clientWithExistingToken(t,(url) => {
    if (url.pathname === "/api/v1/sectors") {
      if (unauthorized) {
        unauthorized = false;
        return jsonResponse(null, 401);
      }
      return responseFor(url);
    }
    return responseFor(url);
  });
  await assert.rejects(client.getSectorCatalog(), error => error instanceof TossOpenApiError && error.statusCode === 401);
  assert.equal(calls.filter(({ url }) => url.pathname === "/oauth2/token").length, 1);
  assert.equal(calls.filter(({ url }) => url.pathname === "/api/v1/sectors").length, 1);
  await client.getSectorCatalog();
  assert.equal(calls.filter(({ url }) => url.pathname === "/oauth2/token").length, 1);
  assert.equal(calls.filter(({ url }) => url.pathname === "/api/v1/sectors").length, 2);
});

test("sector request inputs and provider response schemas are constrained", async (t) => {
  const mocked = makeFetch((url) => url.pathname === "/oauth2/token"
    ? responseFor(url)
    : url.pathname === "/api/v1/sectors/rankings"
      ? jsonResponse({ rankings: [{ rank: 101, sectorId: "100", name: "IT", changeRate: "0", tradingAmount: "1", marketCapitalization: "1", currency: "KRW" }] })
      : responseFor(url));
  const client = new TossOpenApiClient(config, mocked.fetch,Date.now,testGrantJournal(t));
  assert.equal(await client.ensureSectorOperatorSession(approvedFixture),true);
  await client.getPrices(["005930"]);
  const count = mocked.calls.length;
  await assert.rejects(client.getSector({ sectorId: "../../accounts", marketCountry: "KR" }), /fixed read-only profile/);
  assert.equal(mocked.calls.length, count);
  await assert.rejects(client.getSectorRankings({ marketCountry: "KR", duration: "1d", type: "TOP_GAINERS" }),
    error => error instanceof TossOpenApiError && error.providerReason === "invalid_provider_response");
});

test("market context service and sector reads share the same default client", () => {
  const service = new TossMarketContextService();
  assert.equal(service.client, mainTossClient());
});

test("sector calendar inputs stay within fixed countries and valid ISO dates", async (t) => {
  const { client, calls } = await clientWithExistingToken(t);
  const count = calls.length;
  await assert.rejects(client.getSectorCalendar("CA", "2026-07-10"), /fixed read-only profile/);
  await assert.rejects(client.getSectorCalendar("US", "2026-02-30"), /fixed read-only profile/);
  assert.equal(calls.length, count);
});

test("operator cold grant shares the normal client; industry 401 never reissues", async (t) => {
  const mocked = makeFetch((url) => url.pathname === "/api/v1/sectors" ? jsonResponse(null, 401) : responseFor(url));
  const client = new TossOpenApiClient(config, mocked.fetch,Date.now,testGrantJournal(t));
  const ensure = () => client.ensureSectorOperatorSession(approvedFixture);
  assert.equal((await Promise.all([ensure(), ensure()])).every(Boolean), true);
  await assert.rejects(() => client.getSectorCatalog(), e => e.statusCode === 401);
  assert.equal(await ensure(), true);
  assert.equal(mocked.calls.filter(({url}) => url.pathname === "/oauth2/token").length, 1);
});

test("operator grant cannot retry a failed first grant", async (t) => {
  const mocked = makeFetch(() => jsonResponse(null, 503));
  const client = new TossOpenApiClient(config, mocked.fetch,Date.now,testGrantJournal(t));
  assert.equal(await client.ensureSectorOperatorSession(approvedFixture), false);
  assert.equal(await client.ensureSectorOperatorSession(approvedFixture), false);
  assert.equal(mocked.calls.length, 1);
});

test("operator grant honors window before performing network I/O", async (t) => {
  const mocked = makeFetch(responseFor);
  const client = new TossOpenApiClient(config, mocked.fetch);
  await assert.rejects(() => client.ensureSectorOperatorSession({...approvedFixture,assertOpen:() => { throw new Error("closed"); }}), /closed/);
  assert.equal(mocked.calls.length, 0);
});

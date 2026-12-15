import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { captureTossSectorSnapshot } from "../src/server/toss-sector-capture.ts";

function makeClient() {
  const calls = [];
  const rankings = {
    TOP_GAINERS: [1, 2, 3, 4].map((id, index) => ({
      rank: index + 1, sectorId: String(id), name: `산업${id}`, changeRate: "0.02",
      tradingAmount: "1000", marketCapitalization: "10000", currency: "KRW",
    })),
    MARKET_TRADING_AMOUNT: [3, 4, 5, 6].map((id, index) => ({
      rank: index + 1, sectorId: String(id), name: `산업${id}`, changeRate: "0.01",
      tradingAmount: "2000", marketCapitalization: "20000", currency: "KRW",
    })),
  };
  const response = result => ({ result, rateLimit: { limit: "5", remaining: "4" } });
  return {
    calls,
    async getSectorCatalog() { calls.push(["catalog"]); return response({ sectors: [{ sectorId: "1", name: "산업1", depth: 1, parentSectorId: null }] }); },
    async getSectorRankings(input) { calls.push(["rankings", input]); return response({ rankings: rankings[input.type] }); },
    async getSector({ sectorId, marketCountry }) {
      calls.push(["detail", sectorId, marketCountry]);
      return response({ sectorId, name: `산업${sectorId}`, depth: 1, parentSectorId: null,
        summary: null, performance: { changeRates: [] } });
    },
    async getSectorStocks({ sectorId, marketCountry }) {
      calls.push(["stocks", sectorId, marketCountry]);
      return response({ stocks: [{ symbol: "005930", name: "삼성전자", volume: "1",
        tradingAmount: "2", marketCapitalization: "3", currency: "KRW" }] });
    },
    async getSectorEtfs({ sectorId, marketCountry }) {
      calls.push(["etfs", sectorId, marketCountry]); return response({ etfs: [] });
    },
  };
}

function temporaryDirectory(t) {
  const dir = mkdtempSync(join(tmpdir(), "toss-sector-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("first KR 1d capture saves both rankings and detail files for the top-three union", async t => {
  const dir = temporaryDirectory(t);
  const client = makeClient();
  const result = await captureTossSectorSnapshot(client, {
    marketCountry: "KR", duration: "1d", type: "TOP_GAINERS",
  }, dir);
  assert.deepEqual(client.calls.filter(call => call[0] === "rankings").map(call => call[1].type),
    ["TOP_GAINERS", "MARKET_TRADING_AMOUNT"]);
  assert.deepEqual(client.calls.filter(call => call[0] === "stocks").map(call => call[1]).sort(),
    ["1", "2", "3", "4", "5"]);
  assert.equal(client.calls.filter(call => call[0] === "detail").length, 5);
  assert.equal(client.calls.filter(call => call[0] === "etfs").length, 5);
  assert.equal(result.updated.length, 18);
  const saved = JSON.parse(readFileSync(join(dir, "KR-1d-TOP_GAINERS.json"), "utf8"));
  assert.deepEqual(Object.keys(saved).sort(), ["data", "fetchedAt"]);
  assert.equal(saved.data.rankings.length, 4);
  assert.equal(client.calls.some(call => /token|auth/i.test(JSON.stringify(call))), false);
});

test("same-day snapshots avoid duplicate API calls", async t => {
  const dir = temporaryDirectory(t);
  const client = makeClient();
  await captureTossSectorSnapshot(client, { marketCountry: "KR", duration: "1d", type: "TOP_GAINERS" }, dir);
  const before = client.calls.length;
  const result = await captureTossSectorSnapshot(client, { marketCountry: "KR", duration: "1d", type: "MARKET_TRADING_AMOUNT" }, dir);
  assert.equal(client.calls.length, before);
  assert.equal(result.updated.length, 0);
});

test("other periods request only the selected market and ranking", async t => {
  const dir = temporaryDirectory(t);
  const client = makeClient();
  await captureTossSectorSnapshot(client, { marketCountry: "US", duration: "1w", type: "MARKET_TRADING_AMOUNT" }, dir);
  assert.deepEqual(client.calls.filter(call => call[0] === "rankings").map(call => call[1]),
    [{ marketCountry: "US", duration: "1w", type: "MARKET_TRADING_AMOUNT" }]);
  assert.equal(client.calls.length, 2);
});

test("401 stops on the first request and preserves the previous snapshot", async t => {
  const dir = temporaryDirectory(t);
  const previous = join(dir, "catalog.json");
  const old = JSON.stringify({ fetchedAt: "2026-12-13T20:00:00+09:00", data: { sectors: [] } });
  writeFileSync(previous, old);
  const client = makeClient();
  client.getSectorCatalog = async () => { client.calls.push(["catalog"]); const error = new Error("401 token=secret"); error.statusCode = 401; throw error; };
  await assert.rejects(captureTossSectorSnapshot(client, {
    marketCountry: "KR", duration: "1d", type: "TOP_GAINERS",
  }, dir), /401/);
  assert.equal(client.calls.filter(call => call[0] === "catalog").length, 1);
  assert.equal(readFileSync(previous, "utf8"), old);
  assert.equal(client.calls.length, 1);
});

test("malformed response does not replace an existing snapshot", async t => {
  const dir = temporaryDirectory(t);
  const path = join(dir, "catalog.json");
  const old = JSON.stringify({ fetchedAt: "2026-12-14T20:00:00+09:00", data: { sectors: [{ bad: true }] } });
  writeFileSync(path, old);
  const client = makeClient();
  client.getSectorCatalog = async () => ({ result: { sectors: [{ bad: true }] }, rateLimit: {} });
  await assert.rejects(captureTossSectorSnapshot(client, {
    marketCountry: "KR", duration: "1w", type: "TOP_GAINERS",
  }, dir), /malformed/);
  assert.equal(readFileSync(path, "utf8"), old);
});

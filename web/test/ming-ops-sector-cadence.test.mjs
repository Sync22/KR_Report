import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureTossSectorSnapshot } from "../src/server/toss-sector-capture.ts";

test("ranks and live sector values refresh across 5-minute slices, not twice in one slice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kr-sector-cadence-"));
  try {
    const now = Date.now();
    const slice = Math.floor(now / 300000) * 300000;
    const session = { tradingDate: "2026-12-21", start: slice - 3600000, end: slice + 1800000 };
    const rank = { rank: 1, sectorId: "S1", name: "S1", changeRate: "1.2", tradingAmount: "500", marketCapitalization: "900", currency: "KRW" };
    const detail = { sectorId: "S1", name: "S1", depth: 0, parentSectorId: null, summary: null, performance: { changeRates: [] } };
    const old = new Date(slice - 10000).toISOString();
    const put = (filename, data) => writeFileSync(join(dir, filename), JSON.stringify({ data, tradingDate: session.tradingDate, fetchedAt: old }));
    put("catalog.json", { sectors: [] });
    put("US-1d-TOP_GAINERS.json", { rankings: [rank] });
    put("US-1d-MARKET_TRADING_AMOUNT.json", { rankings: [rank] });
    put("US-S1-detail.json", detail);
    put("US-S1-stocks.json", { stocks: [] });
    put("US-S1-etfs.json", { etfs: [] });
    let calls = 0;
    const payload = result => { calls++; return Promise.resolve({ result, rateLimit: {} }); };
    const client = {
      getSectorCatalog: () => { throw new Error("catalog should remain cached"); },
      getSectorRankings: () => payload({ rankings: [rank] }),
      getSector: () => payload(detail),
      getSectorStocks: () => payload({ stocks: [] }),
      getSectorEtfs: () => payload({ etfs: [] }),
    };
    const input = { marketCountry:"US", duration:"1d", type:"TOP_GAINERS" };
    assert.equal((await captureTossSectorSnapshot(client,input,dir,session)).updated.length,5,"previous-slice files are not current");
    assert.equal(calls,5);
    assert.equal((await captureTossSectorSnapshot(client,input,dir,session)).updated.length,0,"same-slice work should be shared");
    assert.equal(calls,5);
  } finally { rmSync(dir, {recursive:true,force:true}); }
});
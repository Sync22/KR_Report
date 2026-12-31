import test from "node:test";
import assert from "node:assert/strict";
import { createSectorRefresh } from "../src/server/toss-sector-refresh.ts";
test("both scheduled markets return no session without any provider calls when shared token is absent or expired", async () => {
  let checks = 0, requests = 0;
  const unexpected = async () => { requests++; throw new Error("unexpected provider access"); };
  const client = { hasExistingToken:async()=>{ checks++; return false; },
    getSectorCalendar:unexpected,getSectorCatalog:unexpected,getSectorRankings:unexpected,
    getSector:unexpected,getSectorStocks:unexpected,getSectorEtfs:unexpected };
  const refresh = createSectorRefresh(client);
  assert.deepEqual(await Promise.all([refresh("KR"),refresh("US")]),["no_session","no_session"]);
  assert.equal(checks,2);
  assert.equal(requests,0);
});
test("a cached closed-market calendar cannot mask expired shared credentials", async () => {
  const date = new Intl.DateTimeFormat("en-CA",{timeZone:"America/New_York"}).format(new Date());
  let live = true, calendar = 0, dataCalls = 0;
  const unexpected = async () => { dataCalls++; throw new Error("unexpected market data access"); };
  const day = {date, regularMarket:null};
  const refresh = createSectorRefresh({
    hasExistingToken:async()=>live,
    getSectorCalendar:async()=>{calendar++; return {result:{today:day,previousBusinessDay:day,nextBusinessDay:day},rateLimit:{}};},
    getSectorCatalog:unexpected,getSectorRankings:unexpected,getSector:unexpected,getSectorStocks:unexpected,getSectorEtfs:unexpected,
  });
  assert.equal(await refresh("US"),"closed");
  live=false;
  assert.equal(await refresh("US"),"no_session");
  assert.equal(calendar,1);
  assert.equal(dataCalls,0);
});

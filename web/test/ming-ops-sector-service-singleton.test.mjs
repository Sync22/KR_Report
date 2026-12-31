import test from "node:test";
import assert from "node:assert/strict";
import { TossOpenApiClient, mainTossClient } from "../src/server/toss-openapi.ts";
import { ChartExplorerService } from "../src/server/chart-explorer.ts";
import { PriorityIndicatorsService } from "../src/server/priority-indicators.ts";
import { TossPriorityDailyCandlesService } from "../src/server/toss-priority-daily-candles.ts";
import { TossPriorityQuotesService } from "../src/server/toss-priority-quotes.ts";
import { TossMarketContextService } from "../src/server/toss-market-context.ts";
for(const [name, cls, field] of [
 ["chart",ChartExplorerService,"toss"],["indicators",PriorityIndicatorsService,"client"],
 ["daily candles",TossPriorityDailyCandlesService,"client"],["priority quotes",TossPriorityQuotesService,"client"],
 ["market context",TossMarketContextService,"client"]
]) test(name+" production defaults share the exact same session object", () => assert.ok(new cls()[field] === mainTossClient()));
test("plain supplemental client cannot issue implicitly even if accidentally constructed", async () => {
 let access=0;
 const client=new TossOpenApiClient({clientId:"fake",clientSecret:"fake",configured:true,liveEnabled:true,baseUrl:"https://openapi.tossinvest.com",timeoutSeconds:1},async()=>{access++;return Response.json({});});
 await assert.rejects(client.getPrices(["005930"]),/session is unavailable/i);
 assert.equal(access,0);
});
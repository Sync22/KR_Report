import assert from "node:assert/strict";
import {test} from "node:test";
import {createPaperMinuteCollector} from "../src/server/toss-paper-minute-capture.ts";
import {TossOpenApiClient,TossOpenApiError} from "../src/server/toss-openapi.ts";
const now=Date.parse("2026-12-22T12:12:00+09:00");
const before="2026-12-22T12:12:00+09:00";
const day="2026-12-22";
const candle={timestamp:"2026-12-22T12:09:00+09:00",openPrice:100,highPrice:102,lowPrice:99,closePrice:101,volume:12,currency:"KRW"};
function deps(overrides={}){
 return {now:()=>now,existing:async()=>true,watch:async()=>({enabled:true,session:day,symbols:["005930","0091L0"]}),
     get:async()=>({result:{candles:[candle]}}),save:async()=>({newCount:1,revisedCount:0}),status:()=>{},...overrides};
}

test("mixed six-character KRX code reaches same existing publisher path",async()=>{
  const queries=[];let result;
  await createPaperMinuteCollector(deps({get:async(code)=>{
    queries.push(code);return {result:{candles:[candle]}};
  },status:r=>result=r}))();
  assert.deepEqual(queries,["005930","0091L0"]);
  assert.equal(result.symbols["0091L0"],"OBSERVATION_SAVED");
});

test("client accepts exact mixed code and strictly percent-encodes cursor plus", async()=>{
 const calls=[];
 const cfg={liveEnabled:true,configured:true,clientId:"fixture",clientSecret:"fixture",baseUrl:"https://openapi.tossinvest.com",timeoutSeconds:5,explicitGrantOnly:true};
 const client=new TossOpenApiClient(cfg,async(url,args)=>{
    const target=String(url); calls.push(target);
    assert.ok(!target.includes("/oauth2/token"));
    return Response.json({result:{candles:[candle]}});
 },()=>now);
 client.token={accessToken:"fixture-token",expiresAt:now+100000};
 await client.getChartAlertMinuteCandles("0091L0",before);
 assert.deepEqual(calls.length,1);
 assert.ok(calls[0].includes("symbol=0091L0"));
 assert.ok(calls[0].includes("%2B09"));
});

test("provider shape failure and save failure are differentiated without raw messages",async()=>{
 let result;
 await createPaperMinuteCollector(deps({
   get:async code=>{
     if(code==="005930") throw new TossOpenApiError("not for telemetry",undefined,undefined,undefined,"invalid_provider_response");
     return {result:{candles:[candle]}};
   },
   save:async()=>{throw new Error("not for telemetry");},
   status:r=>result=r,
 }))();
 assert.equal(result.symbols["005930"],"PROVIDER_CONTRACT_REJECTED");
 assert.equal(result.symbols["0091L0"],"PERSIST_FAILED");
 assert.equal(JSON.stringify(result).includes("not for telemetry"),false);
});

test("only the two approved mixed identifiers reach collector provider or persistence",async()=>{
 const seen=[], saved=[];let result;
 const symbols=["005930","0091L0","0035S0","ABCDEF","AAPL12"];
 await createPaperMinuteCollector(deps({watch:async()=>({enabled:true,session:day,symbols}),
   get:async code=>{seen.push(code);return {result:{candles:[candle]}};},
   save:async o=>{saved.push(o.symbol);assert.equal(o.usableForFill,false);return {newCount:1,revisedCount:0};},
   status:r=>result=r}))();
 assert.deepEqual(seen,["005930","0091L0","0035S0"]);
 assert.deepEqual(saved,seen);
 assert.equal(result.symbols.ABCDEF,"UNSUPPORTED_SYMBOL");
 assert.equal(result.symbols.AAPL12,"UNSUPPORTED_SYMBOL");
 const otherWatch=[];
 await createPaperMinuteCollector(deps({watch:async()=>({enabled:true,session:day,symbols:["005930"]}),
   get:async code=>{otherWatch.push(code);return {result:{candles:[candle]}};}}))();
 assert.deepEqual(otherWatch,["005930"]); // allowlist does not add watch members
});

test("minute client blocks arbitrary alpha before provider/auth and preserves exact supported encodings",async()=>{
 const calls=[];
 const cfg={liveEnabled:true,configured:true,clientId:"fixture",clientSecret:"fixture",baseUrl:"https://openapi.tossinvest.com",timeoutSeconds:5,explicitGrantOnly:true};
 const client=new TossOpenApiClient(cfg,async(url)=>{
   const target=new URL(String(url)); calls.push(target);
   assert.equal(target.pathname,"/api/v1/candles");
   return Response.json({result:{candles:[candle]}});
 },()=>now);
 client.token={accessToken:"fixture-token",expiresAt:now+100000};
 for(const s of ["ABCDEF","AAPL12","0091l0","0091L0\n","0035S1"]) {
   await assert.rejects(()=>client.getChartAlertMinuteCandles(s,before),/outside the fixed read-only profile/);
 }
 assert.equal(calls.length,0);
 for(const s of ["005930","0091L0","0035S0"]) await client.getChartAlertMinuteCandles(s,before);
 assert.deepEqual(calls.map(x=>x.searchParams.get("symbol")),["005930","0091L0","0035S0"]);
 assert.ok(calls.every(x=>x.search.includes("%2B09")));
});

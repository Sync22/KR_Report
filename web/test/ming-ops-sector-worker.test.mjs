
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createSectorRefreshService } from "../src/server/toss-sector-refresh.ts";
import { createSectorTick } from "../src/server/toss-sector-runtime.ts";

const at = "2026-12-21T18:01:00Z";
const US_DAY = "2026-12-22", US_QUERY_DAY="2026-12-21";
const dates = {prev:"2026-12-18", today:US_QUERY_DAY, next:US_DAY};
const sector = {rank:1, sectorId:"S1", name:"Test", changeRate:"1",tradingAmount:"2",marketCapitalization:"3",currency:"KRW"};
const detail = {sectorId:"S1", name:"Test",depth:0,parentSectorId:null,summary:null,performance:{changeRates:[]}};
const response = result => ({result,rateLimit:{}});
function make(t,{noSession=false, nonmatching=false, limited=false, closesMidway=false}={}) {
 const dir = mkdtempSync(join(tmpdir(),"sector-worker-")); t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const queries=[]; const count={ranks:0}; let now=Date.parse(at);
 const fakeDay = date => ({date, dayMarket:null, regularMarket:null, preMarket:null,afterMarket:null});
 const client = {
  hasExistingToken:async()=>!noSession,
  getSectorCalendar:async(market,date)=>{
   queries.push([market,date]);
   if (market==="KR") return response({previousBusinessDay:{date:"2026-12-21",integrated:null},today:{date,integrated:null},nextBusinessDay:{date:"2026-12-23",integrated:null}});
   const next=fakeDay(dates.next);
   next.dayMarket={startTime:"2026-12-21T18:00:00Z",endTime:"2026-12-21T18:25:00Z"};
   return response({previousBusinessDay:fakeDay(dates.prev),today:fakeDay(nonmatching?"2026-12-20":dates.today),nextBusinessDay:next});
  },
  getSectorCatalog:async()=>response({sectors:[]}),
  getSectorRankings:async()=>{
   count.ranks++;
   if (limited && count.ranks>1) throw Object.assign(new Error("429"),{statusCode:429,retryAfter:"600"});
   if (closesMidway && count.ranks>1) now=Date.parse("2026-12-21T18:25:00Z");
   return response({rankings:[sector]});
  },
  getSector:async()=>response(detail), getSectorStocks:async()=>response({stocks:[]}),
  getSectorEtfs:async()=>response({etfs:[]}),
 };
 const config={now:()=>now,dir}; const capture=createSectorRefreshService(client,config);
 return {capture,dir,queries,count,clock:config.now,advance:ms=>{now+=ms;}};
}

test("worker archives twelve new files using provider session date, not ET date; same-cycle cached files never count again",async t=>{
 const f=make(t);
 const receipt=await f.capture.withReceipt("US");
 assert.equal(receipt.localDate,US_QUERY_DAY);
 assert.equal(receipt.session.tradingDate,US_DAY);
 assert.equal(receipt.state,"VERIFIED_SAVED");assert.equal(receipt.newRankings,12);
 assert.equal(new Set(receipt.rankings.map(row=>row.tradingDate)).size,1);
 assert.equal(receipt.rankings.filter(row=>row.file.includes("6mo")).length,2);
 for(const row of receipt.rankings){
   const saved=JSON.parse(readFileSync(join(f.dir,row.file),"utf8"));
   assert.equal(saved.tradingDate,US_DAY); assert.equal(saved.data.rankings.length,1);
 }
 const cached=await f.capture.withReceipt("US");
 assert.equal(cached.state,"CACHED");assert.equal(cached.newRankings,0);
 assert.equal(cached.rankings.every(row=>row.newThisRun===false),true);
 assert.equal(f.count.ranks,12);
});

test("run ending during provider await must not save a late response or claim twelve verified files",async t=>{
 const f=make(t,{closesMidway:true});
 const a=await f.capture.withReceipt("US");
 assert.equal(a.outcome,"closed");assert.equal(a.state,"PARTIAL_NEW_SAVE");assert.equal(a.newRankings,1);
 assert.equal(a.rankings.filter(r=>r.newThisRun).length,1);
});

test("24-hour tick runs both markets once per slice and writes structured, independently truthful receipts",async t=>{
 const f=make(t,{noSession:true});
 const receiptDir=join(f.dir,"receipts");
 const run=createSectorTick(f.capture.withReceipt,{receiptDir, now:f.clock});
 const r=await run();
 assert.equal(r.markets.KR.state,"NO_SESSION");assert.equal(r.markets.US.state,"NO_SESSION");
 assert.equal(r.markets.KR.session,null);assert.deepEqual(f.queries,[]);
 assert.equal(await run(),null);
 const file=JSON.parse(readFileSync(join(receiptDir,"sector-worker-latest.json"),"utf8"));
 assert.equal(file.schema,1); assert.equal(file.markets.KR.expectedRankings,12);
 assert.equal(file.markets.US.newRankings,0);
});

test("invalid calendar does not report holiday and incurs no ranking request",async t=>{
 const f=make(t,{nonmatching:true});
 assert.equal((await f.capture.withReceipt("US")).state,"CALENDAR_ERROR");
 assert.equal(f.count.ranks,0);
});

test("preexisting identical-clock archive files are not new writes even on a frozen clock",async t=>{
 const f=make(t);
 const slice=join(f.dir,"history","US",US_DAY,"2026-12-21T18-00-00.000Z");
 mkdirSync(slice,{recursive:true});
 for(const duration of ["1d","1w","1mo","3mo","6mo","1y"]) for(const type of ["TOP_GAINERS","MARKET_TRADING_AMOUNT"]){
   const file="US-"+duration+"-"+type+".json";
   const body=JSON.stringify({tradingDate:US_DAY,fetchedAt:at,data:{rankings:[sector]}});
   writeFileSync(join(slice,file),body);writeFileSync(join(f.dir,file),body);
 }
 const r=await f.capture.withReceipt("US");
 assert.equal(f.count.ranks,0);assert.equal(r.state,"CACHED");assert.equal(r.newRankings,0);
});

test("provider 429 reports partial actual files, preserves cooldown and never calls upstream again inside it",async t=>{
 const f=make(t,{limited:true});
 const a=await f.capture.withReceipt("US");
 assert.equal(a.state,"PARTIAL_NEW_SAVE");assert.equal(a.outcome,"limited");assert.equal(a.newRankings,1);
 const b=await f.capture.withReceipt("US");assert.equal(b.state,"RATE_LIMITED");assert.equal(b.newRankings,0);
 assert.equal(f.count.ranks,2);
});

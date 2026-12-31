
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createCloseCollector} from "../src/server/toss-close-capture.ts";

const DAY="2026-12-22", PREV="2026-12-21";
const clock = s => new Date(DAY+"T"+s+"+09:00");
const cal=(end="15:30:00")=>({today:{date:DAY,integrated:{regularMarket:{endTime:DAY+"T"+end+"+09:00"}}},previousBusinessDay:{date:PREV}});
const candles={candles:[{timestamp:DAY+"T00:00:00+09:00",closePrice:"105"},{timestamp:PREV+"T00:00:00+09:00",closePrice:"100"}]};
const flow={records:[{date:DAY,updatedAt:DAY+"T15:40:00+09:00",foreigner:{buyAmount:"12",sellAmount:"12"}}]};
const resp = result => ({result});
async function setup(t, overrides={}) {
 const dir=mkdtempSync(join(tmpdir(),"close-candidate-")), path=join(dir,"close.json"); t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const calls=[]; let now=clock("16:06:00");
 const client={
  hasExistingToken:async()=>true,
  getSectorCalendar:async()=>{calls.push("calendar");return resp(cal());},
  getMarketIndicatorCandles:async (market,assert)=>{assert();calls.push(market);return resp(candles);},
  getMarketInvestorTrading:async (market,date,assert)=>{assert();assertEq(market,date);calls.push("flow");return resp(flow);},
  ...overrides
 };
 function assertEq(market,date){assert.equal(market,"KOSPI");assert.equal(date,DAY);}
 return {run:createCloseCollector(client,{path,now:()=>now,paused:()=>false}),calls,path,setTime:s=>{now=clock(s);}};
}

test("existing token only: three validated fields stored atomically; a complete day does not call upstream again",async t=>{
 const f=await setup(t);
 assert.equal((await f.run()).state,"CAPTURED");
 assert.deepEqual(f.calls,["calendar","KOSPI","KOSDAQ","flow"]);
 const j=JSON.parse(readFileSync(f.path,"utf8"));assert.equal(j.kospi.value,5);assert.equal(j.foreignFlow.value,0);
 f.setTime("16:11:00");assert.equal((await f.run()).state,"COMPLETE");assert.equal(f.calls.length,4);
});
test("outside window and expired session do not reach provider",async t=>{
 const f=await setup(t,{hasExistingToken:async()=>false}); f.setTime("01:28:00");
 assert.equal((await f.run()).state,"OUTSIDE"); f.setTime("16:06:00");
 assert.equal((await f.run()).state,"NO_SESSION");assert.deepEqual(f.calls,[]);
});
test("429 persists valid partial data, waits for Retry-After, then fetches missing fields only",async t=>{
 let limit=true;const f=await setup(t,{getMarketIndicatorCandles:async(market,guard)=>{
  guard();
  if(market==="KOSDAQ" && limit)throw Object.assign(new Error("rate"),{statusCode:429,retryAfter:"600"});
  return resp(candles);
 }});
 assert.equal((await f.run()).state,"RATE_LIMITED");
 const first=JSON.parse(readFileSync(f.path,"utf8"));
 assert.equal(first.kospi.value,5);assert.equal(first.kosdaq,null);assert.equal(first.foreignFlow,null);
 f.setTime("16:11:00"); assert.equal((await f.run()).state,"RETRY_WAIT");
 limit=false;f.setTime("16:21:00"); assert.equal((await f.run()).state,"CAPTURED");
 const second=JSON.parse(readFileSync(f.path,"utf8")); assert.deepEqual(second.kospi,first.kospi);assert.equal(second.foreignFlow.value,0);
});
test("calendar closes capture, and a delayed close rejects pre-close foreign flow",async t=>{
 const holiday=await setup(t,{getSectorCalendar:async()=>resp({today:{date:DAY,integrated:null},previousBusinessDay:{date:PREV}})});
 assert.equal((await holiday.run()).state,"NOT_TRADING_DAY");
 const delayed=await setup(t,{getSectorCalendar:async()=>resp(cal("16:30:00"))});
 assert.equal((await delayed.run()).state,"BEFORE_CLOSE");
 delayed.setTime("17:06:00");assert.equal((await delayed.run()).state,"PARTIAL");
 assert.equal(JSON.parse(readFileSync(delayed.path,"utf8")).foreignFlow,null);
});

test("saved complete values cannot bypass delayed-close validation",async t=>{
 const f=await setup(t,{getSectorCalendar:async()=>resp(cal("16:30:00"))});
 const prior = {value:5,capturedAt:clock("16:05:00").toISOString()};
 const fs=await import("node:fs");
 fs.writeFileSync(f.path,JSON.stringify({version:1,date:DAY,kospi:prior,kosdaq:prior,
  foreignFlow:{...prior,sourceAt:clock("15:40:00").toISOString()}}));
 assert.equal((await f.run()).state,"BEFORE_CLOSE");
 f.setTime("17:06:00");
 assert.equal((await f.run()).state,"PARTIAL");
 const saved=JSON.parse(readFileSync(f.path,"utf8"));
 assert.equal(saved.foreignFlow,null);
 assert.equal(saved.kospi.capturedAt,clock("17:06:00").toISOString());
});

test("incomplete or malformed calendar cannot masquerade as a holiday",async t=>{
 for(const integrated of [{}, {regularMarket:{}}, "broken", {regularMarket:0}]){
  const f=await setup(t,{getSectorCalendar:async()=>resp({today:{date:DAY,integrated},previousBusinessDay:{date:PREV}})});
  assert.equal((await f.run()).state,"INVALID_CALENDAR");
 }
 const validClosed=await setup(t,{getSectorCalendar:async()=>resp({today:{date:DAY,integrated:{regularMarket:null}},previousBusinessDay:{date:PREV}})});
 assert.equal((await validClosed.run()).state,"NOT_TRADING_DAY");
});
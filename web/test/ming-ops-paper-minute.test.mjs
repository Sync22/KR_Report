import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, readdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createPaperMinuteCollector, persistPaperMinuteObservation } from "../src/server/toss-paper-minute-capture.ts";

const day="2026-12-22";
const minute=(timestamp)=>({timestamp,openPrice:100,highPrice:102,lowPrice:99,closePrice:101,volume:22,currency:"KRW"});
const before="2026-12-22T09:09:00+09:00";
const load=()=>({result:{candles:[minute(before),minute("2026-12-22T09:12:00+09:00"),minute("2026-12-21T15:30:00+09:00")]}});

test("MING date-bound minute capture saves only settled-age observations, never fills or repeat dispatch",async()=>{
 let now=Date.parse("2026-12-22T09:12:00+09:00"), requests=0, saved=[], history=[];
 const tick=createPaperMinuteCollector({
  now:()=>now,watch:async()=>({enabled:true,session:day,symbols:["005930","0091L0"]}),
  existing:async()=>true,get:async()=>{requests++;return load();},save:async x=>{saved.push(x);return {newCount:saved.length===1?x.bars.length:0,revisedCount:0};},status:async x=>history.push(x),
 });
 await tick();await tick();
 assert.equal(requests,2);assert.equal(saved[0].usableForFill,false);assert.equal(saved[0].bars.length,1);
 assert.equal(saved[0].bars[0].time,"2026-12-22T00:09:00.000Z");
 assert.equal(history[0].symbols["0091L0"],"PROVIDER_REOBSERVED");
 now+=5*60_000;await tick();
 assert.equal(requests,4);assert.equal(saved.length,4);assert.equal(history.at(-1).saved,0);assert.equal(history.at(-1).symbols["005930"],"PROVIDER_REOBSERVED");
});

test("fresh symbols cannot cause an implicit session grant or off-session market calls",async()=>{
 let now=Date.parse("2026-12-22T02:30:00+09:00"), checked=0, requests=0, states=[];
 const tick=createPaperMinuteCollector({
  now:()=>now,watch:async()=>({enabled:true,session:day,symbols:["005930"]}),existing:async()=>{checked++;return false;},
  get:async()=>{requests++;throw new Error("unexpected");},save:async()=>{throw new Error("unexpected");},status:async x=>states.push(x.state)
 });
 await tick();
 now=Date.parse("2026-12-22T09:12:00+09:00");await tick();
 assert.deepEqual(states,["OUTSIDE_WINDOW","EXISTING_SESSION_UNAVAILABLE"]);assert.equal(checked,1);assert.equal(requests,0);
});

test("401 terminates the requested slice instead of cascading to the next symbol",async()=>{
 let requests=0, result;
 await createPaperMinuteCollector({
  now:()=>Date.parse("2026-12-22T09:12:00+09:00"),watch:async()=>({enabled:true,session:day,symbols:["005930","000660"]}),
  existing:async()=>true,get:async()=>{requests++;throw Object.assign(new Error("unauthorized"),{statusCode:401});},
  save:async()=>{throw new Error("unexpected");},status:async x=>{result=x;}
 })();
 assert.equal(requests,1);assert.equal(result.state,"UNAUTHORIZED");
});

test("per-session files merge older confirmed-age observations without claiming fill eligibility",async()=>{
 const root=await mkdtemp(join(tmpdir(),"ming-minute-candidate-"));
 try{
  const base={kind:"paper-minute-observation",session:day,symbol:"005930",observedAt:"2026-12-22T00:20:00Z",source:"TOSS_OPENAPI_1M",usableForFill:false};
  const bar=(minute,close)=>({time:"2026-12-22T00:"+minute+":00.000Z",open:100,high:102,low:99,close,volume:10});
  await persistPaperMinuteObservation(root,{...base,bars:["01","02","04","05","06","07"].map(x=>bar(x,100))});
  assert.deepEqual(await persistPaperMinuteObservation(root,{...base,bars:[bar("02",101),bar("03",101)]}),{newCount:1,revisedCount:1,receiptEventsRecorded:2,receiptHistoryErrors:0});
  const eventsDir=join(root,day,"bar-receipt-history","005930",String(Date.parse(bar("02",100).time)+60_000));
  const events=await Promise.all((await readdir(eventsDir)).map(async file=>JSON.parse(await readFile(join(eventsDir,file),"utf8"))));
  events.sort((a,b)=>a.sequence-b.sequence);
  assert.deepEqual(events.map(e=>e.eventType),["first_received","value_changed"]);
  assert.equal(events[1].firstReceivedAt,events[0].firstReceivedAt);
  assert.equal(events[1].previousValueSha256,events[0].valueSha256);
  assert.ok(events.every(e=>e.usableForFill===false));
  assert.deepEqual(await persistPaperMinuteObservation(root,{...base,bars:[bar("02",101),bar("03",101)]}),{newCount:0,revisedCount:0,receiptEventsRecorded:0,receiptHistoryErrors:0});
  const saved=JSON.parse(await readFile(join(root,day,"005930.json"),"utf8"));
  assert.equal(saved.usableForFill,false);assert.deepEqual(saved.bars.map(x=>x.close),[100,101,101,100,100,100,100]);
 }finally{await rm(root,{recursive:true,force:true});}
});
test("persistence adopts no arbitrary alpha and stores both approved codes as observation only",async()=>{
 const root=await mkdtemp(join(tmpdir(),"ming-minute-allowlist-"));
 try{
  const o={kind:"paper-minute-observation",session:day,observedAt:"2026-12-22T00:20:00Z",source:"TOSS_OPENAPI_1M",usableForFill:false,
    bars:[{time:"2026-12-22T00:09:00.000Z",open:100,high:102,low:99,close:101,volume:10}]};
  for(const s of ["ABCDEF","AAPL12"]){
   await assert.rejects(()=>persistPaperMinuteObservation(root,{...o,symbol:s}),/invalid-paper-minute-manifest/);
   await assert.rejects(()=>readFile(join(root,day,s+".json")), {code:"ENOENT"});
  }
  for(const s of ["0091L0","0035S0"]){
   assert.deepEqual(await persistPaperMinuteObservation(root,{...o,symbol:s}),{newCount:1,revisedCount:0,receiptEventsRecorded:1,receiptHistoryErrors:0});
   const saved=JSON.parse(await readFile(join(root,day,s+".json"),"utf8"));
   assert.equal(saved.symbol,s);assert.equal(saved.usableForFill,false);
  }
 }finally{await rm(root,{recursive:true,force:true});}
});

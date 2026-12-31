import assert from "node:assert/strict";
import test from "node:test";
import {mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {currentTop2PriceSession,TossTop2IntradayPricesService} from "../src/server/toss-top2-intraday-prices.ts";
import {RECURRING_APPROVAL_REF,proofDigest,recurringEnabled,readVerifiedKrDay,inPaperWindow,inGrantWindow,inInitialWindow} from "../src/server/toss-recurring-kr-proof.ts";
const day="2027-01-04",at=(time)=>Date.parse(day+"T"+time+"+09:00");
test("public recurring source cannot activate even with synthetic staged proof and matching dummy owner",()=>{
 assert.equal(RECURRING_APPROVAL_REF,"");
 assert.equal(recurringEnabled({NODE_ENV:"production",COMPUTERNAME:"UNCONFIGURED_OPERATOR",STOCK_MONITOR_RECURRING_KR_APPROVAL:RECURRING_APPROVAL_REF}),false);
 const root=mkdtempSync(join(tmpdir(),"public-unarmed-proof-"));try{
 const body={schema:1,source:"KR_TRADING_CALENDAR_V2",approvalRef:"",session:day,previousTradingDay:"2026-12-30",state:"VERIFIED_TRADING_DAY",checkedAt:day+"T08:00:00+09:00",openAt:day+"T10:00:00+09:00",closeAt:day+"T15:30:00+09:00",wsStartAt:day+"T10:01:00+09:00",paperEndAt:day+"T15:20:00+09:00",seedSha256:"0".repeat(64),evidence:[{date:"2026-12-30",sha256:"a".repeat(64)}]};
 const f=join(root,day+".json");writeFileSync(f,JSON.stringify({...body,proofSha256:proofDigest(body)}));
 assert.equal(readVerifiedKrDay(root,day,at("10:00:00")),null);writeFileSync(f+".conflict","synthetic");assert.equal(readVerifiedKrDay(root,day,at("10:00:00")),null);
 }finally{rmSync(root,{recursive:true,force:true});}
});
test("pure clock windows accept exact supplied synthetic verified day only",()=>{
 const proof={session:day,previousTradingDay:"2026-12-30",state:"VERIFIED_TRADING_DAY",openAt:at("10:00:00"),closeAt:at("15:30:00"),wsStartAt:at("10:01:00"),paperEndAt:at("15:20:00"),proofSha256:"a".repeat(64),checkedAt:at("08:00:00")};
 assert.equal(inGrantWindow(proof,at("08:59:59")),false);assert.equal(inGrantWindow(proof,at("09:00:00")),true);assert.equal(inGrantWindow(proof,at("10:00:00")),false);
 assert.equal(inInitialWindow(proof,at("10:00:59")),false);assert.equal(inInitialWindow(proof,at("10:01:00")),true);assert.equal(inInitialWindow(proof,at("10:03:40")),false);
 assert.equal(inPaperWindow(proof,at("10:01:00"),day),true);assert.equal(inPaperWindow(proof,at("15:20:00"),day),false);assert.equal(inPaperWindow(proof,at("10:01:00"),"2027-01-05"),false);
 assert.equal(inGrantWindow(null,at("09:00:00")),false);
});
test("unarmed current Top2 never reads or grants provider in recurring scope",async()=>{
 const previous={NODE_ENV:process.env.NODE_ENV,COMPUTERNAME:process.env.COMPUTERNAME};process.env.NODE_ENV="production";process.env.COMPUTERNAME="UNCONFIGURED_OPERATOR";
 try{assert.equal(currentTop2PriceSession(day,new Date(at("10:00:00"))),null);
 let reads=0;const fake={configured:true,getPrices:async()=>{reads++;throw Error("unexpected reader");},hasExistingToken:async()=>false,ensureSectorOperatorSession:()=>{throw Error("reader may not grant");}};
 const svc=new TossTop2IntradayPricesService(fake,()=>({latestBusinessDate:day,symbols:["900001"]}),()=>at("10:00:00"));
 assert.equal((await svc.getPrices(day)).status,"ineligible");assert.equal(reads,0);
 }finally{for(const [k,v] of Object.entries(previous)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
});

test("dummy operating environment cannot arm any public background owner",async()=>{
 const {PUBLIC_OPERATOR_ARMED}=await import("../src/server/toss-recurring-kr-proof.ts");
 const {startPaperPublisher}=await import("../src/server/toss-paper-publisher.ts");
 const {startPaperWebSocket,startPaperRestObservation}=await import("../src/server/toss-paper-ws-runtime.ts");
 const {startPaperMinuteObservations}=await import("../src/server/toss-paper-minute-capture.ts");
 const {startSharedFinalClose}=await import("../src/server/toss-final-runtime.ts");
 const {startSectorWorker}=await import("../src/server/toss-sector-runtime.ts");
 const {refreshSectorMarket}=await import("../src/server/toss-sector-refresh.ts");
 const config={NODE_ENV:"production",COMPUTERNAME:"UNCONFIGURED_OPERATOR",STOCK_MONITOR_PAPER_SHADOW_ENABLED:"1",STOCK_MONITOR_PAPER_SHADOW_TRANSPORT:"ws",STOCK_MONITOR_PAPER_REST_OBSERVATION_ENABLED:"1",STOCK_MONITOR_PAPER_MINUTE_OBSERVE_ENABLED:"1",NEXT_RUNTIME:"nodejs",STOCK_MONITOR_SHARED_FINAL_CLOSE:"1",STOCK_MONITOR_SHARED_FINAL_CLOSE_PORT:"8780"};
 const previous=Object.fromEntries(Object.keys(config).map(k=>[k,process.env[k]]));Object.assign(process.env,config);
 try{assert.equal(PUBLIC_OPERATOR_ARMED,false);assert.equal(startPaperPublisher(),undefined);assert.equal(startPaperWebSocket(),"NOT_ENABLED");assert.equal(startPaperRestObservation(),"DISABLED_OR_ALREADY_STARTED");assert.equal(startPaperMinuteObservations(),"DISABLED_OR_ALREADY_STARTED");assert.equal(startSharedFinalClose(),undefined);assert.equal(startSectorWorker(),"NOT_MING_HOST");assert.equal(await refreshSectorMarket("KR"),"no_session");}
 finally{for(const [k,v] of Object.entries(previous)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
});

test("observation-only watchlist requires explicit synthetic six-symbol scope; no public default",async()=>{
 const {activeObservationWatchlist}=await import("../src/server/toss-paper-publisher.ts");
 const symbols=["900001","900002","900003","900004","900005","900006"];
 const at=Date.parse("2026-12-24T10:00:00+09:00");
 const row={enabled:true,session:"2026-12-24",symbols};
 assert.equal(activeObservationWatchlist(row,at),null);
 const observed=activeObservationWatchlist(row,at,symbols);assert.equal(observed?.observationOnly,true);assert.equal(observed?.usableForFill,false);
 assert.equal(activeObservationWatchlist(row,at,[...symbols.slice(0,5),"INVALID"]),null);
 assert.equal(activeObservationWatchlist({...row,symbols:[...symbols].reverse()},at,symbols),null);
});

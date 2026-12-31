import test from "node:test"; import assert from "node:assert/strict";
import * as ws from "../src/server/toss-paper-ws.ts";
const day="2026-12-22", now=Date.parse(day+"T09:02:30+09:00");
const policy={schemaVersion:1,enabled:true,session:day,host:"UNCONFIGURED_OPERATOR",owner:"UNCONFIGURED_OPERATOR",
  authority:"operator-exclusive",existingConnections:null,accountWideConfirmed:false,
  knownConflict:false,operatorStop:false};
test("authorized owner is not measured inventory",()=>{
 const out=ws.ownerPolicyPermit(policy,day,now,-Infinity,null);
 assert.equal(out,now);
 assert.equal(ws.inventoryPermit(policy,day,now,-Infinity),null);
});
test("owner path rejects observed conflict/stop/falsified counts and reconnects",()=>{
 for(const delta of [{operatorStop:true},{knownConflict:true},{accountWideConfirmed:true},{existingConnections:0},{host:"UNCONFIGURED_DEVELOPMENT"},{session:"2026-12-21"}])
   assert.equal(ws.ownerPolicyPermit({...policy,...delta},day,now,-Infinity,null),null);
 assert.equal(ws.ownerPolicyPermit(policy,day,now,now-1,null),null);
 assert.equal(ws.ownerPolicyPermit(policy,day,now,-Infinity,{session:day,existingConnections:2}),null);
});
import {EventEmitter} from "node:events";
function rig(reserved=true) {
  let clock=now,opens=0,latest=null, current;
  const publisher=ws.createPaperWsPublisher({
    now:()=>clock,watch:async()=>({session:day,enabled:true,symbols:["005930"]}),
    inventory:async()=>null,ownerPolicy:async()=>policy,blocked:async()=>false,
    reserve:()=>reserved,
    open:async()=>{ opens++; current = new EventEmitter(); current.readyState=1; current.send=()=>{};current.close=()=>{}; return current; },
    publish:async()=>{}, status:x=>{latest=x}, jitter:()=>0
  });
  return {tick:()=>publisher.tick(), latest:()=>latest, get:()=>current, opens:()=>opens, time:()=>{clock+=29_000}};
}
test("no overlap and only confirmed clean close may permit limited policy retry",async()=>{
  const r=rig(); await r.tick();r.get().emit("open");
  await r.tick();assert.equal(r.opens(),1);
  r.get().emit("close",1001);r.time();await r.tick();assert.equal(r.opens(),2);
  r.get().emit("open");r.get().emit("close",1006);r.time();await r.tick();assert.equal(r.opens(),2);
});
test("auth-revoked blocks same-day reconnect and owner denial never opens",async()=>{
  const r=rig();await r.tick();r.get().emit("open");
  r.get().emit("message",Buffer.from(JSON.stringify({type:"error",error:{code:"auth-revoked"}})),false);
  assert.equal(r.latest().reason,"auth_revoked");
  r.get().emit("close",1000);r.time();await r.tick();assert.equal(r.opens(),1);
  const denied=rig(false);await denied.tick();assert.equal(denied.opens(),0);
});
const evidence=(clock,n=0)=>({session:day,enabled:true,reservedFor:"private-kr-orderbook",accountWideConfirmed:true,existingConnections:n,checkedAt:new Date(clock).toISOString()});
function auditRig({measured=false, ready=true}={}) {
  let clock=now,current,attempts=0, latest, closes=0, slot=measured ? evidence(clock) : null;
  const publisher=ws.createPaperWsPublisher({
    now:()=>clock,watch:async()=>({session:day,enabled:true,symbols:["005930"]}),inventory:async()=>slot,
    ownerPolicy:async()=>policy,blocked:async()=>false,reserve:()=>true,existing:async()=>ready,
    open:async()=>{attempts++; if(!ready)return null;current=new EventEmitter();current.readyState=1;
      current.send=()=>{};current.close=()=>{closes++};return current;},
    publish:async()=>{},status:x=>{latest=x},jitter:()=>0
  });
  return {tick:()=>publisher.tick(), attempts:()=>attempts, closes:()=>closes,latest:()=>latest,
    advance:()=>{clock+=6000}, measure:(n=0)=>{slot=evidence(clock,n)},ready:()=>{ready=true},
    open:()=>current.emit("open"),close:(n)=>current.emit("close",n)};
}
test("fresh confirmed inventory cannot override uncertain close latch",async()=>{
  const r=auditRig();await r.tick();r.open();r.close(1006);r.advance();r.measure();await r.tick();
  assert.equal(r.attempts(),1);assert.equal(r.latest().reason,"unverified_socket_close_hold");
});
test("clean retries share cap even as measured evidence replaces owner path",async()=>{
  const r=auditRig();await r.tick();
  for(let i=0;i<3;i++){r.open();r.close(1001);r.advance();r.measure();await r.tick();}
  assert.equal(r.attempts(),3);assert.equal(r.latest().reason,"connection_attempt_limit");
});
test("readiness missing neither opens nor consumes initial owner authorization",async()=>{
  const r=auditRig({ready:false});await r.tick();
  assert.equal(r.attempts(),0);assert.equal(r.latest().reason,"existing_session_unavailable");
  r.ready();r.advance();await r.tick();assert.equal(r.attempts(),1);
});
test("observed collision stops an active measured socket",async()=>{
  const r=auditRig({measured:true});await r.tick();r.open();r.measure(2);await r.tick();
  assert.equal(r.closes(),1);assert.equal(r.latest().reason,"operator_stop");
});
function closer() {
 let t=Date.parse("2026-12-22T15:19:59+09:00"), socket, opens=0, holds=0, shutdowns=0, inventory=null, op=policy, last;
 const pub=ws.createPaperWsPublisher({
   now:()=>t, watch:async()=>({session:new Date(t+32400000).toISOString().slice(0,10),enabled:true,symbols:["005930"]}),
   inventory:async()=>inventory,ownerPolicy:async()=>op,blocked:async()=>false,reserve:()=>true,
   unsafeHold:()=>{holds++},
   open:async()=>{opens++;socket=new EventEmitter();socket.readyState=1;socket.close=()=>{shutdowns++};return socket;},
   publish:async()=>{},status:v=>{last=v},jitter:()=>0
 });
 return {tick:()=>pub.tick(),stop:()=>pub.stop(),at:s=>{t=Date.parse(s)},
   remote:n=>socket.emit("close",n),open:()=>socket.emit("open"),holds:()=>holds,opens:()=>opens,
   shutdowns:()=>shutdowns,last:()=>last,auth:()=>socket.emit("message",Buffer.from(JSON.stringify({type:"error",error:{code:"auth-revoked"}})),false),
   conflict:()=>{inventory=evidence(t,2)},policy:p=>{op=p}};
}
test("end-of-session requested graceful close does not latch next day",async()=>{
 const r=closer();await r.tick();r.open();r.at("2026-12-22T15:20:01+09:00");await r.tick();
 assert.equal(r.shutdowns(),1);r.remote(1000);assert.equal(r.holds(),0);
 r.at("2026-12-23T09:02:00+09:00");r.policy({...policy,session:"2026-12-23"});await r.tick();assert.equal(r.opens(),2);
});
for(const path of ["stop","conflict","auth","end-window"]) {
 test("uncertain close 1006 after "+path+" still creates persistent hold",async()=>{
   const r=closer();await r.tick();r.open();
   if(path==="stop")r.stop();
   if(path==="auth")r.auth();
   if(path==="conflict"){r.conflict();await r.tick();}
   if(path==="end-window"){r.at("2026-12-22T15:20:01+09:00");await r.tick();}
   assert.equal(r.shutdowns(),1);r.remote(1006);assert.equal(r.holds(),1);
 });
}
test("durability reservation failure prevents constructor calls",async()=>{
 const r={opened:0,latest:null};
 const pub=ws.createPaperWsPublisher({
  now:()=>now,watch:async()=>({session:day,enabled:true,symbols:["005930"]}),inventory:async()=>evidence(now),
  blocked:async()=>false,reserve:()=>true, markUnresolved:()=>false,
  open:async()=>{r.opened++;throw Error("must not open");},publish:async()=>{},status:v=>{r.latest=v}
 });
 await pub.tick();
 assert.equal(r.opened,0);assert.equal(r.latest.reason,"unresolved_socket_marker_unavailable");
});
test("unresolved attempt remains on uncertain close and releases only on verified outcomes",async()=>{
 let marked=false, closes=0, clock=now, socket, tok=false;
 const pub=ws.createPaperWsPublisher({
  now:()=>clock,watch:async()=>({session:day,enabled:true,symbols:["005930"]}),inventory:async()=>evidence(clock),
  blocked:async()=>false,reserve:()=>true,
  markUnresolved:()=>{assert.equal(marked,false);marked=true;return true;},
  releaseResolved:()=>{assert.equal(marked,true);marked=false;closes++;return true;},
  open:async()=>{assert.equal(marked,true);if(!tok)return null;socket=new EventEmitter();socket.readyState=1;return socket;},
  publish:async()=>{},status:()=>{},jitter:()=>0
 });
 await pub.tick();assert.equal(marked,false);assert.equal(closes,1);
 clock+=6_000;tok=true;await pub.tick();socket.emit("open");socket.emit("close",1001);
 assert.equal(marked,false);assert.equal(closes,2);
 clock+=6_000;await pub.tick();socket.emit("open");socket.emit("close",1006);
 assert.equal(marked,true);assert.equal(closes,2);
});

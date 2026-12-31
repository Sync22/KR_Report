import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {test} from 'node:test'
import {createPaperWsPublisher} from '../src/server/toss-paper-ws.ts'
class Fake extends EventEmitter {
 readyState=0
 terminate(){this.readyState=3;this.emit('close',1000)}
 close(){this.terminate()}
}
const make=()=>{
 let now=Date.parse('2026-12-16T09:10:00+09:00'), day='2026-12-16', permit=day
 const opened=[],logs=[]
 const p=createPaperWsPublisher({now:()=>now,watch:async()=>({session:day,enabled:true,symbols:['005930']}),
 inventory:async()=>({session:permit,enabled:true,reservedFor:'private-kr-orderbook',accountWideConfirmed:true,existingConnections:0,checkedAt:new Date(now-1000).toISOString()}),
 blocked:async()=>false,reserve:()=>true,open:async()=>{let s=new Fake();opened.push(s);return s},publish:async()=>true,status:x=>logs.push(x),jitter:()=>0})
 return {p,opened,logs,roll:(d)=>{day=d;now=Date.parse(d+'T09:10:00+09:00')},permit:d=>permit=d}
}
test('old auth revoke cannot reopen same day, next day requires fresh admission',async()=>{
 const x=make();await x.p.tick();assert.equal(x.opened.length,1)
 let s=x.opened[0];s.readyState=1;s.emit('open');s.emit('message',Buffer.from('{"type":"error","error":{"code":"auth-revoked"}}'),false)
 assert.equal(x.logs.at(-1).reason,'auth_revoked')
 await x.p.tick();assert.equal(x.opened.length,1)
 x.roll('2026-12-17');await x.p.tick();assert.equal(x.opened.length,1)
 assert.equal(x.logs.at(-1).reason,'awaiting_account_inventory')
 x.permit('2026-12-17');await x.p.tick();assert.equal(x.opened.length,2); assert.equal(x.logs.at(-1).session,'2026-12-17')
 x.p.stop();x.roll('2026-12-18');x.permit('2026-12-18');await x.p.tick();assert.equal(x.opened.length,2)
})
test('rollover ends old socket before opening a new one',async()=>{
 const x=make();await x.p.tick()
 const old=x.opened[0];old.readyState=1;old.emit('open')
 x.roll('2026-12-17');x.permit('2026-12-17');await x.p.tick();await x.p.tick()
 assert.equal(old.readyState,3); assert.equal(x.opened.length,2)
 x.roll('2026-12-16');await x.p.tick(); assert.equal(x.opened.length,2)
})


test("open-market stale watchlist is distinguishable from market closed and missing capacity",async()=>{
 let now=Date.parse("2026-12-22T09:03:00+09:00"), watchDay="2026-12-18", reads=0, opens=0;
 const logs=[];
 const p=createPaperWsPublisher({now:()=>now,
  watch:async()=>({session:watchDay,enabled:true,symbols:["005930"]}),inventory:async()=>{reads++;return null;},
  blocked:async()=>false,open:async()=>{opens++;throw new Error("should not open")},publish:async()=>false,status:x=>logs.push(x)});
 await p.tick();assert.equal(logs.at(-1).reason,"watchlist_required");assert.equal(reads,1); // read-only known-conflict check even with a stale watchlist
 watchDay="2026-12-22";await p.tick();assert.equal(logs.at(-1).reason,"awaiting_account_inventory");assert.equal(reads,2);
 now=Date.parse("2026-12-22T15:21:00+09:00");await p.tick();assert.equal(logs.at(-1).reason,"outside_window");assert.equal(reads,3); // known-collision check still stays local
 assert.equal(opens,0);
});
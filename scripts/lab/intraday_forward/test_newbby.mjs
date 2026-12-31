import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeLowStructures } from "./strategy-web/src/domain/chart-lab/low-structure.ts";
import { review } from "./newbby.mjs";

function fixture() {
  const t = Date.parse("2026-12-15T10:00:00+09:00");
  const stamp = offset => new Date(t+offset*1000).toISOString();
  const history = Array.from({length:30},(_,i)=>{
    let p=10000+i*2;
    if(i===22)p=9900;
    if(i===23)p=9940;
    if(i===24)p=9950;
    if(i===25)p=9960;
    if(i===26)p=9970;
    if(i>=27)p=9980+(i-27)*2;
    return {start:stamp(i*60),end:stamp(i*60+60),received:stamp(i*60+190),
      open:p,high:p+20,low:p-20,close:p,volume:4000};
  });
  const bar={start:stamp(1800),end:stamp(1860),received:stamp(1990),
    open:9990,high:10035,low:9970,close:10020,volume:4000};
  return {symbol:"005930",history,bar};
}

test("a confirmed low and a later reclaim create an independent strategy proposal",()=>{
  const input=fixture();
  const out=review(input);
  assert.equal(out.reason,"pullback_reclaim");
  assert.ok(out.passed);
  assert.equal(out.basisTime,input.history[22].end);
  assert.ok(out.knownAt<input.bar.start);
  assert.ok(out.atr>0);
});

test("a low revealed after the trigger starts cannot create a proposal",()=>{
  const input=fixture();
  for(const row of input.history.slice(23))row.received=input.bar.end;
  const out=review(input);
  assert.equal(out.passed,false);
});

test("a continued selloff or a thin bounce cannot create a proposal",()=>{
  const input=fixture();
  assert.equal(review({...input,bar:{...input.bar,close:9930,low:9910}}).reason,"reclaim_wait");
  assert.equal(review({...input,bar:{...input.bar,volume:1}}).reason,"liquidity_wait");
});

test("typed 1-minute model does not confirm a low across a missing minute",()=>{
  const input=fixture();
  const rows=input.history.slice(0,27).map(r=>({...r,time:r.end,missingBarsBefore:0}));
  rows[23].missingBarsBefore=1;
  const result=analyzeLowStructures(rows,{timeframe:"1m",confirmedThrough:rows.at(-1).time,
    params:{leftBars:2,rightBars:1}});
  assert.ok(!result.pivots.some(x=>x.occurredAt===rows[22].time));
  rows[23].missingBarsBefore=undefined;
  assert.equal(analyzeLowStructures(rows,{timeframe:"1m",confirmedThrough:rows.at(-1).time}).reason,
    "1m-session-continuity-required");
});

test("live research rejects a low that only appears known because of the raw clock",()=>{
  const input=fixture();
  const later=input.bar.end;
  for (const row of input.history) row.deskKnownBy=row.received;
  const qualified=review({...input,verifyDeskSeen:true});
  assert.ok(qualified.passed);
  assert.ok(qualified.deskKnownBy<input.bar.start);
  for (const row of input.history.slice(23)) row.deskKnownBy=later;
  assert.equal(review({...input,verifyDeskSeen:true}).passed,false);
  assert.equal(review(input).passed,true);
});
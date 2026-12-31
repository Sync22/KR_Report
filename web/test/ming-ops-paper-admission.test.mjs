import test from "node:test";
import assert from "node:assert/strict";
import { prepareVerifiedPaperAdmission } from "../src/server/toss-paper-admission.ts";
import { inventoryPermit } from "../src/server/toss-paper-ws.ts";
import { activeWatchlist } from "../src/server/toss-paper-publisher.ts";

const now=Date.parse("2026-12-22T09:02:30+09:00");
const checkedAt="2026-12-22T08:59:30+09:00";
const input={requestedSession:"2026-12-22",approvedSymbols:["005930","0091L0"],accountWideConfirmed:true,existingConnections:0,checkedAt};
test("valid date-specific proof is carried unchanged and accepted by real WS consumers",()=>{
 const p=prepareVerifiedPaperAdmission(input,now);
 assert.equal(p.slot.checkedAt,checkedAt);
 assert.equal(inventoryPermit(p.slot,input.requestedSession,now,-Infinity),Date.parse(checkedAt));
 assert.deepEqual(activeWatchlist(p.watchlist,now)?.symbols,input.approvedSymbols);
});
test("prior day, stale proof, future clock, nonconfirming clients and duplicate symbols are refused",()=>{
 const invalid=[
  {...input,requestedSession:"2026-12-18"},
  {...input,checkedAt:"2026-12-18T09:18:20+09:00"},
  {...input,checkedAt:"2026-12-22T09:03:20+09:00"},
  {...input,checkedAt:"2026-12-22T08:57:59+09:00"},
  {...input,accountWideConfirmed:false},
  {...input,existingConnections:2},
  {...input,approvedSymbols:["000660","000660"]},
  {...input,approvedSymbols:["../foo"]},
 ];
 for(const proposed of invalid) assert.throws(()=>prepareVerifiedPaperAdmission(proposed,now));
});
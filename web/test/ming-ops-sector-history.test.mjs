import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureTossSectorSnapshot } from "../src/server/toss-sector-capture.ts";
test("later slices preserve earlier raw provider snapshots", async (t) => {
  const dir=mkdtempSync(join(tmpdir(),"kr-sector-history-"));
  try{
    let now=Date.parse("2026-12-21T16:20:00Z");
    t.mock.method(Date,"now",()=>now);
    const session={tradingDate:"2026-12-21",start:now-3600000,end:now+3600000};
    let price="120";
    const payload=result=>Promise.resolve({result,rateLimit:{}});
    const client={getSectorCatalog:()=>payload({sectors:[]}), getSectorRankings:()=>payload({rankings:[{rank:1,sectorId:"AA",name:"AA",changeRate:"1",tradingAmount:price,marketCapitalization:"500",currency:"KRW"}]})};
    const input={marketCountry:"US",duration:"1w",type:"TOP_GAINERS"};
    await captureTossSectorSnapshot(client,input,dir,session);
    now+=300000;price="340";
    await captureTossSectorSnapshot(client,input,dir,session);
    const history=join(dir,"history","US","2026-12-21");
    const slots=readdirSync(history).sort();
    assert.equal(slots.length,2);
    assert.deepEqual(slots.map(slot=>JSON.parse(readFileSync(join(history,slot,"US-1w-TOP_GAINERS.json"),"utf8")).data.rankings[0].tradingAmount),["120","340"]);
    assert.equal(JSON.parse(readFileSync(join(dir,"US-1w-TOP_GAINERS.json"),"utf8")).data.rankings[0].tradingAmount,"340");
  }finally{rmSync(dir,{recursive:true,force:true});}
});
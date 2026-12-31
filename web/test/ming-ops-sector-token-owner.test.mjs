import test from "node:test";
import assert from "node:assert/strict";
import { TossOpenApiClient } from "../src/server/toss-openapi.ts";

import {approvedFixture,testGrantJournal} from "./approved-toss-fixture.mjs";

const config = { clientId:"test", clientSecret:"test", liveEnabled:true, configured:true, timeoutSeconds:2, baseUrl:"https://openapi.tossinvest.com", explicitGrantOnly:true };
const prices = ["005930"];
const allow = () => {};
function fixture(t) {
  let grants=0, reads=0, reject=false, now=1000000;
  const client = new TossOpenApiClient(config, async (input, init) => {
    if(init.method==="POST" && new URL(input).pathname==="/oauth2/token"){
      grants++;return Response.json({access_token:"test-only",token_type:"Bearer",expires_in:120});
    }
    reads++;
    if(reject) return Response.json({error:"denied"},{status:401});
    return Response.json({result:[{symbol:prices[0],timestamp:"2026-12-22T00:30:00+09:00",lastPrice:100,currency:"KRW"}]});
  },()=>now,testGrantJournal(t));
  return {client, counts:()=>[grants,reads], reject:()=>{reject=true;}, expire:()=>{now+=121000;}};
}
test("normal reads and summary cannot issue a missing MING token", async (t) => {
  const {client,counts}=fixture(t);
  await assert.rejects(client.getPrices(prices),/session is unavailable/i);
  await assert.rejects(client.getPrices(prices,allow),/session is unavailable/i);
  await assert.rejects(client.ensureMarketSummarySession(allow),/session is unavailable/i);
  assert.deepEqual(counts(),[0,0]);
});
test("single approved grant serves current reads but a 401 does not issue again", async (t) => {
  const {client,counts,reject}=fixture(t);
  assert.equal(await client.ensureSectorOperatorSession(approvedFixture),true);
  assert.equal(await client.ensureSectorOperatorSession(approvedFixture),true);
  assert.equal((await client.getPrices(prices)).result[0].symbol,prices[0]);
  reject();
  await assert.rejects(client.getPrices(prices),err=>err.statusCode===401);
  assert.equal(await client.hasExistingToken(),false);
  assert.equal(await client.ensureSectorOperatorSession(approvedFixture),false);
  assert.deepEqual(counts(),[1,2]);
});
test("expired MING token does not cause a new grant from callers", async (t) => {
  const {client,counts,expire}=fixture(t);
  assert.equal(await client.ensureSectorOperatorSession(approvedFixture),true);
  expire();
  assert.equal(await client.hasExistingToken(),false);
  await assert.rejects(client.getPrices(prices),/session is unavailable/i);
  assert.equal(await client.ensureSectorOperatorSession(approvedFixture),false);
  assert.deepEqual(counts(),[1,0]);
});
test("missing journal and malformed approval cannot mint a token",async()=>{
 let calls=0;
 const client=new TossOpenApiClient(config,async()=>{calls++;throw Error("unexpected");});
 await assert.rejects(client.ensureSectorOperatorSession(allow),/Invalid Toss operator approval/);
 assert.equal(await client.ensureSectorOperatorSession(approvedFixture),false);
 await assert.rejects(client.getPrices(prices),/session is unavailable/i);
 assert.equal(calls,0);
});

// Explicit synthetic approval and real temporary owner journal; no live client or credentials.
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import assert from "node:assert/strict";
import {TossOpenApiClient,createTossOperatorGrantJournal} from "../src/server/toss-openapi.ts";
export const approvedFixture=Object.freeze({approvalId:"a".repeat(64),assertOpen:()=>{}});
export function testGrantJournal(t){
 const dir=mkdtempSync(join(tmpdir(),"toss-test-owner-"));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 return createTossOperatorGrantJournal(dir);
}

export async function approvedTestClient(t,config,fetchImpl,now=Date.now) {
 const client=new TossOpenApiClient(config,fetchImpl,now,testGrantJournal(t));
 assert.equal(await client.ensureSectorOperatorSession(approvedFixture),true);
 return client;
}

import assert from "node:assert/strict";
import { generateKeyPairSync, publicEncrypt, sign } from "node:crypto";
import { test } from "node:test";
import { parseSignedBook, TOSS_MARKET } from "./book.mjs";

const desk = generateKeyPairSync("rsa",{modulusLength:3072});
const ming = generateKeyPairSync("ed25519");
const now = new Date("2026-12-15T12:30:05+09:00");
const book = { symbol:"005930", timestamp:"2026-12-15T12:30:04+09:00", bid:172300,bidSize:70,ask:172400,askSize:100 };
function frame(raw) {
  const bytes=publicEncrypt({ key:desk.publicKey,oaepHash:"sha256" },Buffer.from(JSON.stringify(raw)));
  return { v:1,enc:bytes.toString("base64"),sig:sign(null,bytes,ming.privateKey).toString("base64") };
}
function parse(raw){return parseSignedBook(frame(raw),"005930",ming.publicKey,desk.privateKey,now);}

test("authenticated legacy domestic Toss snapshot exposes book and real receive time",()=>{
  const accepted=parse(book);
  assert.equal(accepted.status,"fresh");
  assert.equal(accepted.market,TOSS_MARKET);
  assert.equal(accepted.reportedMarket,null);
  assert.equal(accepted.phase,null);
  assert.equal(accepted.receivedAt,now.toISOString());
  assert.equal(accepted.timestamp,book.timestamp);
  assert.equal(accepted.verified,true);
  assert.equal(accepted.askSize,100);
});

test("wrong market and declared auction fail the selected market contract",()=>{
  assert.equal(parse({...book,market:"KRX"}).status,"market_mismatch");
  assert.equal(parse({...book,phase:"auction"}).status,"market_mismatch");
});

test("stale, future, crossed and invalid size never become fresh",()=>{
  assert.equal(parse({...book,timestamp:"2026-12-14T15:00:00+09:00"}).status,"stale");
  assert.equal(parse({...book,timestamp:"2026-12-15T12:30:06+09:00"}).status,"stale");
  assert.equal(parse({...book,bid:172500}).status,"invalid");
  assert.equal(parse({...book,askSize:0}).status,"invalid");
});

test("a wrong signer and a substituted symbol are rejected",()=>{
  const other=generateKeyPairSync("ed25519");
  assert.equal(parseSignedBook(frame(book),"005930",other.publicKey,desk.privateKey,now).status,"invalid");
  assert.equal(parse({...book,symbol:"0091L0"}).status,"invalid");
});
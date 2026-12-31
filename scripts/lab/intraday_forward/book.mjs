import { createPrivateKey, createPublicKey, privateDecrypt, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join,isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";

export const TOSS_MARKET = "TOSS_KR_INTEGRATED";
const keys = process.env.STOCK_MONITOR_RELAY_KEY_DIR;
const root = process.env.STOCK_MONITOR_RELAY_ROOT;
const symbolPattern = /^[A-Z0-9]{6}$/;
const stampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function parseSignedBook(frame, symbol, publicKey, privateKey, received) {
  const invalid = { symbol, status: "invalid" };
  if (!symbolPattern.test(symbol) || frame?.v !== 1 ||
      typeof frame.enc !== "string" || frame.enc.length !== 512 ||
      typeof frame.sig !== "string" || frame.sig.length !== 88) return invalid;
  try {
    const encrypted = Buffer.from(frame.enc, "base64");
    const signature = Buffer.from(frame.sig, "base64");
    if (encrypted.length !== 384 || signature.length !== 64 ||
        !verify(null, encrypted, publicKey, signature)) return invalid;
    const raw = JSON.parse(privateDecrypt({ key: privateKey, oaepHash: "sha256" }, encrypted).toString("utf8"));
    if (raw.symbol !== symbol || typeof raw.timestamp !== "string" ||
        !stampPattern.test(raw.timestamp) || !Number.isFinite(Date.parse(raw.timestamp))) return invalid;
    const { bid, bidSize, ask, askSize } = raw;
    if (![bid,bidSize,ask,askSize].every(value => Number.isSafeInteger(value) && value > 0 && value <= 10**10)
        || bid >= ask) return invalid;
    const observed = { symbol, timestamp: raw.timestamp, receivedAt: received.toISOString(),
      market: TOSS_MARKET, reportedMarket: typeof raw.market === "string" ? raw.market : null,
      phase: typeof raw.phase === "string" ? raw.phase : null,
      source: "TOSS_SIGNED_ORDERBOOK", verified: true, bid, bidSize, ask, askSize };
    // The pinned MING publisher's v1 contract is its Korean Toss REST book.
    // An absent venue in that signed payload never asserts a single exchange.
    if ((raw.market !== undefined && raw.market !== TOSS_MARKET) ||
        (raw.session !== undefined && raw.session !== "regular") ||
        (raw.phase !== undefined && raw.phase !== "continuous")) {
      return { ...observed, status: "market_mismatch" };
    }
    const age = received.getTime() - Date.parse(raw.timestamp);
    if (age < 0 || age > 4_000) return { ...observed, status: "stale" };
    return { ...observed, status: "fresh" };
  } catch {
    return invalid;
  }
}

async function read(symbol, publicKey, privateKey) {
  let file;
  try {
    if(!root||!isAbsolute(root))return {symbol,status:"unavailable"};
    file = await open(join(root,symbol + ".json"),"r");
    const packet = Buffer.alloc(769);
    const {bytesRead} = await file.read(packet,0,packet.length,0);
    const received = new Date();
    if (bytesRead === packet.length) return { symbol,status:"invalid" };
    return parseSignedBook(JSON.parse(packet.toString("utf8",0,bytesRead)),symbol,publicKey,privateKey,received);
  } catch {
    return { symbol,status:"unavailable" };
  } finally {
    if (file) await file.close().catch(()=>{});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const symbols = [...new Set(process.argv.slice(2))];
  if (symbols.length < 1 || symbols.length > 10 || !symbols.every(symbol => symbolPattern.test(symbol))) process.exit(2);
  if(!keys||!root||!isAbsolute(keys)||!isAbsolute(root))process.exit(2);
  const publicKey = createPublicKey(readFileSync(join(keys,"operator-public.pem")));
  const privateKey = createPrivateKey(readFileSync(join(keys,"development-private.pem")));
  console.log(JSON.stringify(await Promise.all(symbols.map(symbol => read(symbol,publicKey,privateKey)))));
}
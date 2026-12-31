import { PUBLIC_OPERATOR_ARMED } from "./toss-recurring-kr-proof.ts";
import "server-only";
import { inPaperWindow, productionKrDay, recurringEnabled } from "./toss-recurring-kr-proof.ts";
import { createPrivateKey, createPublicKey, publicEncrypt, randomUUID, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { open, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { mainTossClient, TossOpenApiError, type ObservePaperOrderbook, type PaperOrderbookQuote } from "./toss-openapi.ts";

const DAY_OFFSET_MS = 9 * 60 * 60 * 1000;
const POLL_MS = 3_000;
const ERROR_PAUSE_MS = 30_000;
const MAX_QUOTE_AGE_MS = 4_000;
const MAX_MANIFEST_BYTES = 512;
const once = Symbol.for("kr-report.toss-paper-shadow-publisher");
const processState = globalThis as typeof globalThis & { [once]?: boolean };
const code = /^[A-Z0-9]{6}$/;
type Watchlist = { session: string; symbols: string[] };
type Dependencies = {
  now: () => number;
  manifest: () => Promise<unknown>;
  quote: (symbol: string, observe: ObservePaperOrderbook) => Promise<PaperOrderbookQuote | null>;
  publish: (value: PaperOrderbookQuote) => Promise<void>;
  onHalt: (session: string, status: number) => void;
  onStatus?: (status: PublisherStatus) => void;
};
type PublisherStatus = {
  observedAt: string;
  session: string;
  symbol: string | null;
  reason: Parameters<ObservePaperOrderbook>[0] | "published" | "manifest_inactive" | "outside_window"
    | "daily_block" | "provider_error" | "quote_unavailable" | "watch_changed"
    | "timestamp_rejected" | "duplicate_timestamp" | "mailbox_error";
  providerHttp: number | null;
  providerAt: string | null;
  lastPublishedAt: string | null;
};

export function activeWatchlist(input: unknown, now: number): Watchlist | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const { enabled, session, symbols, observationOnly, usableForFill } = input as Record<string,unknown>;
  if (observationOnly===true || usableForFill===false) return null;
  const clock = new Date(now + DAY_OFFSET_MS).toISOString();
  if (enabled !== true || session !== clock.slice(0,10) || !marketWindowOpen(clock) ||
      !Array.isArray(symbols) || symbols.length < 1 || symbols.length > 10 ||
      symbols.some(symbol => typeof symbol !== "string" || !code.test(symbol)) ||
      new Set(symbols).size !== symbols.length) return null;
  return { session, symbols };
}

// An in-memory observation projection, never a rollover or a formal manifest.
// Exact December KRX dates mirror the approved MING rollover calendar. A stale
// list is not projected past this bounded calendar; a current formal list is
// accepted as before outside that calendar. No provider, owner or token action.
const observationSessions=["2026-12-18","2026-12-21","2026-12-22","2026-12-23","2026-12-24","2026-12-28","2026-12-29","2026-12-30"];
const observationActivation=new Set(observationSessions.slice(3));
// Public source has no approved watchlist. Callers must supply the separately verified scope.
export type ObservationWatchlist=Watchlist & {manifestSession:string;observationOnly:true;usableForFill:false};
export function activeObservationWatchlist(input:unknown,now:number,approvedSymbols:readonly string[]=[]):ObservationWatchlist|null {
  if(approvedSymbols.length!==6 || new Set(approvedSymbols).size!==6 || approvedSymbols.some(x=>!code.test(x)))return null;
  const observationCodes=approvedSymbols.join(",");
  if(!input || typeof input!=="object" || Array.isArray(input) || !Number.isFinite(now)) return null;
  const raw=input as Record<string,unknown>;
  const clock=new Date(now+DAY_OFFSET_MS), date=clock.toISOString(), session=date.slice(0,10);
  if(clock.getUTCDay()===0 || clock.getUTCDay()===6 || !marketWindowOpen(date) ||
     Object.keys(raw).sort().join(",")!=="enabled,session,symbols" || raw.enabled!==true ||
     typeof raw.session!=="string" || !Array.isArray(raw.symbols) || raw.symbols.length!==6 ||
     raw.symbols.some(symbol=>typeof symbol!=="string") || raw.symbols.join(",")!==observationCodes) return null;
  if(recurringEnabled()){
    const day=productionKrDay(now,session);
    if(!day || !inPaperWindow(day,now,session))return null;
    // One bounded observation bridge after the failed Dec 30 rollover. Never a formal watch or WS grant.
    const yearEndCarry=false; // Private historical watchlist carry is never published.
    if(raw.session!==session && raw.session!==day.previousTradingDay && !yearEndCarry)return null;
    return {session,symbols:[...raw.symbols],manifestSession:raw.session,observationOnly:true,usableForFill:false};
  }
  if(session>="2026-12-18" && session<="2026-12-31" && !observationSessions.includes(session)) return null;
  if(raw.session!==session && (!observationActivation.has(session) || !observationSessions.includes(raw.session) || raw.session>session)) return null;
  return {session,symbols:[...raw.symbols],manifestSession:raw.session,observationOnly:true,usableForFill:false};
}

function marketWindowOpen(kstClock: string) {
  if(recurringEnabled()){
    const now=Date.parse(kstClock)-DAY_OFFSET_MS,session=kstClock.slice(0,10);
    return inPaperWindow(productionKrDay(now,session),now,session);
  }
  const clock = kstClock.slice(11,19);
  return clock >= "09:01:00" && clock < "15:20:00";
}

export function encodePaperPacket(value: object, recipient: KeyObject, signer: KeyObject) {
  const encrypted = publicEncrypt({ key: recipient, oaepHash: "sha256" }, Buffer.from(JSON.stringify(value)));
  return { v: 1, enc: encrypted.toString("base64"), sig: sign(null,encrypted,signer).toString("base64") };
}

export function createPublisher(deps: Dependencies) {
  let busy = false;
  let halted: { session: string; status: number; symbol: string } | null = null;
  let lastPublishedAt: string | null = null;
  let watchSession: string | null = null;
  let watchKey = "";
  let next = 0;
  let nextReadAt = 0;
  const lastPublished = new Map<string,number>();

  return async function tick() {
    if (busy || deps.now() < nextReadAt) return;
    busy = true;
    try {
      const manifest = await deps.manifest();
      const now = deps.now();
      const kstClock = new Date(now + DAY_OFFSET_MS).toISOString();
      const session = kstClock.slice(0,10);
      const watch = activeWatchlist(manifest,now);
      const report = (reason: PublisherStatus["reason"], symbol: string | null, providerHttp: number | null = null, providerAt: string | null = null) => {
        deps.onStatus?.({ observedAt:new Date(deps.now()).toISOString(), session, symbol, reason, providerHttp, providerAt, lastPublishedAt });
      };
      if (halted?.session === session) {
        report("daily_block",halted.symbol,halted.status);
        return;
      }
      if (!watch) {
        report(marketWindowOpen(kstClock) ? "manifest_inactive" : "outside_window",null);
        return;
      }
      const key = watch.symbols.join(",");
      if (watchSession !== watch.session) lastPublished.clear();
      if (watchSession !== watch.session || watchKey !== key) {
        watchSession = watch.session;
        watchKey = key;
        next = 0;
      }
      const symbol = watch.symbols[next++ % watch.symbols.length];
      nextReadAt = deps.now() + POLL_MS;
      const provider: { stage: PublisherStatus["reason"]; http: number | null } = { stage:"quote_unavailable", http:null };
      let quote: PaperOrderbookQuote | null;
      try {
        quote = await deps.quote(symbol,(stage,http) => { provider.stage = stage; provider.http = http; });
      } catch (error) {
        const http = error instanceof TossOpenApiError ? error.statusCode ?? provider.http : provider.http;
        if (http !== null && error instanceof TossOpenApiError && [401,403,429].includes(error.statusCode ?? 0)) {
          halted = { session:watch.session, status:http, symbol };
          report("daily_block",symbol,http);
          deps.onHalt(watch.session,http);
        } else {
          nextReadAt = deps.now() + ERROR_PAUSE_MS;
          report("provider_error",symbol,http);
        }
        return;
      }
      if (!quote || quote.symbol !== symbol) {
        report(provider.stage,symbol,provider.http);
        return;
      }
      const providerAt = Date.parse(quote.timestamp);
      const current = activeWatchlist(await deps.manifest(),deps.now());
      const age = deps.now() - providerAt;
      if (!current || current.session !== watch.session || !current.symbols.includes(symbol)) {
        report("watch_changed",symbol,provider.http);
        return;
      }
      if (!Number.isFinite(age) || age < 0 || age > MAX_QUOTE_AGE_MS) {
        report("timestamp_rejected",symbol,provider.http);
        return;
      }
      const canonicalProviderTime = new Date(providerAt).toISOString();
      if (providerAt <= (lastPublished.get(symbol) ?? 0)) {
        report("duplicate_timestamp",symbol,provider.http,canonicalProviderTime);
        return;
      }
      try {
        await deps.publish(quote);
      } catch (error) {
        report("mailbox_error",symbol,provider.http,canonicalProviderTime);
        throw error;
      }
      lastPublished.set(symbol,providerAt);
      lastPublishedAt = new Date(deps.now()).toISOString();
      report("published",symbol,provider.http,canonicalProviderTime);
    } finally {
      busy = false;
    }
  };
}

export async function readManifest(path: string): Promise<unknown> {
  let file;
  try {
    file = await open(path,"r");
    const bytes = Buffer.alloc(MAX_MANIFEST_BYTES + 1);
    const { bytesRead } = await file.read(bytes,0,bytes.length,0);
    if (bytesRead > MAX_MANIFEST_BYTES) return null;
    return JSON.parse(bytes.toString("utf8",0,bytesRead));
  } catch {
    return null;
  } finally {
    if (file) await file.close().catch(()=>{});
  }
}

export async function replaceSnapshot(mailbox: string, quote: PaperOrderbookQuote, recipient: KeyObject, signer: KeyObject) {
  if (!code.test(quote.symbol)) throw new TypeError("Invalid quote symbol");
  await replaceJson(mailbox,quote.symbol,encodePaperPacket(quote,recipient,signer));
}

export async function replaceJson(directory: string, name: string, payload: unknown,
  {platform=process.platform,renameFile=rename,sleep=delay,random=Math.random}={}) {
  const final = join(directory,name + ".json");
  const temporary = join(directory,"." + name + "." + randomUUID() + ".tmp");
  try {
    await writeFile(temporary,JSON.stringify(payload),{flag:"wx",mode:0o600});
    // A Windows reader can briefly deny replacement of generation.json or a quote.
    for (let retry=0;;retry++) {
      try { await renameFile(temporary,final); break; }
      catch (error) {
        if (platform!=="win32" || retry>=8 ||
            !["EPERM","EBUSY","EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        // Sharing violations may last beyond a single event-loop turn.
        const base=[4,8,16,24,32,40,48,64][retry];
        await sleep(Math.max(1,Math.min(77,Math.round(base*(0.8+0.4*random())))));
      }
    }
  } catch (error) {
    await unlink(temporary).catch(()=>{});
    throw error;
  }
}

function localDirectory(value: string | undefined): value is string {
  return !!value && isAbsolute(value) && /^[A-Za-z]:[\\/]/.test(value);
}

export function startPaperPublisher() {
  if (!PUBLIC_OPERATOR_ARMED) return;
  if (process.env.NODE_ENV !== "production" || process.env.COMPUTERNAME?.toUpperCase() !== "UNCONFIGURED_OPERATOR" ||
      process.env.STOCK_MONITOR_PAPER_SHADOW_ENABLED !== "1" ||
      process.env.STOCK_MONITOR_PAPER_SHADOW_TRANSPORT === "ws" || processState[once]) return;
  const keyDir = process.env.STOCK_MONITOR_PAPER_PILOT_KEY_DIR;
  const mailbox = process.env.STOCK_MONITOR_PAPER_PILOT_WIRE_DIR;
  if (!localDirectory(keyDir) || !localDirectory(mailbox)) return;
  let recipient: KeyObject, signer: KeyObject;
  try {
    recipient = createPublicKey(readFileSync(join(keyDir,"research-public.pem")));
    signer = createPrivateKey(readFileSync(join(keyDir,"operator-private.pem")));
    if (recipient.asymmetricKeyType !== "rsa" || recipient.asymmetricKeyDetails?.modulusLength !== 3072 ||
        signer.asymmetricKeyType !== "ed25519") return;
  } catch { return; }
  processState[once] = true;
  let writingStatus = false;
  let savedStatus = "";
  let lastStatusWrite = 0;
  const tick = createPublisher({
    now: Date.now,
    manifest: () => readManifest(join(keyDir,"shadow-watchlist.json")),
    quote: (symbol,observe) => mainTossClient().borrowPaperOrderbook(symbol,observe),
    publish: quote => replaceSnapshot(mailbox,quote,recipient,signer),
    onHalt: (session,status) => console.warn("Toss paper publisher suspended",session,status),
    onStatus: status => {
      const key = [status.session,status.reason,status.providerHttp].join(":");
      const now = Date.now();
      if (writingStatus || (savedStatus === key && now - lastStatusWrite < 15_000)) return;
      writingStatus = true;
      void replaceJson(keyDir,"shadow-publisher-status",{ ...status, pid:process.pid })
        .then(() => { savedStatus = key; lastStatusWrite = now; })
        .catch(() => {})
        .finally(() => { writingStatus = false; });
    }
  });
  const loop = async () => {
    try { await tick(); }
    catch { console.warn("Toss paper publisher could not publish to its configured mailbox"); }
    setTimeout(loop,POLL_MS).unref();
  };
  setTimeout(loop,POLL_MS).unref();
}

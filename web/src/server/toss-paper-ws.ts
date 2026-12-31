import {socketEvidence} from "./toss-paper-observation-diagnostic.ts";

import "server-only";
import { randomUUID } from "node:crypto";
import type WebSocket from "ws";
import { PaperSocketImportError, type PaperOrderbookQuote } from "./toss-openapi.ts";
import { activeWatchlist } from "./toss-paper-publisher.ts";
import { nextBoundedAckWait } from "./toss-paper-ws-telemetry.ts";

const OFFSET = 9 * 60 * 60 * 1000;
const FRESH_MS = 4_000;
const PING_MS = 60_000;
const MAX_FRAME_BYTES = 64 * 1024;
const SYMBOL = /^[0-9A-Z]{6}$/;
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const TOPIC = /^orderbook:kr:([0-9A-Z]{6})$/;

export type WsGeneration = { session:string; id:string; openedAt:string };
type RunStatus = {
  session:string; reason:string; checkedAt:string; http:number | null;
  lastPublishedAt:string | null; subscriptions:number; generation:string | null;
  ackAt:string | null; pongAt:string | null; freshSymbols:string[];
  admissionBasis:"measured_inventory" | "ming_exclusive_policy" | null;
};
type Dependencies = {
  now:() => number;
  watch:() => Promise<unknown>;
  inventory:() => Promise<unknown>;
  ownerPolicy?:() => Promise<unknown>;
  blocked:(session:string) => Promise<boolean | "unverified_socket_close_hold">;
  reserve?:(session:string) => boolean;
  claimRecovery?:(session:string,attemptId:string,symbols:string[]) => "recovery_not_armed" | "recovery_spent" | null;
  claimInitial?:(session:string,attemptId:string,symbols:string[]) => string | null;
  paperWindow?:(now:number,session:string)=>boolean;
  initialWindow?:(now:number,session:string)=>boolean;
  existing?:() => Promise<boolean>;
  unsafeHold?:() => void;
  markUnresolved?:(session:string,attemptId:string) => boolean;
  ownsAttempt?:() => boolean;
  releaseResolved?:() => boolean;
  open:() => Promise<WebSocket | null>;
  begin?:(generation:WsGeneration) => Promise<void>;
  end?:(generation:WsGeneration) => Promise<void>;
  publish:(quote:PaperOrderbookQuote,generation:WsGeneration,receivedAt?:number) => Promise<void | boolean>;
  status:(state:RunStatus) => void;
  jitter?:() => number;
  diagnostic?:(receipt:Record<string,unknown>) => void;
  timing?:(receipt:Record<string,unknown>) => void;
};
type Connection = {
  socket:WebSocket; inventoryAt:number; opened:boolean; stop:boolean;
  announcedUntil:number; declaredKey:string; request:{ id:string; deadline:number; requestedAt:number; budgetMs:number; topics:Set<string> } | null;
  acked:Set<string>; pilot:string | null; nextDeclare:number; retries:number; pingAt:number; pongUntil:number;
  beginAttempts:number; beginRetryAt:number;
  generation:WsGeneration | null; ready:boolean; ackAt:number | null; pongAt:number | null;
  ending?:Promise<boolean>;
  localCloseRequestedAt?:number;
};

function record(value:unknown): value is Record<string,unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function kstClock(now:number) {
  return new Date(now + OFFSET).toISOString();
}

function regularOverlap(now:number,session:string) {
  const local = kstClock(now);
  const day = new Date(now + OFFSET).getUTCDay();
  return day >= 1 && day <= 5 && local.slice(0,10) === session &&
    local.slice(11,19) >= "09:01:00" && local.slice(11,19) < "15:20:00";
}

function timestamp(value:unknown) {
  return typeof value === "string" && STAMP.test(value) ? Date.parse(value) : NaN;
}

export function inventoryPermit(value:unknown,session:string,now:number,newerThan:number) {
  if (!record(value) || value.session !== session || value.enabled !== true ||
      value.reservedFor !== "private-kr-orderbook" || value.accountWideConfirmed !== true ||
      (value.existingConnections !== 0 && value.existingConnections !== 1)) return null;
  const checked = timestamp(value.checkedAt);
  if (!Number.isFinite(checked) || checked > now || now - checked > 300_000 || checked <= newerThan) return null;
  return checked;
}

function validOwnerPolicy(value:unknown,session:string) {
  return record(value) && value.schemaVersion === 1 && value.enabled === true &&
    value.session === session && value.host === "UNCONFIGURED_OPERATOR" && value.owner === "UNCONFIGURED_OPERATOR" &&
    value.authority === "operator-exclusive" &&
    value.accountWideConfirmed === false && value.existingConnections === null &&
    value.knownConflict === false && value.operatorStop === false;
}

function observedCollision(value:unknown,session:string) {
  return record(value) && value.session === session &&
    typeof value.existingConnections === "number" && value.existingConnections >= 2;
}

export function ownerPolicyPermit(value:unknown,session:string,now:number,newerThan:number,inventory:unknown) {
  // A blind owner-policy path is single-attempt. Every reconnect requires fresh measured inventory.
  return Number.isFinite(now) && newerThan === -Infinity && validOwnerPolicy(value,session)
    && !observedCollision(inventory,session) ? now : null;
}

function wholeKrw(value:unknown) {
  if (typeof value !== "string" || !/^\d+(?:\.0+)?$/.test(value) || value.length > 30) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 && number <= 10**10 ? number : null;
}

function orderedTop(rows:unknown,side:"bid" | "ask") {
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > 50) return null;
  let level:{price:number; size:number} | null = null;
  let previous = side === "ask" ? -Infinity : Infinity;
  for (const row of rows) {
    if (!record(row)) return null;
    const price = wholeKrw(row.price), size = wholeKrw(row.volume);
    if (price === null || size === null) return null;
    if (price === 0 || size === 0) continue;
    if (side === "ask" ? price <= previous : price >= previous) return null;
    previous = price;
    level ??= {price,size};
  }
  return level;
}

export function parseWsPaperBook(frame:unknown, acknowledged:ReadonlySet<string>, receivedAt:number, session:string, inside=regularOverlap):PaperOrderbookQuote | null {
  if (!record(frame) || frame.type !== "message" || typeof frame.topic !== "string" ||
      !acknowledged.has(frame.topic) || !record(frame.data)) return null;
  const symbol = TOPIC.exec(frame.topic)?.[1];
  const data = frame.data;
  const providerAt = timestamp(data.timestamp);
  const lag = receivedAt - providerAt;
  if (!symbol || !SYMBOL.test(symbol) || !Number.isFinite(providerAt) || lag < 0 || lag > FRESH_MS ||
      !inside(providerAt,session) || !inside(receivedAt,session) || data.currency !== "KRW" ||
      (data.phase !== undefined && data.phase !== "continuous")) return null;
  const bid = orderedTop(data.bids,"bid"), ask = orderedTop(data.asks,"ask");
  if (!bid || !ask || bid.price >= ask.price) return null;
  const result:PaperOrderbookQuote = {symbol,timestamp:String(data.timestamp),market:"TOSS_KR_INTEGRATED",
    bid:bid.price,bidSize:bid.size,ask:ask.price,askSize:ask.size};
  return data.phase === "continuous" ? Object.assign(result,{phase:"continuous"}) : result;
}

export function createPaperWsPublisher(deps:Dependencies) {
  const inside=deps.paperWindow ?? regularOverlap;
  let current:Connection | null = null;
  let ticking = false, finished = false, writing = false;
  let session = "", codes:string[] = [], configurationKey = "", firstCode = "";
  let initialized = false;
  let attempts = 0, nextConnect = 0, requiredInventoryAfter = -Infinity, declarationId = 0;
  let internalFailures=0,internalRetryAt=0;
  let blockedReason:string | null = null, http:number | null = null;
  let admissionBasis:RunStatus["admissionBasis"] = null;
  let cleanOwnerRetry = false, unsafeClosed = false, readinessChecks = 0;
  let lastPublishedAt:string | null = null;
  let ackDurations:number[]=[];
  const lastQuoteTelemetry=new Map<string,number>();
  const latest = new Map<string,{quote:PaperOrderbookQuote;receivedAt:number}>();
  const latestSource = new Map<string,number>();
  const lastWrite = new Map<string,number>();
  const publishedSource = new Map<string,number>();

  function report(reason:string) {
    const now = deps.now();
    const active = current && !current.stop ? current : null;
    if (active && active.ackAt !== null && ["subscribed","stream_open","pong"].includes(reason)) {
      if (active.pilot) reason="awaiting_pilot_book";
      else if (active.acked.size !== codes.length) reason="subscription_partial";
    }
    const freshSymbols = active?.ready ? [...publishedSource].filter(([symbol,at]) =>
      now-at >= 0 && now-at <= FRESH_MS && active.acked.has(PREFIX+symbol)).map(([symbol])=>symbol).sort() : [];
    deps.status({session,reason:blockedReason ?? reason,http,checkedAt:new Date(now).toISOString(),
      lastPublishedAt:active ? lastPublishedAt : null,subscriptions:active?.acked.size ?? 0,
      generation:active?.generation?.id ?? null,ackAt:active?.ackAt == null ? null : new Date(active.ackAt).toISOString(),
      pongAt:active?.pongAt == null ? null : new Date(active.pongAt).toISOString(),freshSymbols,admissionBasis});
  }

  function invalidate(connection:Connection) {
    latest.clear();
    publishedSource.clear();
    lastPublishedAt=null;
    connection.ready=false;
    if (connection.generation && deps.end && !connection.ending) {
      connection.ending=deps.end(connection.generation).then(()=>true,()=>false);
    }
  }

  function close(connection:Connection) {
    if (connection.stop) return;
    connection.stop = true;
    invalidate(connection);
    if (connection.socket.readyState === 1) {
      connection.localCloseRequestedAt=deps.now();
      deps.diagnostic?.({stage:"local_close_request",generation:connection.generation?.id??null,requested:1000});
      connection.socket.close(1000);
    }
    else if (connection.socket.readyState === 0) connection.socket.terminate();
  }

  function hardStop(connection:Connection,reason:string,code:number | null = null) {
    blockedReason = reason;
    http = code;
    close(connection);
    report(reason);
  }

  function resolveMarker() {
    if (!deps.releaseResolved || deps.releaseResolved()) return true;
    unsafeClosed=true;
    blockedReason ??= "unresolved_socket_marker_release_failed";
    report(blockedReason);
    return false;
  }

  function backoff(now:number) {
    const jitter = Math.max(0,Math.min(500,Math.round((deps.jitter ?? Math.random)() * 500)));
    nextConnect = now + Math.min(30_000,1_000 * 2 ** Math.max(0,attempts-1)) + jitter;
    deps.timing?.({stage:"backoff",waitMs:nextConnect-now});
  }

  function declare(connection:Connection,now:number) {
    const approved = connection.pilot ? [connection.pilot] : codes;
    const key = approved.join(",");
    if (connection.request || connection.declaredKey === key || now < connection.nextDeclare) return;
    const id = "paper-" + ++declarationId;
    connection.acked.clear();
    connection.ackAt=null;
    latest.clear();
    publishedSource.clear();
    connection.declaredKey = key;
    const budgetMs=nextBoundedAckWait(ackDurations);
    connection.request = {id,deadline:now+budgetMs,requestedAt:now,budgetMs,topics:new Set(approved.map(symbol=>PREFIX+symbol))};
    connection.nextDeclare = now + 2_000;
    connection.socket.send(JSON.stringify([{id},{type:"orderbook:kr",codes:approved}]));
    deps.diagnostic?.({stage:"declare",generation:connection.generation?.id,id,requested:approved.length,
      ackBudgetMs:budgetMs,waitMs:connection.generation ? now-Date.parse(connection.generation.openedAt) : 0});
  }

  function attach(socket:WebSocket, inventoryAt:number,attemptId:string,openStartedAt:number) {
    const connection:Connection = {socket,inventoryAt,opened:false,stop:false,
      announcedUntil:0,declaredKey:"",request:null,acked:new Set(),pilot:codes.length===6 ? firstCode : null,nextDeclare:0,retries:0,
      pingAt:0,pongUntil:0,beginAttempts:0,beginRetryAt:0,generation:null,ready:false,ackAt:null,pongAt:null};
    current = connection;
    lastPublishedAt=null;
    publishedSource.clear();
    lastWrite.clear();
    socket.on("error",(error)=>{
      deps.diagnostic?.({...socketEvidence("transport",error),opened:connection.opened});
      if(current!==connection || connection.stop || finished)return;
      requiredInventoryAfter=Math.max(requiredInventoryAfter,deps.now());
      blockedReason="transport_error";
      connection.stop=true;
      invalidate(connection);
      report(blockedReason);
      try{connection.socket.terminate();}
      catch{unsafeClosed=true;blockedReason="unverified_socket_close_hold";deps.unsafeHold?.();report(blockedReason);}
    });
    socket.on("open",()=>{
      connection.opened = true;
      if (finished || !inside(deps.now(),session)) {
        close(connection);
        return;
      }
      const openedAt=deps.now();
      connection.generation={session,id:attemptId,openedAt:new Date(openedAt).toISOString()};
      deps.diagnostic?.({stage:"open",generation:connection.generation.id,admissionBasis,
        handshakeMs:openedAt-openStartedAt});
      connection.pingAt = openedAt+PING_MS;
      report("connected");
    });
    socket.on("unexpected-response",(_request,response)=>{
      const code = response.statusCode ?? null;
      deps.diagnostic?.({stage:"http",http:code,opened:connection.opened,
        handshakeMs:deps.now()-openStartedAt});
      response.destroy();
      hardStop(connection,[401,403,429].includes(code ?? 0) ? "daily_block" : "handshake_failed",code);
    });
    socket.on("close",async (code)=>{
      if (current !== connection) return;
      const requested=connection.stop;
      connection.stop=true;
      invalidate(connection);
      // A peer close frame after open proves the teardown, regardless of
      // who initiated it. A local request alone (including at cutoff or
      // after auth/conflict) never proves that the socket actually closed.
      const verifiedClose = connection.opened && [1000, 1001, 1012].includes(code);
      // A final HTTP refusal before upgrade is not an established WS, even if ws emits 1006.
      const refused = !connection.opened && http !== null && http >= 200 && http < 600;
      const requestAt=connection.localCloseRequestedAt;
      deps.diagnostic?.({stage:"close",closeCode:code,opened:connection.opened,http,priorReason:blockedReason,
        localCloseRequestedAt:requestAt===undefined?null:new Date(requestAt).toISOString(),
        closeWaitMs:requestAt===undefined?null:deps.now()-requestAt,
        localSocketClosed:socket.readyState===3,ownerMatched:deps.ownsAttempt?.()===true,
        generation:connection.generation?.id ?? null,verifiedClose,refused,
        closeLifetimeMs:connection.opened && connection.generation ? deps.now()-Date.parse(connection.generation.openedAt) : null});
      if (!verifiedClose && !refused) {
        current=null;
        unsafeClosed = true;
        blockedReason = "unverified_socket_close_hold";
        deps.unsafeHold?.();
        report(blockedReason);
        return;
      }
      if (connection.ending && !await connection.ending) {
        current=null;
        unsafeClosed=true;
        blockedReason ??= "mailbox_invalidate_failed";
        deps.unsafeHold?.();
        report(blockedReason);
        return;
      }
      current=null;
      if (!resolveMarker()) return;
      if (deps.claimRecovery && !blockedReason) {
        blockedReason="recovery_spent";
        report(blockedReason);
        return;
      }
      // Local shutdown and existing holds do not enable a same-session retry.
      if (finished || blockedReason || requested) return;
      cleanOwnerRetry = true;
      requiredInventoryAfter=Math.max(requiredInventoryAfter,connection.inventoryAt);
      backoff(deps.now());
      report("disconnected");
    });
    socket.on("message",(raw,isBinary)=>{
      if (isBinary || connection.stop || finished || current !== connection) return;
      const receivedAt = deps.now();
      const bytes = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as ArrayBuffer);
      if (bytes.length > MAX_FRAME_BYTES) return;
      let frame:unknown;
      try { frame=JSON.parse(bytes.toString("utf8")); } catch { return; }
      if (!record(frame)) return;
      if (frame.type === "pong") {
        connection.pongUntil=0;
        connection.pongAt=receivedAt;
        report("pong");
        return;
      }
      if (frame.type === "error" && record(frame.error)) {
        const code = frame.error.code;
        if (code === "auth-revoked") { hardStop(connection,"auth_revoked"); return; }
        if (code === "server-shutdown") {
          connection.announcedUntil=receivedAt+5_000;
          invalidate(connection);
          return;
        }
        if (!deps.claimRecovery && code === "rate-limit-exceeded" && frame.id === connection.request?.id && connection.retries < 2) {
          connection.retries++;
          connection.request=null;
          connection.declaredKey="";
          connection.nextDeclare=receivedAt+2_000*connection.retries;
          return;
        }
        hardStop(connection,"subscription_blocked");
        return;
      }
      if (connection.announcedUntil) return;
      if (frame.type === "subscriptions" && connection.request && frame.id === connection.request.id &&
          Array.isArray(frame.subscribed) && Array.isArray(frame.rejected)) {
        if (receivedAt >= connection.request.deadline) return;
        const wanted = connection.request.topics;
        const ackMs=receivedAt-connection.request.requestedAt;
        ackDurations=[...ackDurations,ackMs].slice(-32);
        const all=[...frame.subscribed,...frame.rejected.map(item=>record(item) ? item.target : null)];
        if (all.length!==wanted.size || new Set(all).size!==all.length || !all.every(key=>wanted.has(key))) {
          hardStop(connection,"subscription_blocked");
          return;
        }
        connection.acked=new Set(frame.subscribed);
        connection.ackAt=receivedAt;
        deps.diagnostic?.({stage:"ack",generation:connection.generation?.id,id:frame.id,
          requested:wanted.size,ackMs,ackBudgetMs:connection.request.budgetMs,
          subscribed:frame.subscribed,rejected:frame.rejected.map(({target,code})=>({
            target,code:["stock-not-found","symbol-market-mismatch","account-not-found"].includes(code) ? code : "OTHER"
          }))});
        connection.retries=0;
        connection.request=null;
        if (!connection.acked.size) hardStop(connection,"no_approved_topics");
        else report("subscribed");
        return;
      }
      const quote = parseWsPaperBook(frame,connection.acked,receivedAt,session,inside);
      if (!quote || !connection.generation ||
          connection.ackAt === null || !codes.includes(quote.symbol)) return;
      const at = Date.parse(quote.timestamp);
      if (at <= connection.ackAt || at <= Date.parse(connection.generation.openedAt) ||
          at <= (latestSource.get(quote.symbol) ?? 0)) return;
      if (connection.pilot) {
        // Prove the stream, then declare all six on this socket. Never publish pilot data.
        deps.diagnostic?.({stage:"pilot",generation:connection.generation.id,symbol:quote.symbol,
          ackAt:new Date(connection.ackAt).toISOString(),sourceAt:quote.timestamp,
          pilotMs:receivedAt-connection.ackAt,sourceToReceiveMs:receivedAt-at});
        connection.pilot=null;
        connection.acked.clear();
        connection.ackAt=null;
        return;
      }
      if (connection.acked.size !== codes.length) return;
      const lastLogged=lastQuoteTelemetry.get(quote.symbol) ?? -Infinity;
      if(receivedAt-lastLogged>=5_000){
        lastQuoteTelemetry.set(quote.symbol,receivedAt);
        deps.timing?.({stage:"quote",generation:connection.generation.id,symbol:quote.symbol,
          sourceAt:quote.timestamp,sourceToReceiveMs:receivedAt-at});
      }
      latestSource.set(quote.symbol,at);
      latest.set(quote.symbol,{quote,receivedAt});
    });
  }

  async function flush() {
    const connection=current;
    if (writing || !connection?.ready || !connection.generation || connection.stop || connection.announcedUntil) return;
    for (const symbol of [...latest.keys()]) {
      const now=deps.now();
      if (finished || blockedReason || current !== connection || connection.stop ||
          connection.announcedUntil || !inside(now,session)) return;
      const sample=latest.get(symbol);
      if (!sample) continue;
      const {quote,receivedAt}=sample;
      const age = now - Date.parse(quote.timestamp);
      if (age > FRESH_MS || age < 0 || !codes.includes(symbol) || !connection.acked.has(PREFIX+symbol)) {
        latest.delete(symbol);
        continue;
      }
      if (now - (lastWrite.get(symbol) ?? 0) < 750) continue;
      writing = true;
      latest.delete(symbol);
      lastWrite.set(symbol,now);
      try {
        const writeStartedAt=deps.now();
        const written=await deps.publish(quote,connection.generation,receivedAt);
        const storedAt=deps.now();
        if (written !== false && current === connection && !connection.stop && connection.ready) {
          publishedSource.set(symbol,Date.parse(quote.timestamp));
          lastPublishedAt = new Date(deps.now()).toISOString();
          report("published");
          deps.timing?.({stage:"mailbox_written",generation:connection.generation.id,symbol,storedAt,
            sourceAt:quote.timestamp,receivedAt,sourceToReceiveMs:receivedAt-Date.parse(quote.timestamp),
            mailboxMs:storedAt-writeStartedAt,sourceToStoreMs:storedAt-Date.parse(quote.timestamp)});
        }
      } catch (error) {
        const code=(error as NodeJS.ErrnoException)?.code;
        const errorCode=["EPERM","EACCES","EBUSY","EEXIST","ENOENT","ENOSPC","EROFS"].includes(code??"")?code:"UNKNOWN";
        deps.timing?.({stage:"mailbox_failed",generation:connection.generation?.id??null,symbol,errorCode});
        report("mailbox_write_failed");
      } finally {
        writing=false;
      }
    }
  }

  async function tick() {
    if (finished || ticking) return;
    ticking=true;
    let operation="clock", internalCheckComplete=false, failed=false;
    try {
      const now=deps.now();
      const date=kstClock(now).slice(0,10);
      if (session && session !== date) {
        if (date < session) { stop(); return; }
        if (current) {
          close(current);
          // Never open today's socket until the old socket has closed.
          if (current) return;
        }
        initialized=false;
        codes=[];
        configurationKey="";
        attempts=0;
        nextConnect=0;
        requiredInventoryAfter=-Infinity;
        declarationId=0;
        blockedReason=unsafeClosed ? "unverified_socket_close_hold" : null;
        readinessChecks=0;
        admissionBasis=null;
        cleanOwnerRetry=false;
        internalFailures=0;
        internalRetryAt=0;
        http=null;
        lastPublishedAt=null;
        latest.clear();
        latestSource.clear();
        lastWrite.clear();
        publishedSource.clear();
      }
      session=date;
      if(blockedReason){report(blockedReason);return;}
      if(now<internalRetryAt){report("runtime_io_retry_pending");return;}
      operation="watch";
      const rawWatch=await deps.watch();
      if (!initialized) {
        operation="startup_blocked_check";
        const saved=await deps.blocked(session);
        if (saved) blockedReason=saved === true ? "persisted_day_block" : saved;
        initialized=true;
      }
      if (blockedReason) { report(blockedReason); return; }
      if (current && deps.ownsAttempt && !deps.ownsAttempt()) {
        hardStop(current,"operator_stop");
        return;
      }
      operation="owner_policy";
      const ownerPolicy=await deps.ownerPolicy?.();
      if (record(ownerPolicy) && ownerPolicy.session === session && (ownerPolicy.operatorStop === true || ownerPolicy.knownConflict === true)) {
        if (current) hardStop(current,"operator_stop");
        else { blockedReason="operator_stop"; report(blockedReason); }
        return;
      }
      operation="slot_inventory";
      const evidence=await deps.inventory();
      internalCheckComplete=true;
      operation="watch_validation";
      if (observedCollision(evidence,session) || (current && admissionBasis === "ming_exclusive_policy" && !validOwnerPolicy(ownerPolicy,session))) {
        if (current) hardStop(current,"operator_stop");
        else { blockedReason="operator_stop"; report(blockedReason); }
        return;
      }
      const watch=activeWatchlist(rawWatch,now);
      if (!watch || !inside(now,session)) {
        codes=[];
        configurationKey="";
        if (current) close(current);
        report(inside(now,session) ? "watchlist_required" : "outside_window");
        return;
      }
      const nextCodes=[...watch.symbols].sort();
      if (nextCodes.join(",") !== configurationKey) {
        if (current && (codes.length===6 || nextCodes.length===6)) {
          hardStop(current,"operator_stop");
          return;
        }
        configurationKey=nextCodes.join(",");
        codes=nextCodes;
        firstCode=watch.symbols[0];
        if (current) {
          current.request=null;
          current.acked.clear();
          current.ackAt=null;
          current.declaredKey="";
        }
        latest.clear();
      }
      if (!current) {
        if(deps.initialWindow && session>"2026-12-28" && !deps.initialWindow(now,session)){report("outside_initial_window");return;}
        if (attempts >= (deps.claimInitial&&session>"2026-12-28" ? 1 : 3)) { report("connection_attempt_limit"); return; }
        if (now < nextConnect) return;
        const permit=(actual:unknown,operator:unknown)=>{
          const measured=inventoryPermit(actual,session,deps.now(),requiredInventoryAfter);
          const policy=deps.reserve && (attempts===0 || cleanOwnerRetry)
            ? ownerPolicyPermit(operator,session,deps.now(),cleanOwnerRetry ? -Infinity : requiredInventoryAfter,actual) : null;
          return {measured,admission:measured ?? policy};
        };
        let {measured,admission}=permit(evidence,ownerPolicy);
        if (admission === null) { report(attempts > 0 && !cleanOwnerRetry ? "inventory_required_after_unverified_close" : "awaiting_account_inventory"); return; }
        if (!inside(deps.now(),session)) return;
        if (readinessChecks >= 12) { report("existing_session_readiness_limit"); return; }
        const existingStarted=deps.now();
        operation="existing_session_check";
        if (deps.existing && !await deps.existing()) {
          deps.timing?.({stage:"existing_session_unavailable",durationMs:deps.now()-existingStarted});
          nextConnect=deps.now()+5_000;
          report("existing_session_unavailable"); return;
        }
        // The existing-session await can race new conflict/stop evidence.
        operation="post_wait_inventory";
        const freshEvidence=await deps.inventory();
        operation="post_wait_owner_policy";
        const freshOwner=await deps.ownerPolicy?.();
        operation="post_wait_watch";
        const checkedWatch=activeWatchlist(await deps.watch(),deps.now());
        if (finished || !checkedWatch || [...checkedWatch.symbols].sort().join(",")!==configurationKey) return;
        if (observedCollision(freshEvidence,session) || (record(freshOwner) && freshOwner.session === session &&
            (freshOwner.operatorStop === true || freshOwner.knownConflict === true))) {
          blockedReason="operator_stop"; report(blockedReason); return;
        }
        ({measured,admission}=permit(freshEvidence,freshOwner));
        if (!inside(deps.now(),session) || admission === null) return;
        operation="local_owner_reservation";
        if (deps.reserve && !deps.reserve(session)) {
          nextConnect=deps.now()+5_000;
          report("local_ws_owner_reserved");
          return;
        }
        const attemptId=randomUUID();
        operation="recovery_claim";
        if (deps.claimInitial && session>"2026-12-28") {
          if(!validOwnerPolicy(freshOwner,session)||!deps.initialWindow?.(deps.now(),session)){report("recurring_owner_or_window_invalid");return;}
          const denial=deps.claimInitial(session,attemptId,checkedWatch.symbols);
          if(denial){blockedReason=denial;report(denial);return;}
          firstCode=checkedWatch.symbols[0];
        } else if (deps.claimRecovery) {
          const denial=measured!==null || !validOwnerPolicy(freshOwner,session)
            ? "recovery_not_armed" : deps.claimRecovery(session,attemptId,checkedWatch.symbols);
          if (denial) { blockedReason=denial; report(denial); return; }
          firstCode=checkedWatch.symbols[0];
        }
        operation="attempt_marker";
        if (deps.markUnresolved && !deps.markUnresolved(session,attemptId)) {
          unsafeClosed = true;
          blockedReason="unresolved_socket_marker_unavailable";
          report(blockedReason);
          return;
        }
        // A spent claim is never refunded if the owner changed while reserving the attempt.
        if (deps.ownsAttempt && !deps.ownsAttempt()) {
          unsafeClosed=true;
          blockedReason="unverified_socket_close_hold";
          deps.unsafeHold?.();
          report(blockedReason);
          return;
        }
        const openStartedAt=deps.now();
        operation="socket_open";
        deps.timing?.({stage:"socket_open_begin"});
        let socket:WebSocket | null;
        try {
          socket=await deps.open();
        } catch(error) {
          if (error instanceof PaperSocketImportError) {
            deps.timing?.({stage:"socket_open_failed",durationMs:deps.now()-openStartedAt});
            if (resolveMarker()) { blockedReason="socket_open_failed"; report(blockedReason); }
            return;
          }
        deps.timing?.({stage:"socket_open_failed",durationMs:deps.now()-openStartedAt});
          unsafeClosed = true;
          blockedReason = "unverified_socket_close_hold";
          deps.unsafeHold?.();
          report(blockedReason);
          return;
        }
        if (!socket) {
          deps.timing?.({stage:"existing_session_unavailable",durationMs:deps.now()-openStartedAt});
          if (!resolveMarker()) return;
          readinessChecks++;
          nextConnect=deps.now()+5_000;
          report("existing_session_unavailable"); return;
        }
        cleanOwnerRetry=false;
        admissionBasis=measured === null ? "ming_exclusive_policy" : "measured_inventory";
        attempts++;
        readinessChecks=0;
        http=null;
        deps.timing?.({stage:"socket_constructed",durationMs:deps.now()-openStartedAt});
        attach(socket,admission,attemptId,openStartedAt);
        if (finished) close(current!);
        return;
      }
      const connection=current;
      if (!connection.opened || connection.stop || !connection.generation) return;
      if (connection.announcedUntil) {
        if (now >= connection.announcedUntil) {
          connection.announcedUntil=0;
          requiredInventoryAfter=Math.max(requiredInventoryAfter,now);
          connection.socket.terminate();
        }
        return;
      }
      if ((connection.pongUntil && now >= connection.pongUntil) ||
          (connection.request && now >= connection.request.deadline)) {
        if(connection.request)deps.timing?.({stage:"ack_timeout",generation:connection.generation?.id??null,
          id:connection.request.id,ackMs:now-connection.request.requestedAt,ackBudgetMs:connection.request.budgetMs});
        requiredInventoryAfter=Math.max(requiredInventoryAfter,now);
        close(connection);
        report("keepalive_or_ack_timeout");
        return;
      }
      declare(connection,now);
      if (!connection.ready && !connection.pilot && connection.acked.size===codes.length) {
        if(now<connection.beginRetryAt){report("mailbox_begin_retry_pending");return;}
        try{await deps.begin?.(connection.generation);}
        catch(error){
          connection.beginAttempts++;
          const errorCode=["EACCES","EBUSY","EEXIST","ENOENT","ENOSPC","EPERM","EROFS"].includes((error as NodeJS.ErrnoException)?.code??"")
            ? (error as NodeJS.ErrnoException).code : "OTHER";
          deps.diagnostic?.({stage:"mailbox_begin_failed",generation:connection.generation.id,
            attempt:connection.beginAttempts,errorCode});
          deps.timing?.({stage:"mailbox_begin_failed",generation:connection.generation.id,
            attempt:connection.beginAttempts,errorCode});
          if(connection.beginAttempts<2){
            connection.beginRetryAt=deps.now()+1_000;
            report("mailbox_begin_retry_pending");
            return;
          }
          hardStop(connection,"mailbox_begin_failed");
          return;
        }
        if (current !== connection || connection.stop || connection.announcedUntil) {
          invalidate(connection);
          return;
        }
        connection.ready=true;
      }
      if (!connection.stop && now >= connection.pingAt) {
        connection.socket.send("PING");
        connection.pingAt=now+PING_MS;
        connection.pongUntil=now+10_000;
      }
      await flush();
      if (current === connection && !connection.stop) {
        report(connection.acked.size ? "stream_open" : "awaiting_subscription");
      }
    } catch (error) {
      failed=true;
      const errorCode=["ENOENT","EPERM","EACCES","EBUSY","ENOSPC"].includes((error as NodeJS.ErrnoException)?.code ?? "")
        ? (error as NodeJS.ErrnoException).code : "OTHER";
      deps.diagnostic?.({stage:"runtime_io_error",generation:current?.generation?.id ?? null,
        operation,errorCode});
      deps.timing?.({stage:"runtime_io_error",operation,errorCode});
      if (current) {
        requiredInventoryAfter=Math.max(requiredInventoryAfter,deps.now());
        blockedReason="runtime_io_error";
        close(current);
      } else {
        internalFailures++;
        if(internalFailures>=3)blockedReason="runtime_io_error";
        else internalRetryAt=deps.now()+1_000*2**(internalFailures-1);
      }
      report(blockedReason ?? "runtime_io_error");
    } finally {
      if(internalCheckComplete&&!failed){internalFailures=0;internalRetryAt=0;}
      ticking=false;
    }
  }

  function stop() {
    finished=true;
    if (current) close(current);
  }

  return {tick,stop};
}

const PREFIX = "orderbook:kr:";

import { PUBLIC_OPERATOR_ARMED } from "./toss-recurring-kr-proof.ts";
import { observeRest } from "./toss-paper-observation-diagnostic.ts";

import "server-only";
import { claimNormalInitial, inInitialWindow, inPaperWindow, productionKrDay, recurringEnabled } from "./toss-recurring-kr-proof.ts";
import { createHash, createPrivateKey, createPublicKey, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { access, lstat as lstatAsync, readFile as readFileAsync } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { mainTossClient } from "./toss-openapi.ts";
import { reserveJan04 } from "./toss-paper-jan04-recovery.ts";
import { activeWatchlist, activeObservationWatchlist, readManifest, replaceJson } from "./toss-paper-publisher.ts";
import { createWsCollectionLane } from "./toss-paper-ws-collection.ts";
import { createPaperWsPublisher } from "./toss-paper-ws.ts";
import { createWsMailboxRing, createWsTimingWindow, inspectR9Consumer } from "./toss-paper-ws-telemetry.ts";

const once = Symbol.for("kr-report.toss-paper-shadow.websocket");
const lifecycle = globalThis as typeof globalThis & { [once]?: boolean };
const hard = new Set(["daily_block","auth_revoked","persisted_day_block","subscription_blocked","no_approved_topics","operator_stop","transport_error","mailbox_begin_failed"]);
const restObservationReasons=new Set(["unverified_socket_close_hold","handshake_failed","socket_open_failed","recovery_spent",
  "awaiting_pilot_book","subscription_partial","awaiting_subscription","watchlist_required","keepalive_or_ack_timeout","stream_open",
  "connected","subscribed","pong","outside_initial_window","prior_clean_close_missing","recurring_initial_not_armed",
  "recurring_owner_or_window_invalid","recurring_initial_spent_or_unavailable","recurring_symbols_invalid"]);
const restObservationOwner=Symbol.for("kr-report.paper-shadow.rest-observation");
const restObservationProcess=globalThis as typeof globalThis & {[restObservationOwner]?:boolean};
let restCheck:{at:number;reason:string;ready:boolean}|undefined;

function localDirectory(path:string | undefined): path is string {
  return !!path && isAbsolute(path) && /^[A-Za-z]:[\\/]/.test(path);
}

function readObservationSafetyFile(path:string):Record<string,unknown>|null|false {
  try{
    const info=lstatSync(path);
    if(!info.isFile() || info.isSymbolicLink() || info.size>32_768)return false;
    const bytes=readFileSync(path);
    if(bytes.length!==info.size)return false;
    const value:unknown=JSON.parse(bytes.toString("utf8"));
    return value && typeof value==="object" && !Array.isArray(value)?value as Record<string,unknown>:false;
  }catch(error){
    return (error as NodeJS.ErrnoException)?.code==="ENOENT"?null:false;
  }
}

export function startPaperRestObservation():"STARTED" | "DISABLED_OR_ALREADY_STARTED" | "MINUTE_PATH_INVALID" | "EXPLICIT_GRANT_POLICY_REQUIRED" {
  if (!PUBLIC_OPERATOR_ARMED) return "DISABLED_OR_ALREADY_STARTED";
  if(restObservationProcess[restObservationOwner] || process.env.NODE_ENV!=="production" ||
      process.env.COMPUTERNAME?.toUpperCase()!=="UNCONFIGURED_OPERATOR" || process.env.STOCK_MONITOR_PAPER_SHADOW_ENABLED!=="1" ||
      process.env.STOCK_MONITOR_PAPER_SHADOW_TRANSPORT!=="ws" ||
      process.env.STOCK_MONITOR_PAPER_REST_OBSERVATION_ENABLED!=="1") return "DISABLED_OR_ALREADY_STARTED";
  const keys=process.env.STOCK_MONITOR_PAPER_PILOT_KEY_DIR;
  if(!localDirectory(keys) || keys!==join(process.env.LOCALAPPDATA??"","StockMonitor","PaperRelay"))
    return "MINUTE_PATH_INVALID";
  const client=mainTossClient();
  if(client.config.explicitGrantOnly!==true)return "EXPLICIT_GRANT_POLICY_REQUIRED";
  let busy=false,bucket=-1;
  const started=Date.now(), keyDir=keys;
  const check=async()=>{
    const now=Date.now(),local=new Date(now+32_400_000).toISOString();
    const window=(t:number)=>recurringEnabled()?inPaperWindow(productionKrDay(t),t,new Date(t+32_400_000).toISOString().slice(0,10)):
      new Date(t+32_400_000).toISOString().slice(11,19)>="09:01:00" && new Date(t+32_400_000).toISOString().slice(11,19)<"15:20:00";
    if(busy || !window(now))return;
    const session=local.slice(0,10);
    const watch=activeObservationWatchlist(await readManifest(join(keyDir,"shadow-watchlist.json")),now);
    if(!watch || watch.symbols.length!==6)return;
    const statusPath=join(keyDir,"shadow-ws-status.json");
    let status=readObservationSafetyFile(statusPath);
    if(status===false)return;
    // Prior-day diagnostics do not describe today's subscription, but remain untouched.
    if(status && typeof status.session==="string" && status.session<session)status=null;
    if(status) {
      const checked=typeof status.checkedAt==="string"?Date.parse(status.checkedAt):NaN;
      if(status.session!==session || !Number.isFinite(checked) || checked>now ||
          (hard.has(String(status.reason)) && status.reason!=="transport_error") ||
          !restObservationReasons.has(String(status.reason)) || status.operatorStop===true)return;
      const freshSymbols=status.freshSymbols;
      if(typeof status.generation==="string" && Array.isArray(freshSymbols) &&
          freshSymbols.length===6 && watch.symbols.every(s=>freshSymbols.includes(s)) && now-checked<=15_000)return;
    } else if(now-started<10_000)return;
    const owner=readObservationSafetyFile(join(keyDir,"shadow-ws-owner-policy.json"));
    if(owner===false || owner?.operatorStop===true || owner?.knownConflict===true)return;
    const claimedBucket=Math.floor(now/300_000);
    if(claimedBucket<=bucket)return;
    const allowed=()=> {
      const t=Date.now(),clock=new Date(t+32_400_000).toISOString(),current=status?.checkedAt;
      if(!(t>=now && t<now+8_000 && Math.floor(t/300_000)===claimedBucket &&
        clock.slice(0,10)===session && window(t) &&
        (!status || status.session===session && typeof current==="string" && Date.parse(current)<=t)))return false;
      const fresh=readObservationSafetyFile(statusPath);
      if(fresh===false)return false;
      const active=fresh && fresh.session===session?fresh:null;
      if(active){
        const checked=typeof active.checkedAt==="string"?Date.parse(active.checkedAt):NaN;
        if(!Number.isFinite(checked) || checked>t ||
            (hard.has(String(active.reason)) && active.reason!=="transport_error") ||
            !restObservationReasons.has(String(active.reason)) || active.operatorStop===true)return false;
        const books=active.freshSymbols;
        if(typeof active.generation==="string" && Array.isArray(books) && books.length===6 &&
            watch.symbols.every(s=>books.includes(s)) && t-checked<=15_000)return false;
      }
      const liveOwner=readObservationSafetyFile(join(keyDir,"shadow-ws-owner-policy.json"));
      return liveOwner!==false && liveOwner?.operatorStop!==true && liveOwner?.knownConflict!==true;
    };
    busy=true;
    try {
      if(!allowed())return;
      const ready=await client.hasExistingToken();
      restCheck={at:Date.now(),reason:status?String(status.reason):"NO_CURRENT_WS_RECEIPT",ready};
      if(!allowed() || !ready)return;
      const claim=join(keyDir,"shadow-rest-observation-"+session+"-"+claimedBucket+".claim");
      try {
        const fd=openSync(claim,"wx",0o600);
        try{fsyncSync(fd);}finally{closeSync(fd);}
      } catch{return;}
      bucket=claimedBucket;
      const rows=await observeRest([...watch.symbols],(symbol,observe)=>
        client.borrowPaperOrderbook(symbol,observe,allowed),Date.now,allowed);
      const active=readObservationSafetyFile(statusPath);
      const receipt={...rows,checkedAt:new Date(Date.now()).toISOString(),session,manifestSession:watch.manifestSession,
        wsReason:active && typeof active.reason==="string"?active.reason:"NO_CURRENT_WS_RECEIPT",
        observationOnly:true,usableForFill:false,fillEligible:false};
      await replaceJson(keyDir,"shadow-rest-observation-"+session+"-"+claimedBucket,receipt);
      await replaceJson(keyDir,"shadow-rest-observation-status",receipt);
    } finally{busy=false;}
  };
  restObservationProcess[restObservationOwner]=true;
  const timer=setInterval(()=>{void check().catch(()=>console.warn("Paper REST observation failed"));},5_000);
  timer.unref();
  void check().catch(()=>console.warn("Paper REST observation failed"));
  return "STARTED";
}

// One incident only. Never edits an existing hold or assumes a broker slot was released.
export function claimRecovery(directory:string,session:string,attemptId:string,symbols:string[],
  pin:string | undefined,now:number):"recovery_not_armed" | "recovery_spent" | null {
  const denied="recovery_not_armed";
  const used=join(directory,"shadow-ws-recovery-20000101.used");
  const stamp=(x:unknown)=>typeof x==="string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|\+09:00)$/.test(x)
    ? Date.parse(x) : NaN;
  function readPinned(name:string,hash:unknown) {
    const path=join(directory,name), info=lstatSync(path);
    if(!info.isFile() || info.size>2048 || typeof hash!=="string" || !/^[a-f0-9]{64}$/i.test(hash)) throw Error();
    const raw=readFileSync(path);
    if(createHash("sha256").update(raw).digest("hex")!==hash.toLowerCase()) throw Error();
    return JSON.parse(raw.toString("utf8")) as Record<string,unknown>;
  }
  try {
    if(session!=="2000-01-01" || !(now>=Date.parse("2000-01-01T09:01:00+09:00") &&
       now<Date.parse("2000-01-01T09:03:40+09:00")) || symbols[0]!=="FIXTURE1" ||
       [...symbols].sort().join(",")!=="FIXTURE1,FIXTURE2,FIXTURE3,FIXTURE4,FIXTURE5,FIXTURE6") return denied;
    const d=readPinned("shadow-ws-recovery-20000101.json",pin);
    const old=readPinned("shadow-ws-20000101-retained.hold",d.holdSha256);
    const owner=readPinned("shadow-ws-owner-2000-01-01.json",d.ownerSha256);
    const stopped=stamp(d.localSenderStoppedAt), checked=stamp(d.quietCheckedAt);
    if(d.schema!==1 || d.session!==session || d.priorClose!=="UNVERIFIED" || d.brokerConnections!==null ||
       d.acceptPossibleEviction!==true || d.tokenGrant!==false || d.maxOpenAttempts!==1 ||
       typeof d.operatorDecisionRef!=="string" || !/^[A-Za-z0-9._-]{1,96}$/.test(d.operatorDecisionRef) ||
       old.pid!==0 || old.startedAt!=="2000-01-01T00:00:00.000Z" ||
       owner.pid!==old.pid || owner.session!=="2000-01-01" ||
       !(stamp(owner.claimedAt)<=stamp(old.startedAt) && stamp(old.startedAt)<stopped &&
         checked-stopped>=180_000 && checked<=now && now-checked<=30*60_000)) return denied;
    // Consume before any constructor. Errors, clean close and restart do not refund it.
    const fd=openSync(used,"wx",0o600);
    try {
      writeFileSync(fd,JSON.stringify({session,pid:process.pid,attemptId,reservedAt:new Date(now).toISOString(),
        decisionSha256:pin,priorClose:"UNVERIFIED",brokerConnections:null,tokenGrant:false}));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    return null;
  } catch(error) {
    return (error as NodeJS.ErrnoException)?.code==="EEXIST" ? "recovery_spent" : denied;
  }
}

export function startPaperWebSocket():"STARTED" | "ALREADY_STARTED" | "NOT_ENABLED" |
  "MAILBOX_PATH_UNAVAILABLE" | "SIGNER_CONTRACT_REJECTED" | "SIGNER_UNAVAILABLE" {
  if (!PUBLIC_OPERATOR_ARMED) return "NOT_ENABLED";
  if(lifecycle[once])return "ALREADY_STARTED";
  if (process.env.NODE_ENV !== "production" || process.env.COMPUTERNAME?.toUpperCase() !== "UNCONFIGURED_OPERATOR" ||
      process.env.STOCK_MONITOR_PAPER_SHADOW_ENABLED !== "1" ||
      process.env.STOCK_MONITOR_PAPER_SHADOW_TRANSPORT !== "ws") return "NOT_ENABLED";
  const keys=process.env.STOCK_MONITOR_PAPER_PILOT_KEY_DIR;
  const localRecipient = process.env.STOCK_MONITOR_PAPER_MING_LOCAL_RECIPIENT === "1";
  const mailbox = localRecipient && keys ? join(keys,"operator-paper-wire") : process.env.STOCK_MONITOR_PAPER_PILOT_WIRE_DIR;
  if (!localDirectory(keys) || !localDirectory(mailbox)) return "MAILBOX_PATH_UNAVAILABLE";
  const restObservationEnabled=process.env.STOCK_MONITOR_PAPER_REST_OBSERVATION_ENABLED==="1";
  if(restObservationEnabled) {
    try { startPaperRestObservation(); }
    catch { console.warn("Paper REST observation owner unavailable"); }
  }
  let recipient, signer;
  try {
    recipient=createPublicKey(readFileSync(join(keys,localRecipient ? "operator-paper-public.pem" : "research-public.pem")));
    signer=createPrivateKey(readFileSync(join(keys,"operator-private.pem")));
    if (recipient.asymmetricKeyType !== "rsa" || recipient.asymmetricKeyDetails?.modulusLength !== 3072 ||
        signer.asymmetricKeyType !== "ed25519") return "SIGNER_CONTRACT_REJECTED";
  } catch { return "SIGNER_UNAVAILABLE"; }
  const lane=createWsCollectionLane(mailbox,recipient,signer,timingEvent);
  const client=mainTossClient();
  type TimingState={window:ReturnType<typeof createWsTimingWindow>;lastWrite:number;revision:number;persisted:number;
    writing:boolean;forcePending:boolean;writeErrorCode:string|null};
  const timingStates=new Map<string,TimingState>();
  const storedBooks=createWsMailboxRing();
  let lastConsumerRead=0,consumerBusy=false,lastConsumerSeen="";

  async function readLocalEvidence(path:string):Promise<{value:Record<string,unknown>|null;outcome:string;code:string|null}> {
    try {
      const info=await lstatAsync(path);
      if(!info.isFile())return {value:null,outcome:"NOT_REGULAR_FILE",code:null};
      if(info.size>1_048_576)return {value:null,outcome:"TOO_LARGE",code:null};
      const raw=await readFileAsync(path);
      if(raw.length!==info.size)return {value:null,outcome:"CHANGED_DURING_READ",code:null};
      if(raw.length>1_048_576)return {value:null,outcome:"TOO_LARGE",code:null};
      const value:unknown=JSON.parse(raw.toString("utf8"));
      return value&&typeof value==="object"&&!Array.isArray(value)
        ?{value:value as Record<string,unknown>,outcome:"OK",code:null}
        :{value:null,outcome:"INVALID_SCHEMA",code:null};
    }catch(error){
      const code=(error as NodeJS.ErrnoException)?.code;
      const safeCode=["EACCES","EBUSY","ENOENT","EPERM","EROFS"].includes(String(code))?String(code):"UNKNOWN";
      return {value:null,outcome:safeCode==="ENOENT"?"MISSING":"READ_FAILED",code:safeCode};
    }
  }

  async function inspectConsumer(generation:string,session:string) {
    const now=Date.now(),root=join(keys!,"..","KRReport-Intraday","supervised-"+session);
    if(consumerBusy||now-lastConsumerRead<5_000)return;
    consumerBusy=true;lastConsumerRead=now;
    try {
      const started=Date.now();
      const [supervisorRead,liveRead,assessmentRead]=await Promise.all([
        readLocalEvidence(join(root,"supervisor.json")),
        readLocalEvidence(join(root,"research","live-status.json")),
        readLocalEvidence(join(root,"research","assessment.json")),
      ]);
      const readMs=Date.now()-started;
      const summary=inspectR9Consumer(supervisorRead.value,liveRead.value,assessmentRead.value,session,generation,Date.now(),storedBooks.snapshot());
      const assessmentAt=String(summary.assessmentAt??"");
      if(summary.state==="R9_ASSESSMENT_MATCHED"&&assessmentAt===lastConsumerSeen)return;
      if(assessmentAt)lastConsumerSeen=assessmentAt;
      timingEvent({stage:"consumer_snapshot",generation,reason:summary.state,
        sourceAt:summary.assessmentAt,
        mailboxToObservedMs:summary.mailboxToObservedMs,assessmentAgeMs:summary.assessmentAgeMs,durationMs:readMs});
      const safe={...summary,checkedAt:new Date().toISOString(),r1OwnerPid:process.pid,readMs,
        readOutcomes:{supervisor:supervisorRead.outcome,liveStatus:liveRead.outcome,assessment:assessmentRead.outcome},
        readErrorCodes:{supervisor:supervisorRead.code,liveStatus:liveRead.code,assessment:assessmentRead.code},
        displayEligible:summary.state==="R9_ASSESSMENT_MATCHED"&&summary.linkedBooks>0&&
          summary.freshLinkedBooks===summary.linkedBooks&&summary.assessmentAgeMs!==null&&
          summary.assessmentAgeMs>=0&&summary.assessmentAgeMs<=5_000&&
          Object.values(summary.timelineJoins).length===summary.linkedBooks&&
          Object.values(summary.timelineJoins).every(row=>row?.lateAtEvaluation===false&&
            typeof row.ageAtEvaluationUpperMs==="number"&&row.ageAtEvaluationUpperMs<=4_000)};
      void replaceJson(keys!,"shadow-ws-consumer-observation",safe)
        .catch(()=>console.warn("Paper WS consumer evidence write failed."));
    }catch { console.warn("Paper WS consumer evidence read failed.");
    }finally{consumerBusy=false;}
  }
  function timingFor(session:string,startedAt:number) {
    let state=timingStates.get(session);
    if(!state){
      state={window:createWsTimingWindow(session,process.pid,startedAt),lastWrite:0,revision:0,persisted:0,
        writing:false,forcePending:false,writeErrorCode:null};
      timingStates.set(session,state);
      while(timingStates.size>3){
        const old=[...timingStates].find(([key,value])=>key!==session&&!value.writing);
        if(!old)break;
        timingStates.delete(old[0]);
      }
    }
    return state;
  }
  function flushTiming(session:string,at:number,force=false) {
    const state=timingStates.get(session);
    if(!state)return;
    if(state.writing){state.forcePending ||= force;return;}
    if(!force&&at-state.lastWrite<5_000)return;
    state.writing=true;state.lastWrite=at;
    const revision=state.revision;
    void replaceJson(keys!,"shadow-ws-timing-"+session,state.window.snapshot(at))
      .then(()=>{state.persisted=revision;state.writeErrorCode=null;})
      .catch(error=>{
        const code=(error as NodeJS.ErrnoException)?.code;
        state.writeErrorCode=["EACCES","EBUSY","EEXIST","ENOENT","EPERM","EROFS"].includes(String(code))?String(code):"UNKNOWN";
        console.warn("Paper WS timing summary write failed.",state.writeErrorCode);
      })
      .finally(()=>{state.writing=false;if(state.forcePending){state.forcePending=false;flushTiming(session,Date.now(),true);}});
  }
  function timingEvent(receipt:Record<string,unknown>) {
    try {
      const safe:Record<string,unknown>={...receipt,checkedAt:new Date(Date.now()).toISOString(),ownerPid:process.pid,
        session:attempt?.session,attemptId:attempt?.attemptId};
      if(attempt&&safe.stage==="mailbox_timing"&&typeof safe.generation==="string"&&
         typeof safe.symbol==="string"&&typeof safe.sourceAt==="string"&&typeof safe.receivedAt==="number"&&
         typeof safe.signedAt==="number"&&typeof safe.storedAt==="number"&&typeof safe.signMs==="number"&&
         typeof safe.storeMs==="number"){
        storedBooks.accept({session:attempt.session,generation:safe.generation,symbol:safe.symbol,sourceAt:safe.sourceAt,
          receivedAt:safe.receivedAt,signedAt:safe.signedAt,storedAt:safe.storedAt,signMs:safe.signMs,storeMs:safe.storeMs});
      }
      const at=Date.now(),session=attempt?.session??new Date(at+32_400_000).toISOString().slice(0,10);
      const state=timingFor(session,attempt?Date.parse(attempt.startedAt):at);
      state.window.accept(safe,at);state.revision++;
      flushTiming(session,at,["ack_timeout","socket_open_failed"].includes(String(safe.stage)));
    }catch { console.warn("Paper WS timing capture failed."); }
  }
  let writing=false;
  const ownerRun=randomUUID();
  let newest=0;
  let lastKey="";
  let statusWriteFailed=false,statusWriteErrorCode:string|null=null,statusRetryAt=0;
  let pending:Parameters<Parameters<typeof createPaperWsPublisher>[0]["status"]>[0] | undefined;
  let lastWsStatus: typeof pending;
  function saveStatus() {
    if (!pending || writing) return;
    if(statusWriteFailed&&Date.now()<statusRetryAt)return;
    const status=pending;
    const key=[status.session,status.reason,status.http,status.subscriptions,status.generation,status.ackAt,status.freshSymbols.join(",")].join(":");
    if (Date.now()-newest<1_000 && key === lastKey) return;
    pending=undefined;
    writing=true;
    const age=restCheck ? Date.parse(status.checkedAt)-restCheck.at : NaN;
    const gate=restCheck && restCheck.reason===status.reason && age>=0 && age<=15_000
      ? {restCheckedAt:new Date(restCheck.at).toISOString(),restHadSession:restCheck.ready} : {};
    const timingWriteErrorCode=timingStates.get(status.session)?.writeErrorCode??null;
    void replaceJson(keys!,"shadow-ws-status",{...status,pid:process.pid,restObservationEnabled,...gate,
      ...(status.reason==="unverified_socket_close_hold"?{ownerRun}:{}),
      statusWriteFailed,statusWriteErrorCode,timingWriteErrorCode})
      .then(()=>{ newest=Date.now(); lastKey=key; statusWriteFailed=false; statusWriteErrorCode=null;statusRetryAt=0; })
      .catch(error=>{
        const code=(error as NodeJS.ErrnoException)?.code;
        statusWriteFailed=true;
        statusRetryAt=Date.now()+5_000;
        statusWriteErrorCode=["EACCES","EBUSY","EEXIST","ENOENT","EPERM","EROFS"].includes(String(code))?String(code):"UNKNOWN";
        if(!pending)pending=status;
        console.warn("Paper WS status evidence write failed.",statusWriteErrorCode);
      })
      .finally(()=>{ writing=false; });
  }
  // The launcher and approved_relay treat .hold as a stop, even on a healthy socket.
  // Either file blocks a *new* owner. Only this attempt can retire its active marker.
  const unsafeFile=join(keys,"shadow-ws-unverified-close.hold");
  const activeFile=join(keys,"shadow-ws-attempt.active");
  const ownerFile=(session:string)=>join(keys,"shadow-ws-owner-"+session+".json");
  function present(path:string) {
    try { lstatSync(path); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
  }
  const unsafeExists=()=>present(unsafeFile) || present(activeFile);
  let attempt:{pid:number;session:string;startedAt:string;attemptId:string} | null=null;
  let writingDiagnostic=Promise.resolve();
  function diagnostic(receipt:Record<string,unknown>) {
    const event:Record<string,unknown>={stage:typeof receipt.stage==="string"?receipt.stage:"OTHER",
      checkedAt:new Date(Date.now()).toISOString(),ownerPid:process.pid,
      session:attempt?.session,attemptId:attempt?.attemptId};
    for(const key of ["generation","id","symbol","ackAt","sourceAt","storedAt","closeCode","opened","http","priorReason","verifiedClose",
      "localCloseRequestedAt","closeWaitMs","localSocketClosed","ownerMatched",
      "refused","networkDefinitelyUnstarted","errorClass","errorCode","operation","requested","attempt","durationMs","waitMs","handshakeMs",
      "ackMs","ackBudgetMs","pilotMs","sourceToReceiveMs","mailboxMs","sourceToStoreMs","closeLifetimeMs"]) {
      const value=receipt[key];
      if((typeof value==="string" && value.length<=128) || (typeof value==="number" && Number.isFinite(value)) ||
         typeof value==="boolean" || value===null)event[key]=value;
    }
    if(["R9_ASSESSMENT_MATCHED","R9_PROCESS_MISMATCH","R9_GENERATION_MISMATCH","R9_ASSESSMENT_STALE"].includes(String(receipt.reason)))
      event.reason=receipt.reason;
    if(Array.isArray(receipt.subscribed) && receipt.subscribed.length<=6 &&
       receipt.subscribed.every(x=>typeof x==="string"&&/^orderbook:kr:[A-Z0-9]{6}$/.test(x)))event.subscribed=receipt.subscribed;
    if(Array.isArray(receipt.rejected) && receipt.rejected.length<=6 &&
       receipt.rejected.every(x=>x && typeof x==="object" && typeof (x as Record<string,unknown>).target==="string" &&
         ["stock-not-found","symbol-market-mismatch","account-not-found","OTHER"].includes(String((x as Record<string,unknown>).code))))event.rejected=receipt.rejected;
    for(const key of ["mailboxToObservedMs","assessmentAgeMs","readMs","linkedBooks","formalPaperFills"])
      if(typeof receipt[key]==="number"&&Number.isFinite(receipt[key])&&receipt[key]>=0)event[key]=Math.min(60_000,Math.round(receipt[key]));
    if (attempt) {
      if(event.stage==="close") {
        // A full rotating journal must not silently discard this attempt's terminal evidence.
        try {
          const path=join(keys!,"shadow-ws-terminal-"+attempt.attemptId+".json");
          writeFileSync(path,JSON.stringify({...event,ownerRun}),{flag:"wx",mode:0o600,flush:true});
        } catch { console.warn("Paper WS terminal receipt was not written."); }
      }
      try {
        const file=join(keys!,"shadow-ws-events-"+attempt.session+".jsonl");
        const line=JSON.stringify(event)+"\n";
        if(Buffer.byteLength(line)<=2048 && (!present(file) || statSync(file).size+Buffer.byteLength(line)<=1_048_576)) {
          appendFileSync(file,line,{mode:0o600,flush:true});
        }
      } catch { console.warn("Paper WS lifecycle evidence write failed."); }
    }
    try {
      const at=Date.now(),session=attempt?.session??new Date(at+32_400_000).toISOString().slice(0,10);
      const state=timingFor(session,attempt?Date.parse(attempt.startedAt):at);
      state.window.accept(event,at);state.revision++;
      flushTiming(session,at,["close","http","ack_timeout","import","constructor","mailbox_begin_failed","runtime_io_error"].includes(String(event.stage)));
    }catch { console.warn("Paper WS timing capture failed."); }
    writingDiagnostic=writingDiagnostic.then(()=>replaceJson(keys!,"shadow-ws-diagnostic",event))
      .catch(()=>console.warn("Paper WS diagnostic write failed."));
  }
  function markUnresolved(session:string,attemptId:string) {
    if (present(unsafeFile)) return false;
    const startedAt=new Date(Date.now()).toISOString();
    const marker={pid:process.pid,session,startedAt,claimedAt:startedAt,attemptId};
    let created:bigint | undefined;
    try {
      const fd=openSync(activeFile,"wx",0o600);
      try {
        created=fstatSync(fd,{bigint:true}).ino;
        writeFileSync(fd,JSON.stringify(marker));
        fsyncSync(fd);
      } finally { closeSync(fd); }
      // This exclusive link binds both the daily claim and crash guard to one durable record.
      linkSync(activeFile,ownerFile(session));
    } catch {
      // No constructor has run. Never remove a competing owner's marker.
      try {
        if (created && lstatSync(activeFile,{bigint:true}).ino===created) unlinkSync(activeFile);
      } catch { console.warn("Paper WS reservation cleanup failed."); }
      return false;
    }
    attempt=marker;
    diagnostic({stage:"reserved"});
    return true;
  }
  function matchesAttempt() {
    if (!attempt) return false;
    try {
      const stat=lstatSync(activeFile,{bigint:true}), owner=lstatSync(ownerFile(attempt.session),{bigint:true});
      return stat.isFile() && owner.isFile() && owner.ino===stat.ino && stat.size<=512 &&
        readFileSync(activeFile,"utf8")===JSON.stringify(attempt);
    } catch { return false; }
  }
  function releaseResolved() {
    if (!attempt || !matchesAttempt()) return false;
    try { unlinkSync(ownerFile(attempt.session)); unlinkSync(activeFile); attempt=null; return true; }
    catch { return false; }
  }
  function unsafeHold() {
    if (!matchesAttempt()) return;
    // Create the hold without replacing older evidence. On failure active still blocks startup.
    try { linkSync(activeFile,unsafeFile); unlinkSync(activeFile); attempt=null; }
    catch { console.warn("Paper WS hold not transferred. Reservation remains blocked."); }
  }
  let recurringProofCache:{at:number;session:string;proof:ReturnType<typeof productionKrDay>}|undefined;
  const proofFor=(at:number,session:string)=>{
    const wall=Date.now();
    if(!recurringProofCache||recurringProofCache.session!==session||wall<recurringProofCache.at||wall-recurringProofCache.at>=500)
      recurringProofCache={at:wall,session,proof:productionKrDay(wall,session)};
    return recurringProofCache.proof;
  };
  let januaryConstructorCheck:(()=>boolean)|undefined;
  const runtime=createPaperWsPublisher({
    now:Date.now,
    watch:()=>readManifest(join(keys,"shadow-watchlist.json")),
    inventory:()=>readManifest(join(keys,"shadow-ws-slot.json")),
    ownerPolicy:localRecipient ? ()=>readManifest(join(keys,"shadow-ws-owner-policy.json")) : undefined,
    blocked:async session=>{
      if (unsafeExists()) return "unverified_socket_close_hold";
      for (const filename of ["shadow-publisher-status.json","shadow-ws-status.json"]) {
        const path=join(keys,filename);
        try { await access(path); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          return true;
        }
        const item=await readManifest(path);
        if (!item || typeof item !== "object" || Array.isArray(item)) return true;
        const status=item as { session?:string; reason?:string };
        if (status.session === session && hard.has(status.reason ?? "")) return true;
      }
      return false;
    },
    reserve:session=>!unsafeExists() && !present(ownerFile(session)),
    ...(recurringEnabled()?{
      paperWindow:(at:number,session:string)=>inPaperWindow(proofFor(at,session),at,session),
      initialWindow:(at:number,session:string)=>inInitialWindow(productionKrDay(at,session),at),
      claimInitial:(session:string,id:string,symbols:string[])=>{
        const now=Date.now();
        januaryConstructorCheck=undefined;
        const pin=process.env.STOCK_MONITOR_JAN04_QUIET_SHA256;
        if(session==="2027-01-04" && pin!==undefined){
          if(!localRecipient||client.config.explicitGrantOnly!==true)return "recurring_initial_not_armed";
          const check=reserveJan04(keys,id,symbols,pin);
          if(typeof check==="string")return check;
          januaryConstructorCheck=()=>attempt?.attemptId===id&&matchesAttempt()&&!present(unsafeFile)&&check();
          return null;
        }
        return claimNormalInitial(keys,productionKrDay(now,session),now,id,symbols);
      }
    }:{}),
    claimRecovery:(session,id,symbols)=>localRecipient && client.config.explicitGrantOnly===true &&
      keys===join(process.env.LOCALAPPDATA ?? "","StockMonitor","PaperRelay")
      ? claimRecovery(keys,session,id,symbols,process.env.STOCK_MONITOR_WS_RECOVERY_APPROVAL_SHA256,Date.now())
      : "recovery_not_armed",
    existing:()=>client.hasExistingToken(),
    markUnresolved,
    unsafeHold,
    ownsAttempt:()=>matchesAttempt() && !present(unsafeFile),
    releaseResolved,
    open:()=>{
      const check=januaryConstructorCheck;
      januaryConstructorCheck=undefined;
      return client.openPaperOrderbookSocket(diagnostic,check);
    },
    diagnostic,
    timing:timingEvent,
    begin:lane.begin,
    end:lane.end,
    publish:lane.publish,
    status:state=>{
      if(state.reason==="auth_revoked" || state.reason==="daily_block" && state.http===401)client.rejectOperatorSession();
      lastWsStatus=pending=state;
      saveStatus();
    },
  });
  const timers:NodeJS.Timeout[]=[];
  try {
    timers.push(setInterval(()=>{
      const now=Date.now();
      for(const [session,state] of timingStates)if(state.revision>state.persisted)flushTiming(session,now);
      if(lastWsStatus?.generation && lastWsStatus.session===new Date(Date.now()+32_400_000).toISOString().slice(0,10)){
        void inspectConsumer(lastWsStatus.generation,lastWsStatus.session);
      }
      void runtime.tick();
      saveStatus();
    },500));
    for(const timer of timers)timer.unref();
  } catch(error) {
    for(const timer of timers)clearInterval(timer);
    throw error;
  }
  lifecycle[once]=true;
  return "STARTED";
}

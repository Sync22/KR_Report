import { PUBLIC_OPERATOR_ARMED } from "./toss-recurring-kr-proof.ts";
import "server-only";
import { inPaperWindow, productionKrDay, recurringEnabled } from "./toss-recurring-kr-proof.ts";
import { parseMinuteCandles, type ChartAlertMinuteBar } from "../domain/chart-alerts.ts";
import { activeWatchlist, activeObservationWatchlist, readManifest, replaceJson } from "./toss-paper-publisher.ts";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isPaperMinuteSymbol, mainTossClient } from "./toss-openapi.ts";
import { recordBoot } from "./toss-runtime-evidence.ts";

const KST=9*60*60_000;
const POLL=5*60_000;
const DAY=/^\d{4}-\d{2}-\d{2}$/;
const KIND="paper-minute-observation";
const REQUEST_SCHEMA="monitor-owner-retry-request-v1";
const RESULT_SCHEMA="monitor-owner-retry-result-v1";
const EVIDENCE_DIR="IndependentEvidence-20261223";
const SOURCE_STATUS="PaperRelay/shadow-minute-status.json";
const minuteJob=Symbol.for("kr-report.paper-shadow.minutes");
const owner=globalThis as typeof globalThis & { [minuteJob]?:ReturnType<typeof setInterval> };

export function startPaperMinuteObservations() {
  if (!PUBLIC_OPERATOR_ARMED) return "DISABLED_OR_ALREADY_STARTED";
  if (owner[minuteJob] || process.env.NODE_ENV!=="production" || process.env.COMPUTERNAME?.toUpperCase()!=="UNCONFIGURED_OPERATOR" ||
      process.env.STOCK_MONITOR_PAPER_SHADOW_ENABLED!=="1" || process.env.STOCK_MONITOR_PAPER_SHADOW_TRANSPORT!=="ws" ||
      process.env.STOCK_MONITOR_PAPER_MINUTE_OBSERVE_ENABLED!=="1") return "DISABLED_OR_ALREADY_STARTED";
  const keys=process.env.STOCK_MONITOR_PAPER_PILOT_KEY_DIR;
  if(!keys || !/^[A-Za-z]:[\\/]/.test(keys) ||
     keys!==join(process.env.LOCALAPPDATA ?? "","StockMonitor","PaperRelay")) return "MINUTE_PATH_INVALID";
  const client=mainTossClient();
  if(client.config.explicitGrantOnly!==true) return "EXPLICIT_GRANT_POLICY_REQUIRED";
  const root=join(keys,"minute-observations");
  const localRoot=join(keys,"..");
  const claimPath=(session:string,bucket:number)=>join(keys,"shadow-minute-cycle-"+session+"-"+bucket+".claim");
  const tick=createPaperMinuteCollector({
    now:Date.now,
    watch:()=>readManifest(join(keys,"shadow-watchlist.json")),
    resolveWatch:activeObservationWatchlist,
    missed:async(session,bucket)=>{
      // A four-error stop must not starve the tail of the approved list after restart.
      const raw=await readBounded(join(keys,"shadow-minute-status.json"),32_768);
      if(!raw)return [];
      let last;
      try{last=asRecord(JSON.parse(raw.toString("utf8")));}catch{return [];}
      if(last?.session!==session || parseStamp(last.bucketAt)!==(bucket-1)*POLL ||
         !["PROVIDER_RETRY_LIMIT","PARTIAL_FAILURE","WINDOW_ENDED"].includes(String(last.state)) ||
         !Array.isArray(last.unattempted))return [];
      return last.unattempted;
    },
    cooldown:minuteCooldown(keys),
    existing:()=>client.hasExistingToken(),
    alreadyReserved:async(session,bucket)=>{
      try { await lstat(claimPath(session,bucket));return true; }
      catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return false;throw error;}
    },
    reserve:async(session,bucket)=>{
      const path=claimPath(session,bucket);
      try {
        await writeFile(path,JSON.stringify({session,bucket,pid:process.pid,stage:"REQUEST_RESERVED",
            checkedAt:new Date(Date.now()).toISOString()}),{flag:"wx",mode:0o600,flush:true});
        return true;
      } catch(error) {
        if ((error as NodeJS.ErrnoException).code!=="EEXIST") throw error;
        recordBoot("minutes","BUCKET_ALREADY_CLAIMED");
        return false;
      }
    },
    get:(symbol,before)=>client.getChartAlertMinuteCandles(symbol,before),
    save:async observation=>{
      const counts=await persistPaperMinuteObservation(root,observation);
      const path=join(root,observation.session,observation.symbol+".json"), bytes=await readFile(path);
      return {...counts,path:`minute-observations/${observation.session}/${observation.symbol}.json`,
        sha256:sha256(bytes),barEndAt:observation.bars.at(-1)?.time};
    },
    status:async result=>{
      await replaceJson(keys,"shadow-minute-status",result);
      const bytes=await readFile(join(keys,"shadow-minute-status.json"));
      return {path:SOURCE_STATUS,sha256:sha256(bytes),checkedAt:result.checkedAt};
    },
    recovery:createSignalRecoveryHooks(localRoot),
    pause:milliseconds=>new Promise(resolve=>setTimeout(resolve,milliseconds)),
  });
  const drive=()=>{void tick().catch(()=>console.warn("Paper minute observation status write failed."));};
  owner[minuteJob]=setInterval(drive,5_000);
  owner[minuteJob].unref();
  drive();
  return "MINUTE_TIMER_ARMED";
}
type Observation = {kind:typeof KIND;session:string;symbol:string;observedAt:string;source:"TOSS_OPENAPI_1M";usableForFill:false;bars:ChartAlertMinuteBar[];manifestSession?:string};
type WriteResult = {newCount:number;revisedCount:number;path?:string;sha256?:string;barEndAt?:string;
  receiptEventsRecorded:number;receiptHistoryErrors:number};
type BarReceiptEvent={schema:"toss-minute-bar-receipt-v1";session:string;symbol:string;barStartAt:string;barEndAt:string;
  receivedAt:string;eventType:"first_received"|"legacy_snapshot_observed"|"value_changed";sequence:number;
  firstReceivedAt:string|null;firstReceiptKnown:boolean;previousValueSha256:string|null;valueSha256:string;
  snapshotValueChanged?:boolean;value:{open:number;high:number;low:number;close:number;volume:number};
  source:"TOSS_OPENAPI_1M";usableForFill:false};
type Result = {session:string; manifestSession?:string; checkedAt:string; bucketAt:string; state:string; saved:number; newBars:number;
  retryAt?:string; unattempted:string[];
  revisedBars:number; providerCalls:number; symbols:Record<string,string>;
  barReceiptHistory:{recorded:number;errors:number;bySymbol:Record<string,{recorded:number;errors:number}>}};
type SignalRequest = {schema:typeof REQUEST_SCHEMA;host:"UNCONFIGURED_OPERATOR";owner:"minute-capture-task";lane:"signals";requestId:string;
  reasonCode:string;session:string;bucketAt:string;requestedAt:string;ownerNotBefore:string;expiresAt:string;
  policy:"NATURAL_OWNER_RETRY_ONLY";existingCycleOnly:true;maxAdditionalRetries:0;
  sourceReceipt:{root:"STOCK_MONITOR";path:typeof SOURCE_STATUS;sha256:string|null;checkedAt:string|null};
  unresolved:Array<{symbol:string;reason:string}>;
  requesterEffects:{providerCalls:0;grants:0;dbWrites:0;orders:0;telegram:0;websocket:0;fills:0};};
type RecoveryContext = {request:SignalRequest;requestPath:string;requestSha256:string;claimPath:string;
  sourceBefore:{path:typeof SOURCE_STATUS;sha256:string|null;checkedAt:string|null}};
type StatusProof = {path:typeof SOURCE_STATUS;sha256:string;checkedAt:string};
type RecoveryCycle = {startedAt:string;finishedAt:string;outcome:string;providerCallsInNaturalCycle:number;
  state:string;symbols:Record<string,string>;saved:number;newBars:number;revisedBars:number;
  outputs:Record<string,WriteResult>;statusAfter?:StatusProof};
type RecoveryHooks = {prepare:(session:string,bucket:number,now:number)=>Promise<RecoveryContext|undefined>;
  claim:(context:RecoveryContext,at:string)=>Promise<boolean>;
  complete:(context:RecoveryContext,cycle:RecoveryCycle)=>Promise<void>};
type Dependencies = {now:()=>number;watch:()=>Promise<unknown>;existing:()=>Promise<boolean>;
  resolveWatch?:typeof activeObservationWatchlist;
  cooldown?:ReturnType<typeof minuteCooldown>;
  missed?:(session:string,bucket:number)=>Promise<unknown[]>;
  alreadyReserved?:(session:string,bucket:number)=>Promise<boolean>;
  reserve?:(session:string,bucket:number)=>Promise<boolean>;
  get:(symbol:string,before:string)=>Promise<unknown>;save:(o:Observation)=>Promise<WriteResult>;
  status:(r:Result)=>Promise<StatusProof|void>;recovery?:RecoveryHooks;pause?:(ms:number)=>Promise<void>};

function asRecord(x:unknown):Record<string,unknown> | undefined {
  return x && typeof x === "object" && !Array.isArray(x) ? x as Record<string,unknown> : undefined;
}

function sha256(bytes:Buffer|string) { return createHash("sha256").update(bytes).digest("hex"); }

function parseStamp(value:unknown) {
  if(typeof value!=="string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return NaN;
  return Date.parse(value);
}

function stampEnd(start:string) {
  const parsed=parseStamp(start);
  return Number.isFinite(parsed)?new Date(parsed+60_000).toISOString():null;
}

function valueForBar(bar:ChartAlertMinuteBar) {
  return {open:bar.open,high:bar.high,low:bar.low,close:bar.close,volume:bar.volume};
}

async function readBarReceiptEvents(directory:string):Promise<BarReceiptEvent[]> {
  let names:string[];
  try { names=await readdir(directory); }
  catch(error) {
    if((error as NodeJS.ErrnoException).code==="ENOENT") return [];
    throw error;
  }
  const output:BarReceiptEvent[]=[];
  for(const name of names.filter(item=>item.endsWith(".json")).sort()) {
    const bytes=await readBounded(join(directory,name),8_192);
    if(!bytes) throw new TypeError("bar-receipt-history-unreadable");
    let parsed:unknown;
    try { parsed=JSON.parse(bytes.toString("utf8")); }
    catch { throw new TypeError("bar-receipt-history-invalid"); }
    const row=asRecord(parsed), value=asRecord(row?.value);
    if(!row || !value || row.schema!=="toss-minute-bar-receipt-v1" ||
       typeof row.session!=="string" || typeof row.symbol!=="string" ||
       typeof row.barStartAt!=="string" || typeof row.barEndAt!=="string" ||
       typeof row.receivedAt!=="string" || !Number.isSafeInteger(row.sequence) || Number(row.sequence)<1 ||
       !["first_received","legacy_snapshot_observed","value_changed"].includes(String(row.eventType)) ||
       typeof row.firstReceiptKnown!=="boolean" ||
       (row.snapshotValueChanged!==undefined && typeof row.snapshotValueChanged!=="boolean") ||
       (row.firstReceivedAt!==null && typeof row.firstReceivedAt!=="string") ||
       (row.previousValueSha256!==null && (typeof row.previousValueSha256!=="string" || !/^[a-f0-9]{64}$/.test(row.previousValueSha256))) ||
       typeof row.valueSha256!=="string" || !/^[a-f0-9]{64}$/.test(row.valueSha256) ||
       ["open","high","low","close","volume"].some(key=>typeof value[key]!=="number" || !Number.isFinite(value[key])) ||
       row.source!=="TOSS_OPENAPI_1M" || row.usableForFill!==false ||
       (row.firstReceiptKnown && typeof row.firstReceivedAt!=="string") ||
       !Number.isFinite(parseStamp(row.barStartAt)) || !Number.isFinite(parseStamp(row.barEndAt)) ||
       !Number.isFinite(parseStamp(row.receivedAt)) || parseStamp(row.barEndAt)!==parseStamp(row.barStartAt)+60_000 ||
       parseStamp(row.barEndAt)>parseStamp(row.receivedAt)) {
      throw new TypeError("bar-receipt-history-contract-invalid");
    }
    output.push(row as unknown as BarReceiptEvent);
  }
  return output.sort((left,right)=>left.sequence-right.sequence);
}

async function appendBarReceipt(root:string,observation:Observation,bar:ChartAlertMinuteBar,
  prior:ChartAlertMinuteBar|undefined):Promise<boolean> {
  const start=parseStamp(bar.time), received=parseStamp(observation.observedAt);
  if(!Number.isFinite(start) || !Number.isFinite(received) || sessionAt(start)!==observation.session ||
     sessionAt(received)!==observation.session || start+60_000>received) {
    throw new TypeError("bar-receipt-clock-invalid");
  }
  const barStartAt=new Date(start).toISOString(),barEndAt=new Date(start+60_000).toISOString();
  const value=valueForBar(bar),valueSha=sha256(JSON.stringify(value));
  const historyDir=join(root,observation.session,"bar-receipt-history",observation.symbol,String(start+60_000));
  await mkdir(historyDir,{recursive:true});
  const history=await readBarReceiptEvents(historyDir);
  if(history.some(item=>item.session!==observation.session || item.symbol!==observation.symbol || item.barEndAt!==barEndAt)) {
    throw new TypeError("bar-receipt-history-key-mismatch");
  }
  const latest=history.at(-1);
  if(latest?.valueSha256===valueSha) return false;
  const priorValue=prior?valueForBar(prior):undefined;
  const priorSha=priorValue?sha256(JSON.stringify(priorValue)):null;
  let eventType:BarReceiptEvent["eventType"], firstReceivedAt:string|null, firstReceiptKnown:boolean;
  let previousValueSha256:string|null=null,snapshotValueChanged:boolean|undefined;
  if(latest) {
    const first=history.find(item=>item.sequence===1)??history[0];
    eventType="value_changed";
    previousValueSha256=latest.valueSha256;
    firstReceivedAt=first.firstReceiptKnown?first.firstReceivedAt:null;
    firstReceiptKnown=first.firstReceiptKnown;
  } else if(prior) {
    // Legacy file timestamps do not establish when this individual bar was first received.
    eventType="legacy_snapshot_observed";
    previousValueSha256=priorSha;
    firstReceivedAt=null;
    firstReceiptKnown=false;
    snapshotValueChanged=priorSha!==valueSha;
  } else {
    eventType="first_received";
    firstReceivedAt=observation.observedAt;
    firstReceiptKnown=true;
  }
  const sequence=(latest?.sequence??0)+1;
  const receipt={schema:"toss-minute-bar-receipt-v1",session:observation.session,symbol:observation.symbol,
    barStartAt,barEndAt,receivedAt:observation.observedAt,eventType,sequence,firstReceivedAt,firstReceiptKnown,
    previousValueSha256,valueSha256:valueSha,value,...(snapshotValueChanged===undefined?{}:{snapshotValueChanged}),
    source:"TOSS_OPENAPI_1M",usableForFill:false};
  const bytes=JSON.stringify(receipt),eventId=sha256(bytes);
  const path=join(historyDir,`${received}-${String(sequence).padStart(6,"0")}-${eventId}.json`);
  try {
    await writeFile(path,bytes,{flag:"wx",mode:0o600,flush:true});
    return true;
  } catch(error) {
    if((error as NodeJS.ErrnoException).code!=="EEXIST") throw error;
    const previousBytes=await readBounded(path,8_192);
    if(previousBytes?.toString("utf8")===bytes) return false;
    throw new TypeError("bar-receipt-history-append-conflict");
  }
}

function kstBucketName(start:number) {
  return new Date(start+KST).toISOString().slice(11,16).replace(":","");
}

function sessionAt(epoch:number) { return new Date(epoch+KST).toISOString().slice(0,10); }

function validSignalRequest(value:unknown, session:string, requestBucket:number, ownerBucket:number, now:number,
  sourceSha:string|null, sourceCheckedAt:string|null):value is SignalRequest {
  const row=asRecord(value), source=asRecord(row?.sourceReceipt), effects=asRecord(row?.requesterEffects);
  const ownerStart=ownerBucket*POLL, requestStart=requestBucket*POLL;
  const exactKeys=(item:Record<string,unknown>,keys:string[])=>Object.keys(item).length===keys.length &&
    keys.every(key=>Object.hasOwn(item,key));
  const bucketAt=parseStamp(row?.bucketAt), requestedAt=parseStamp(row?.requestedAt);
  const notBefore=parseStamp(row?.ownerNotBefore), expiresAt=parseStamp(row?.expiresAt);
  const unresolved=row?.unresolved;
  if(!row || !source || !effects || !exactKeys(row,["schema","host","owner","lane","requestId","reasonCode","session",
       "bucketAt","requestedAt","ownerNotBefore","expiresAt","policy","existingCycleOnly","maxAdditionalRetries",
       "sourceReceipt","unresolved","requesterEffects"]) ||
     !exactKeys(source,["root","path","sha256","checkedAt"]) ||
     !exactKeys(effects,["providerCalls","grants","dbWrites","orders","telegram","websocket","fills"]) ||
     row.schema!==REQUEST_SCHEMA || row.host!=="UNCONFIGURED_OPERATOR" ||
     row.owner!=="minute-capture-task" || row.lane!=="signals" || row.policy!=="NATURAL_OWNER_RETRY_ONLY" ||
     row.existingCycleOnly!==true || row.maxAdditionalRetries!==0 || row.session!==session ||
     typeof row.reasonCode!=="string" || !/^[A-Z0-9_]{1,64}$/.test(row.reasonCode) ||
     !/^[a-f0-9]{64}$/.test(String(row.requestId??"")) ||
     !Number.isFinite(bucketAt) || bucketAt!==requestStart || !Number.isFinite(requestedAt) ||
     requestedAt<requestStart || requestedAt>=requestStart+POLL || !Number.isFinite(notBefore) ||
     notBefore!==ownerStart || !Number.isFinite(expiresAt) || expiresAt!==ownerStart+POLL ||
     now<notBefore || now>=expiresAt || source.root!=="STOCK_MONITOR" || source.path!==SOURCE_STATUS ||
     (source.sha256!==null && (typeof source.sha256!=="string" || !/^[a-f0-9]{64}$/.test(source.sha256))) ||
     source.sha256!==sourceSha || source.checkedAt!==sourceCheckedAt ||
     !Array.isArray(unresolved) || unresolved.length<1 || unresolved.length>6 ||
     !unresolved.every(item=>{
       const entry=asRecord(item);
       return !!entry && exactKeys(entry,["symbol","reason"]) && typeof entry.symbol==="string" && isPaperMinuteSymbol(entry.symbol) &&
         typeof entry.reason==="string" && /^[A-Z0-9_]{1,64}$/.test(entry.reason);
     }) || new Set(unresolved.map(item=>asRecord(item)?.symbol)).size!==unresolved.length ||
     effects.providerCalls!==0 || effects.grants!==0 || effects.dbWrites!==0 || effects.orders!==0 ||
     effects.telegram!==0 || effects.websocket!==0 || effects.fills!==0) return false;
  const id=sha256(`${row.session}|${row.bucketAt}|${row.lane}|${row.reasonCode}`);
  return row.requestId===id;
}

async function readBounded(path:string,limit:number):Promise<Buffer|null> {
  try {
    const info=await lstat(path);
    if(!info.isFile() || info.isSymbolicLink() || info.size>limit) return null;
    const bytes=await readFile(path);
    return bytes.length<=limit?bytes:null;
  } catch(error) {
    if((error as NodeJS.ErrnoException).code==="ENOENT") return null;
    return null;
  }
}

export function createSignalRecoveryHooks(localRoot:string):RecoveryHooks {
  return {
    prepare:async(session,bucket,at)=>{
      const ownerStart=bucket*POLL, requestBucket=bucket-1, requestStart=requestBucket*POLL;
      if(sessionAt(requestStart)!==session) return undefined;
      const requestDir=join(localRoot,EVIDENCE_DIR,"requests",session,kstBucketName(requestStart));
      const requestPath=join(requestDir,"signals.json");
      const requestBytes=await readBounded(requestPath,64*1024);
      if(!requestBytes) return undefined;
      let parsed:unknown;
      try { parsed=JSON.parse(requestBytes.toString("utf8")); } catch { return undefined; }
      const sourcePath=join(localRoot,"PaperRelay","shadow-minute-status.json");
      const sourceBytes=await readBounded(sourcePath,64*1024);
      let sourceCheckedAt:string|null=null;
      if(sourceBytes) {
        try {
          const receipt=asRecord(JSON.parse(sourceBytes.toString("utf8")));
          if(typeof receipt?.checkedAt==="string") sourceCheckedAt=receipt.checkedAt;
        } catch { return undefined; }
      }
      const sourceSha=sourceBytes?sha256(sourceBytes):null;
      if(!validSignalRequest(parsed,session,requestBucket,bucket,at,sourceSha,sourceCheckedAt)) return undefined;
      return {request:parsed,requestPath,requestSha256:sha256(requestBytes),
        claimPath:join(requestDir,"signals.claim"),
        sourceBefore:{path:SOURCE_STATUS,sha256:sourceSha,checkedAt:sourceCheckedAt}};
    },
    claim:async(context,at)=>{
      try {
        await writeFile(context.claimPath,JSON.stringify({requestId:context.request.requestId,claimedAt:at}),
          {flag:"wx",mode:0o600,flush:true});
        return true;
      } catch(error) {
        return false;
      }
    },
    complete:async(context,cycle)=>{
      const post=cycle.statusAfter;
      if(!post) return;
      const items=Object.entries(cycle.outputs).map(([symbol,output])=>({
        symbol,path:output.path??"",sha256:output.sha256??"",
        barEndAt:output.barEndAt?stampEnd(output.barEndAt):null,
        saved:output.newCount+output.revisedCount>0,new:output.newCount>0,revised:output.revisedCount>0,
      }));
      const outputPath=`minute-observations/${context.request.session}`;
      const receipt={schema:RESULT_SCHEMA,host:"UNCONFIGURED_OPERATOR",session:context.request.session,bucketAt:context.request.bucketAt,
        requestId:context.request.requestId,lane:"signals",
        owner:"minute-capture-task",startedAt:cycle.startedAt,
        finishedAt:cycle.finishedAt,outcome:cycle.outcome,
        sourceBefore:context.sourceBefore,
        sourceAfter:{path:post.path,sha256:post.sha256,checkedAt:post.checkedAt},
        output:{root:"STOCK_MONITOR/PaperRelay",path:outputPath,sha256:sha256(JSON.stringify(items)),savedAt:cycle.finishedAt,
          expectedCount:6,savedCount:items.filter(item=>item.saved).length,newCount:cycle.newBars,
          revisedCount:cycle.revisedBars,items},
        ownerEffects:{providerCallsInNaturalCycle:cycle.providerCallsInNaturalCycle,additionalProviderCalls:0,
          v2Calls:0,websocketCalls:0,tokenGrants:0,dbWrites:0,orders:0,telegram:0,fills:0}};
      const resultDir=join(localRoot,EVIDENCE_DIR,"results",context.request.session,kstBucketName(parseStamp(context.request.bucketAt)));
      await mkdir(resultDir,{recursive:true});
      const resultPath=join(resultDir,"signals.json");
      try { await lstat(resultPath); return; } catch(error) {
        if((error as NodeJS.ErrnoException).code!=="ENOENT") return;
      }
      await replaceJson(resultDir,"signals",receipt);
      const bytes=await readFile(resultPath);
      await writeFile(resultPath+".sha256",sha256(bytes),{flag:"wx",mode:0o600,flush:true});
    },
  };
}

function regular(now:number) {
  if(recurringEnabled()){
    const session=new Date(now+KST).toISOString().slice(0,10),day=productionKrDay(now,session);
    return {session,active:inPaperWindow(day,now,session)};
  }
  const d=new Date(now+KST);
  const stamp=d.toISOString();
  return {session:stamp.slice(0,10),active:d.getUTCDay()>=1 && d.getUTCDay()<=5 &&
    stamp.slice(11,19)>="09:01:00" && stamp.slice(11,19)<"15:20:00"};
}

export function minuteCooldown(dir:string,name="shadow-minute-cooldown") {
  const file=join(dir,name+".json"), pending=file+".pending";
  async function read(path:string) {
    try {
      const info=await lstat(path);
      if(!info.isFile() || info.isSymbolicLink() || info.size>512)throw Error("INVALID_COOLDOWN");
      const state=asRecord(JSON.parse(await readFile(path,"utf8")));
      if(state?.lane!=="TOSS_OPENAPI_1M" || typeof state.until!=="number" ||
         !Number.isSafeInteger(state.until) || state.until<=0 || !Number.isFinite(new Date(state.until).getTime()))
        throw Error("INVALID_COOLDOWN");
      return state.until;
    } catch(error) {
      if((error as NodeJS.ErrnoException).code==="ENOENT")return 0;
      throw error;
    }
  }
  // A valid write left before rename still constrains the next process. Only a reserved writer publishes.
  return {
    load:async()=>Math.max(await read(pending),await read(file)),
    save:async(until:number)=>{
      const staged=await read(pending);
      if(staged){
        if(staged<await read(file))throw Error("CONFLICTING_PROVIDER_WAIT");
        await rename(pending,file);
      }
      if(until<=await read(file))return;
      await writeFile(pending,JSON.stringify({lane:"TOSS_OPENAPI_1M",until}),{flag:"wx",flush:true,mode:0o600});
      await rename(pending,file);
      if(await read(file)<until)throw Error("COOLDOWN_READBACK_FAILED");
    },
  };
}

function resumeTime(value:unknown, now:number, minimumMs:number) {
  const text=String(value??"").trim();
  const delay=/^\d+(?:\.\d+)?$/.test(text)?Number(text)*1000:Date.parse(text)-now;
  const until=Math.ceil(now+Math.max(minimumMs,Number.isFinite(delay)&&delay>=0?delay:60_000));
  return Number.isFinite(new Date(until).getTime())?until:now+60_000;
}

export function createPaperMinuteCollector(d:Dependencies) {
  let running=false, lastBucket=-1, lastOutsideBucket=-1, nextProviderAt=0;
  let readyAfter=Infinity, misses=0;
  return async function tick() {
    const now=d.now(), bucket=Math.floor(now/POLL);
    const {session,active}=regular(now);
    const retryReady=active && bucket===lastBucket && now>=readyAfter;
    if (running || (active ? bucket<=lastBucket && !retryReady : bucket<=lastOutsideBucket)) return;
    running=true;
    if(!retryReady)misses=0;
    readyAfter=Infinity;
    if (active) lastBucket=bucket; else lastOutsideBucket=bucket;

    const symbols:Record<string,string>={};
    const outputs:Record<string,WriteResult>={};
    const receiptAudit:Record<string,{recorded:number;errors:number}>={};
    let saved=0, newBars=0, revisedBars=0, providerCalls=0, state="OUTSIDE_WINDOW", consecutiveProviderErrors=0;
    let recovery:RecoveryContext|undefined, recoveryClaimed=false, startedAt=new Date(now).toISOString();
    let statusAfter:StatusProof|void=undefined;
    let manifestSession:string|undefined;
    let requested:string[]=[];
    let writeFailed=false;
    async function defer(value:unknown,minimumMs:number) {
      nextProviderAt=Math.max(nextProviderAt,resumeTime(value,d.now(),minimumMs));
      try { await d.cooldown?.save(nextProviderAt); }
      catch { writeFailed=true; }
    }
    try {
      if (!active) return;
      // A restarted owner must not replace a retained 429 or a partial result with a zero-call receipt.
      if(d.alreadyReserved) {
        state="RESERVATION_FAILED";
        if(await d.alreadyReserved(session,bucket)){state="BUCKET_ALREADY_CLAIMED";return;}
      }
      state="WATCHLIST_REQUIRED";
      const input=await d.watch();
      const watch=d.resolveWatch?d.resolveWatch(input,now):activeWatchlist(input,now);
      if (!watch) return;
      requested=watch.symbols;
      if("manifestSession" in watch && typeof watch.manifestSession==="string")manifestSession=watch.manifestSession;
      try { recovery=await d.recovery?.prepare(session,bucket,d.now()); } catch { recovery=undefined; }
      state="EXISTING_SESSION_UNAVAILABLE";
      if (!await d.existing()) {
        // A local session can appear after launch. Never grant or repeat a market request.
        if(misses<3) readyAfter=now+[5000,15000,30000][misses++];
        return;
      }
      if(d.cooldown){
        try { nextProviderAt=Math.max(nextProviderAt,await d.cooldown.load()); }
        catch { state="COOLDOWN_READ_FAILED"; return; }
      }
      state="RATE_LIMITED";
      if (now<nextProviderAt) {
        if(nextProviderAt<(bucket+1)*POLL)readyAfter=nextProviderAt;
        return;
      }
      if(d.reserve){
        state="RESERVATION_FAILED";
        if(!await d.reserve(session,bucket)){state="BUCKET_ALREADY_CLAIMED";return;}
      }
      if(recovery && d.recovery) recoveryClaimed=await d.recovery.claim(recovery,new Date(d.now()).toISOString());
      startedAt=new Date(d.now()).toISOString();
      state="NO_NEW_CANDLES";
      let queried=false;
      const missed=new Set(await d.missed?.(session,bucket));
      const queue=[...watch.symbols].sort((a,b)=>Number(missed.has(b))-Number(missed.has(a)));
      for(const symbol of queue) {
        if (!regular(d.now()).active || regular(d.now()).session!==session) {state="WINDOW_ENDED";break;}
        if (!isPaperMinuteSymbol(symbol)) {symbols[symbol]="UNSUPPORTED_SYMBOL";continue;}
        let step:"request"|"validate"|"persist"="request";
        try {
          if (d.now()<nextProviderAt) {state="RATE_LIMITED";break;}
          if(queried) await d.pause?.(1_050);
          if(!regular(d.now()).active || regular(d.now()).session!==session) {state="WINDOW_ENDED";break;}
          if(Math.floor(d.now()/POLL)!==bucket) {state="WINDOW_ENDED";break;}
          queried=true;
          providerCalls++;
          const response=asRecord(await d.get(symbol,new Date(now).toISOString()));
          consecutiveProviderErrors=0;
          step="validate";
          const rate=asRecord(response?.rateLimit);
          if(rate?.remaining==="0") {
            await defer(rate.retry_after ?? rate.reset,1_000);
          }
          const page=asRecord(response?.result);
          if (!page) throw new TypeError("invalid-minute-page");
          if (Array.isArray(page.candles) && page.candles.some(x=>asRecord(x)?.currency!=="KRW")) throw new TypeError("invalid-minute-currency");
          const bars=parseMinuteCandles(page.candles).filter(b=>{
            const stamp=Date.parse(b.time);
            const local=new Date(stamp+KST).toISOString();
            const time=local.slice(11,19);
            if(recurringEnabled()){
              const day=productionKrDay(now,session);
              return !!day&&day.openAt!==null&&day.paperEndAt!==null&&stamp>=day.openAt&&stamp<day.paperEndAt&&now-stamp>=60_000;
            }
            return local.startsWith(session+"T") && time>="09:00:00" && time<"15:20:00" && now-stamp>=60_000;
          });
          if (!bars.length) {symbols[symbol]="NO_SESSION_CANDLES";continue;}
          const last=Date.parse(bars.at(-1)!.time);
          if(now-last>360_000){symbols[symbol]="STALE_CANDLES";continue;}
          step="persist";
          const out=await d.save({kind:KIND,session,symbol,observedAt:new Date(d.now()).toISOString(),source:"TOSS_OPENAPI_1M",usableForFill:false,bars,...(manifestSession?{manifestSession}:{})});
          outputs[symbol]=out;
          receiptAudit[symbol]={recorded:out.receiptEventsRecorded??0,errors:out.receiptHistoryErrors??0};
          newBars+=out.newCount;revisedBars+=out.revisedCount;
          if(out.newCount || out.revisedCount) {
            symbols[symbol]=out.newCount?"OBSERVATION_SAVED":"PROVIDER_REVISION";
            saved++;
            if(newBars) state="OBSERVATION_SAVED";
            else if(revisedBars) state="PROVIDER_REVISION";
          } else {
            symbols[symbol]="PROVIDER_REOBSERVED";
            if(state==="NO_NEW_CANDLES") state="PROVIDER_REOBSERVED";
          }
          if(d.now()<nextProviderAt) {state="RATE_LIMITED";break;}
        } catch (error) {
          // Distinguish stages without emitting URLs, bodies, credential values, or raw errors.
          const cause=asRecord(error);
          const status=cause?.statusCode;
          const reason=cause?.providerReason;
          symbols[symbol]=status===401?"UNAUTHORIZED":status===403?"FORBIDDEN":status===429?"RATE_LIMITED":
            step==="persist"?"PERSIST_FAILED":step==="validate"||reason==="invalid_provider_response"?"PROVIDER_CONTRACT_REJECTED":
            reason==="provider_timeout"?"PROVIDER_TIMEOUT":typeof status==="number"&&Number.isInteger(status)&&status>=400&&status<=599?
              "PROVIDER_HTTP_"+status:"PROVIDER_REQUEST_FAILED";
          if (status===401 || status===403 || status===429) {
            if(status===429) await defer(cause?.retryAfter,60_000);
            state=symbols[symbol];break;
          }
          if((typeof status==="number" && status>=500 && status<=599) || reason==="provider_timeout"){
            // A binding server delay applies to all symbols. A symbol failure alone does not.
            const raw=cause?.retryAfter;
            if(raw!==undefined && raw!==null && raw!==""){
              await defer(raw,1_000);
              state="RATE_LIMITED";
              break;
            }
            if(++consecutiveProviderErrors>=4){state="PROVIDER_RETRY_LIMIT";break;}
            if(symbol!==queue.at(-1)){
              const wait=5_000*consecutiveProviderErrors;
              if(!d.pause || d.now()+wait>=(bucket+1)*POLL){state="PARTIAL_FAILURE";break;}
              await d.pause(wait);
            }
          }
          if(!saved) state="PARTIAL_FAILURE";
        }
      }
    } finally {
      try {
        if(state!=="BUCKET_ALREADY_CLAIMED") {
          const checkedAt=new Date(d.now()).toISOString();
          const auditRows=Object.values(receiptAudit);
          if(writeFailed)state="COOLDOWN_WRITE_FAILED";
          if(["OBSERVATION_SAVED","PROVIDER_REVISION","PROVIDER_REOBSERVED"].includes(state) &&
               (Object.values(symbols).some(s=>!["OBSERVATION_SAVED","PROVIDER_REVISION","PROVIDER_REOBSERVED"].includes(s))
                || auditRows.some(r=>r.errors>0)))state="PARTIAL_FAILURE";
          const barReceiptHistory={recorded:auditRows.reduce((sum,row)=>sum+row.recorded,0),
            errors:auditRows.reduce((sum,row)=>sum+row.errors,0),bySymbol:receiptAudit};
          statusAfter=await d.status({session,checkedAt,bucketAt:new Date(bucket*POLL).toISOString(),state,saved,
            unattempted:requested.filter(s=>!Object.hasOwn(symbols,s)),
            ...(nextProviderAt>d.now()?{retryAt:new Date(nextProviderAt).toISOString()}:{}),
            newBars,revisedBars,providerCalls,symbols,barReceiptHistory,...(manifestSession?{manifestSession}:{})});
        }
      } finally {
        try {
          if(recovery && recoveryClaimed && d.recovery) {
            const finishedAt=new Date(d.now()).toISOString();
            const proof=statusAfter && typeof statusAfter==="object"?statusAfter:undefined;
            await d.recovery.complete(recovery,{startedAt,finishedAt,outcome:`CYCLE_${state}`,
              providerCallsInNaturalCycle:providerCalls,state,symbols,saved,newBars,revisedBars,outputs,statusAfter:proof});
          }
        } finally { running=false; }
      }
    }
  };
}

export async function persistPaperMinuteObservation(root:string,o:Observation) {
  if(o.kind!==KIND || o.usableForFill!==false || !DAY.test(o.session) || !isPaperMinuteSymbol(o.symbol)) throw new TypeError("invalid-paper-minute-manifest");
  const receivedAt=parseStamp(o.observedAt);
  if(!Number.isFinite(receivedAt) || sessionAt(receivedAt)!==o.session ||
     o.bars.some(bar=>{
       const start=parseStamp(bar.time);
       return !Number.isFinite(start) || sessionAt(start)!==o.session || start+60_000>receivedAt;
     })) throw new TypeError("invalid-paper-minute-clock");
  const directory=join(root,o.session);
  await mkdir(directory,{recursive:true});
  const file=join(directory,o.symbol+".json");
  let previous:Record<string,unknown> | undefined;
  try {
    if((await stat(file)).size>262_144) throw new TypeError("paper-minute-history-too-large");
    previous=asRecord(JSON.parse(await readFile(file,"utf8")));
    if(!previous) throw new TypeError("invalid-paper-minute-history");
  } catch(error) {
    if((error as NodeJS.ErrnoException).code!=="ENOENT") throw error;
  }
  const same=previous?.kind===KIND && previous.session===o.session && previous.symbol===o.symbol &&
    previous.usableForFill===false && Array.isArray(previous.bars);
  if(previous && !same) throw new TypeError("wrong-paper-minute-history");
  const bars=new Map<string,ChartAlertMinuteBar>();
  const priorBars=new Map<string,ChartAlertMinuteBar>();
  if(same) for(const item of previous!.bars as ChartAlertMinuteBar[]) {
    if(item && typeof item.time==="string" && Number.isFinite(Date.parse(item.time))) {
      bars.set(item.time,item);priorBars.set(item.time,item);
    }
  }
  let newCount=0,revisedCount=0,receiptEventsRecorded=0,receiptHistoryErrors=0;
  for(const bar of o.bars) {
    try {
      if(await appendBarReceipt(root,o,bar,priorBars.get(bar.time))) receiptEventsRecorded++;
    } catch {
      // Receipt evidence failure is visible but cannot suppress the observation snapshot.
      receiptHistoryErrors++;
    }
    const before=bars.get(bar.time);
    if(!before) newCount++;
    else if(before.open!==bar.open || before.high!==bar.high || before.low!==bar.low ||
      before.close!==bar.close || before.volume!==bar.volume) revisedCount++;
    bars.set(bar.time,bar);
  }
  if(newCount || revisedCount) {
    await replaceJson(directory,o.symbol,{...o,bars:[...bars.values()].sort((a,b)=>a.time.localeCompare(b.time)).slice(-400)});
  }
  return {newCount,revisedCount,receiptEventsRecorded,receiptHistoryErrors};
}

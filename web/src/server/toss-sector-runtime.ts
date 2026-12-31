import { PUBLIC_OPERATOR_ARMED } from "./toss-recurring-kr-proof.ts";

import "server-only";
import { mainTossClient } from "./toss-openapi.ts";
import { inGrantWindow, kstDay, productionKrDay, productionWebActivated, recurringEnabled } from "./toss-recurring-kr-proof.ts";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir, hostname } from "node:os";
import { refreshSectorMarketWithReceipt, retrySectorRankingsWithReceipt, type SectorOwnerRetryResult, type SectorReceipt, type SectorRetryKey } from "./toss-sector-refresh.ts";
import { MARKET_CAPTURE_INTERVAL_MS, sectorIssue, sectorDurations, sectorRankingTypes, type Market } from "./toss-sector-capture.ts";

const expectedRankings=sectorDurations.length*sectorRankingTypes.length;

type TickOptions = { receiptDir: string; now?: () => number; profileRoot?: string;
  host?: string;
  retryRankings?: (market:Market,source:SectorReceipt,unresolved:readonly SectorRetryKey[],ownerCycle:number)=>Promise<SectorOwnerRetryResult> };
type OwnerRetryLane="sector_kr"|"sector_us";
type OwnerRetryWork={lane:OwnerRetryLane;market:Market;request:Record<string,unknown>|null;requestId:string|null;
  session:string;bucketAt:string;startedAt:string;requestPath:string;resultPath:string;pinPath:string;
  sourceBefore:{path:string;sha256:string|null;checkedAt:string|null};
  retry:SectorOwnerRetryResult|null;blockedReason:string|null};
const koreaDate = new Intl.DateTimeFormat("en-CA", { timeZone:"Asia/Seoul" });
const koreaTime = new Intl.DateTimeFormat("en-GB", {timeZone:"Asia/Seoul",hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
const processGeneration=randomUUID();
function atomic(path: string, text: string) {
  const part = path+"."+randomUUID()+".tmp";
  try {
    writeFileSync(part, text, { encoding:"utf8", flag:"wx" });
    renameSync(part,path);
  } finally { try { unlinkSync(part); } catch { /* renamed */ } }
}
function object(value:unknown):value is Record<string,unknown>{return !!value&&typeof value==="object"&&!Array.isArray(value);}
function writeTemp(path:string,bytes:Buffer){
  const fd=openSync(path,"wx");
  try{writeFileSync(fd,bytes);fsyncSync(fd);}finally{closeSync(fd);}
}
function writeOwnerResult(resultPath:string,pinPath:string,raw:Buffer){
  const pin=createHash("sha256").update(raw).digest("hex");
  const temporaryJson=resultPath+"."+randomUUID()+".tmp";
  const temporaryPin=pinPath+"."+randomUUID()+".tmp";
  try{
    if(lstatSync(resultPath).isFile()||lstatSync(pinPath).isFile())return false;
  }catch(error){if(!object(error)||error.code!=="ENOENT")return false;}
  try{
    writeTemp(temporaryJson,raw);
    writeTemp(temporaryPin,Buffer.from(pin,"ascii"));
    linkSync(temporaryPin,pinPath);
    unlinkSync(temporaryPin);
    linkSync(temporaryJson,resultPath);
    unlinkSync(temporaryJson);
    return true;
  }finally{
    try{unlinkSync(temporaryJson);}catch{/* linked or absent */}
    try{unlinkSync(temporaryPin);}catch{/* linked or absent */}
  }
}
export function createSectorTick(capture: (market: Market)=>Promise<SectorReceipt>, options: TickOptions) {
  const now = options.now ?? Date.now;
  let lastCycle = -1, running = false;
  return async () => {
    const started = now();
    const cycle = Math.floor(started / MARKET_CAPTURE_INTERVAL_MS) * MARKET_CAPTURE_INTERVAL_MS;
    if (running || lastCycle === cycle) return null;
    running = true;
    lastCycle = cycle;
    const date=koreaDate.format(new Date(cycle));
    const cycleId=new Date(cycle).toISOString().replace(/:/g,"-");
    const claimPath=join(options.receiptDir,`sector-worker-cycle-${date}-${cycleId}.json`);
    const owner={host:(options.host??hostname()).toUpperCase(),pid:process.pid,generation:processGeneration,runId:randomUUID()};
    let claimFd:number|null=null;
    try {
      mkdirSync(options.receiptDir,{recursive:true});
      try {
        claimFd=openSync(claimPath,"wx");
        writeFileSync(claimFd,JSON.stringify({schema:1,state:"RUNNING",cycleStartedAt:new Date(cycle).toISOString(),startedAt:new Date(started).toISOString(),owner})+"\n");
        fsyncSync(claimFd);
      } catch (error) {
        if (claimFd!==null) { try { closeSync(claimFd); } catch { /* interrupted claim */ } claimFd=null; }
        if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") return null;
        throw error;
      }
      if (claimFd!==null) { closeSync(claimFd); claimFd=null; }
      const retryWorks:OwnerRetryWork[]=[];
      if(options.retryRankings){
        const sourceBucket=cycle-MARKET_CAPTURE_INTERVAL_MS;
        const session=koreaDate.format(new Date(sourceBucket));
        const hhmm=koreaTime.format(new Date(sourceBucket)).replace(":","");
        const requestDir=join(options.receiptDir,"requests",session,hhmm);
        const profileRoot=resolve(options.profileRoot??homedir());
        const sourceRelative="Documents/KR Report Ops Monitor/whole-check/sector-worker-latest.json";
        for(const lane of ["sector_kr","sector_us"] as const){
          const market:Market=lane==="sector_kr"?"KR":"US";
          const requestPath=join(requestDir,lane+".json");
          const resultPath=join(requestDir,"results",lane+".json");
          const pinPath=join(requestDir,"results",lane+".sha256");
          try{const resultInfo=lstatSync(resultPath);if(resultInfo.isFile())continue;}catch(error){if(!object(error)||error.code!=="ENOENT")continue;}
          try{const pinInfo=lstatSync(pinPath);if(pinInfo.isFile())continue;}catch(error){if(!object(error)||error.code!=="ENOENT")continue;}
          let requestInfo;
          try{requestInfo=lstatSync(requestPath);}catch{continue;}
          if(!requestInfo.isFile()||requestInfo.isSymbolicLink()||requestInfo.size>32_768)continue;
          const processingPath=join(requestDir,"."+lane+".processing.json");
          try{
            const fd=openSync(processingPath,"wx");
            try{writeFileSync(fd,JSON.stringify({schema:1,state:"CONSUMED_ONCE",lane,cycleStartedAt:new Date(cycle).toISOString(),owner})+"\n");fsyncSync(fd);}finally{closeSync(fd);}
          }catch(error){if(object(error)&&error.code==="EEXIST")continue;else continue;}

          const work:OwnerRetryWork={lane,market,request:null,requestId:null,session,bucketAt:new Date(sourceBucket).toISOString(),
            startedAt:new Date(started).toISOString(),requestPath,resultPath,pinPath,
            sourceBefore:{path:sourceRelative,sha256:null,checkedAt:null},retry:null,blockedReason:null};
          try{
            const requestBytes=readFileSync(requestPath);
            const parsed:unknown=JSON.parse(requestBytes.toString("utf8"));
            if(!object(parsed)){work.blockedReason="REQUEST_SCHEMA_INVALID";retryWorks.push(work);continue;}
            work.request=parsed;
            const id=typeof parsed.requestId==="string"?parsed.requestId:null;
            work.requestId=id;
            const src=parsed.sourceReceipt;
            const effects=parsed.requesterEffects;
            const sourceHash=object(src)&&typeof src.sha256==="string"?src.sha256:null;
            work.sourceBefore={path:sourceRelative,sha256:sourceHash,checkedAt:object(src)&&typeof src.checkedAt==="string"?src.checkedAt:null};
            const allowedReasons=["RANKING_RECEIPT_OR_SAVE_INCOMPLETE","WORKER_RECEIPT_STALE","NO_SESSION","UNAUTHORIZED","RATE_LIMITED","CALENDAR_ERROR","PROVIDER_FAILED","WORKER_ERROR","CYCLE_ELAPSED","WORKER_RECEIPT_MISSING","MARKET_ROW_MISSING"];
            const bucketAt=typeof parsed.bucketAt==="string"?Date.parse(parsed.bucketAt):NaN;
            const requestedAt=typeof parsed.requestedAt==="string"?Date.parse(parsed.requestedAt):NaN;
            const ownerNotBefore=typeof parsed.ownerNotBefore==="string"?Date.parse(parsed.ownerNotBefore):NaN;
            const expiresAt=typeof parsed.expiresAt==="string"?Date.parse(parsed.expiresAt):NaN;
            const requestIdExpected=createHash("sha256").update(`${session}|${String(parsed.bucketAt)}|${lane}|${String(parsed.reasonCode)}`).digest("hex");
            const relativeSource=object(src)&&typeof src.path==="string"?src.path.replace(/\\/g,"/"):"";
            if(owner.host!=="UNCONFIGURED_OPERATOR"||parsed.schema!=="monitor-owner-retry-request-v1"||parsed.host!=="UNCONFIGURED_OPERATOR"||parsed.owner!=="sector-worker"||
              parsed.session!==session||parsed.lane!==lane||parsed.policy!=="NATURAL_OWNER_RETRY_ONLY"||parsed.existingCycleOnly!==true||
              parsed.maxAdditionalRetries!==0||typeof parsed.mode!=="string"||parsed.mode.length>32||
              typeof parsed.reasonCode!=="string"||!allowedReasons.includes(parsed.reasonCode)||
              !Number.isFinite(bucketAt)||Math.floor(bucketAt/MARKET_CAPTURE_INTERVAL_MS)*MARKET_CAPTURE_INTERVAL_MS!==sourceBucket||
              !Number.isFinite(requestedAt)||requestedAt<sourceBucket||requestedAt>=sourceBucket+MARKET_CAPTURE_INTERVAL_MS||
              ownerNotBefore!==sourceBucket+MARKET_CAPTURE_INTERVAL_MS||expiresAt!==sourceBucket+2*MARKET_CAPTURE_INTERVAL_MS||
              started<ownerNotBefore||started>=expiresAt||id!==requestIdExpected||!object(src)||src.root!=="MING_PROFILE"||
              relativeSource!==sourceRelative||!sourceHash||!/^[0-9a-f]{64}$/.test(sourceHash)||
              !object(effects)||["providerCalls","grants","dbWrites","orders","telegram","websocket","fills"].some(k=>effects[k]!==0)){
              work.blockedReason="REQUEST_POLICY_OR_CLOCK_INVALID";retryWorks.push(work);continue;
            }
            if(["NO_SESSION","UNAUTHORIZED","RATE_LIMITED","CALENDAR_ERROR","WORKER_RECEIPT_MISSING","MARKET_ROW_MISSING","WORKER_RECEIPT_STALE"].includes(String(parsed.reasonCode))){
              work.blockedReason="REQUEST_REASON_NOT_RETRYABLE";retryWorks.push(work);continue;
            }
            const absoluteSource=resolve(profileRoot,relativeSource);
            const sourceInside=relative(profileRoot,absoluteSource);
            const receiptRelative=relative(profileRoot,resolve(options.receiptDir,"sector-worker-latest.json")).replace(/\\/g,"/");
            if(sourceInside.startsWith("..")||sourceInside.includes(":")||receiptRelative.toLowerCase()!==sourceRelative.toLowerCase()){
              work.blockedReason="SOURCE_PATH_INVALID";retryWorks.push(work);continue;
            }
            let sourceInfo;
            try{sourceInfo=lstatSync(absoluteSource);}catch{work.blockedReason="SOURCE_RECEIPT_MISSING";retryWorks.push(work);continue;}
            if(!sourceInfo.isFile()||sourceInfo.isSymbolicLink()||sourceInfo.size>1_048_576){work.blockedReason="SOURCE_RECEIPT_UNSAFE";retryWorks.push(work);continue;}
            const sourceBytes=readFileSync(absoluteSource);
            const sourceSha=createHash("sha256").update(sourceBytes).digest("hex");
            if(sourceSha!==sourceHash){work.blockedReason="SOURCE_RECEIPT_HASH_MISMATCH";retryWorks.push(work);continue;}
            const parsedSource:unknown=JSON.parse(sourceBytes.toString("utf8"));
            if(!object(parsedSource)||parsedSource.schema!==1||parsedSource.source!=="in_process_sector_worker"||
              parsedSource.checkedAt!==src.checkedAt||Date.parse(String(parsedSource.cycleStartedAt))!==sourceBucket){
              work.blockedReason="SOURCE_RECEIPT_CYCLE_MISMATCH";retryWorks.push(work);continue;
            }
            const markets=parsedSource.markets;
            const sourceRow=object(markets)?markets[market]:null;
            if(!object(sourceRow)||sourceRow.market!==market||Date.parse(String(sourceRow.cycleStartedAt))!==sourceBucket){
              work.blockedReason="SOURCE_MARKET_ROW_MISSING";retryWorks.push(work);continue;
            }
            if(["UNAUTHORIZED","RATE_LIMITED","NO_SESSION","CALENDAR_ERROR","PROVIDER_CLOSED"].includes(String(sourceRow.state))||
              (Array.isArray(sourceRow.issues)&&sourceRow.issues.some((issue:unknown)=>object(issue)&&[401,403,429].includes(Number(issue.httpStatus))))){
              work.blockedReason="SOURCE_STATE_NOT_RETRYABLE";retryWorks.push(work);continue;
            }
            const unresolved=parsed.unresolved;
            if(!Array.isArray(unresolved)||unresolved.length<1||unresolved.length>expectedRankings){work.blockedReason="UNRESOLVED_KEYS_INVALID";retryWorks.push(work);continue;}
            const seen=new Set<string>();
            for(const item of unresolved){
              if(!object(item)||typeof item.duration!=="string"||typeof item.kind!=="string") {work.blockedReason="UNRESOLVED_KEY_INVALID";break;}
              const key=item.duration+"/"+item.kind;
              if(seen.has(key)){work.blockedReason="UNRESOLVED_KEY_DUPLICATE";break;}
              seen.add(key);
            }
            if(work.blockedReason){retryWorks.push(work);continue;}
            if(sourceRow.state==="UNAUTHORIZED"||sourceRow.state==="RATE_LIMITED"||sourceRow.state==="NO_SESSION"||sourceRow.state==="CALENDAR_ERROR"){
              work.blockedReason="SOURCE_STATE_NOT_RETRYABLE";retryWorks.push(work);continue;
            }
            if(sourceRow.expectedRankings!==expectedRankings||!Array.isArray(sourceRow.rankings)||sourceRow.rankings.length!==expectedRankings){
              work.blockedReason="SOURCE_RANKING_SCHEMA_INVALID";retryWorks.push(work);continue;
            }
            if(sourceRow.state==="VERIFIED_SAVED"&&sourceRow.newRankings===expectedRankings&&
              sourceRow.rankings.every((row:unknown)=>object(row)&&row.newThisRun===true)){
              work.blockedReason="ALREADY_NORMAL";retryWorks.push(work);continue;
            }
            const pairs=new Set(sourceRow.rankings.filter(object).map(row=>String(row.duration)+"/"+String(row.kind)));
            if([...seen].some(key=>!pairs.has(key))){work.blockedReason="UNRESOLVED_NOT_IN_SOURCE";retryWorks.push(work);continue;}
            const sourceRows=sourceRow.rankings.filter(object);
            if([...seen].some(key=>sourceRows.some((row:Record<string,unknown>)=>
              String(row.duration)+"/"+String(row.kind)===key&&row.newThisRun===true))){
              work.blockedReason="UNRESOLVED_KEY_ALREADY_NEW";retryWorks.push(work);continue;
            }
            if(sourceRow.newRankings===expectedRankings&&sourceRow.rankingsState==="VERIFIED_SAVED"&&
              sourceRow.rankings.every((row:unknown)=>object(row)&&row.newThisRun===true)){
              work.blockedReason="ALREADY_NORMAL";retryWorks.push(work);continue;
            }
            const source=sourceRow as unknown as SectorReceipt;
            const keys=unresolved.map((item:Record<string,unknown>)=>({duration:String(item.duration),kind:String(item.kind)}));
            work.retry=await options.retryRankings(market,source,keys,cycle);
            retryWorks.push(work);
          }catch{work.blockedReason=work.blockedReason??"REQUEST_OR_SOURCE_INVALID";retryWorks.push(work);}
        }
      }
      const collect = async (market: Market) => {
        try { return await capture(market); }
        catch (error) {
          const issue = sectorIssue({stage:"worker",requestKind:"refreshSectorMarketWithReceipt"},"request",error,now());
          return { market, state:"WORKER_ERROR", outcome:"failed", session:null,
            expectedRankings, newRankings:0, rankings:[], checkedAt:issue.failedAt,
            issues:[issue], attempts:[{round:0,issue}], recoveredIssues:[], retryRounds:0,
            providerCalls:0,rankingsState:"SAVE_NOT_VERIFIED",details:{expected:0,saved:0,cached:0,emptyEtfs:0},
            retryReason:"worker_error_next_cycle", retryAfterAt:new Date(cycle+MARKET_CAPTURE_INTERVAL_MS).toISOString() };
        }
      };
      const [KR,US] = await Promise.all([collect("KR"),collect("US")]);
      const checkedAt = new Date(now()).toISOString();
      const payload = { schema:1, source:"in_process_sector_worker", cycleStartedAt:new Date(cycle).toISOString(), checkedAt,
        runId:owner.runId, processGeneration:owner.generation, processId:owner.pid, ownerHost:owner.host,
        markets:{KR,US} };
      const line=JSON.stringify(payload)+"\n";
      appendFileSync(join(options.receiptDir,"sector-worker-"+koreaDate.format(new Date(cycle))+".jsonl"),line,"utf8");
      atomic(join(options.receiptDir,"sector-worker-latest.json"),line);
      atomic(claimPath,JSON.stringify({schema:1,state:"COMPLETED",cycleStartedAt:new Date(cycle).toISOString(),startedAt:new Date(started).toISOString(),checkedAt,owner})+"\n");
      if(retryWorks.length){
        const sourceAfterBytes=readFileSync(join(options.receiptDir,"sector-worker-latest.json"));
        const sourceAfterSha=createHash("sha256").update(sourceAfterBytes).digest("hex");
        const sourceAfter={path:"Documents/KR Report Ops Monitor/whole-check/sector-worker-latest.json",sha256:sourceAfterSha,checkedAt:payload.checkedAt};
        for(const work of retryWorks){
          const marketReceipt=payload.markets[work.market];
          const finishedAt=new Date(now()).toISOString();
          let outcome=work.blockedReason?"BLOCKED":work.retry?.outcome??"BLOCKED";
          let reason=work.blockedReason??work.retry?.reason??null;
          if(work.request&&typeof work.request.expiresAt==="string"&&Date.parse(finishedAt)>Date.parse(work.request.expiresAt)){
            outcome="FAILED";reason="OWNER_FINISH_OUTSIDE_WINDOW";
          }
          const output={path:sourceAfter.path,sha256:sourceAfter.sha256,checkedAt:sourceAfter.checkedAt,
            state:marketReceipt.state,rankingsState:marketReceipt.rankingsState,newRankings:marketReceipt.newRankings,
            expectedRankings:marketReceipt.expectedRankings,savedFiles:work.retry?.output??[]};
          const result={schema:"monitor-owner-retry-result-v1",host:"UNCONFIGURED_OPERATOR",session:work.session,bucketAt:work.bucketAt,
            requestId:work.requestId,lane:work.lane,owner:"sector-worker",startedAt:work.startedAt,finishedAt,outcome,
            reason,sourceBefore:work.sourceBefore,sourceAfter,output,
            ownerEffects:{providerCallsInNaturalCycle:marketReceipt.providerCalls,additionalProviderCalls:0,
              v2Calls:0,websocketCalls:0,tokenGrants:0,dbWrites:0,orders:0,telegram:0,fills:0}};
          try{
            mkdirSync(dirname(work.resultPath),{recursive:true});
            writeOwnerResult(work.resultPath,work.pinPath,Buffer.from(JSON.stringify(result)+"\n","utf8"));
          }catch(error){
            // 20261224 gap fix: surface owner-result write failures instead of swallowing them.
            // The durable marker keeps the request fail-closed and visible to monitor readback.
            try{
              atomic(work.resultPath+".owner-result-write-failed.json",
                JSON.stringify({schema:1,state:"OWNER_RESULT_WRITE_FAILED",requestId:work.requestId,
                  lane:work.lane,session:work.session,bucketAt:work.bucketAt,
                  failedAt:new Date(now()).toISOString(),
                  error:String(error instanceof Error?error.message:error)})+"\n");
            }catch{ /* marker is best-effort; the absent result still keeps this request fail-closed */ }
            console.warn("[sector-worker] owner result write failed for requestId="+work.requestId);
          }
        }
      }
      return payload;
    } catch (error) {
      if (claimFd!==null) { try { closeSync(claimFd); } catch { /* interrupted claim */ } }
      try { atomic(claimPath,JSON.stringify({schema:1,state:"RECEIPT_WRITE_FAILED",cycleStartedAt:new Date(cycle).toISOString(),startedAt:new Date(started).toISOString(),failedAt:new Date(now()).toISOString(),owner})+"\n"); } catch { /* the durable RUNNING claim remains fail-closed */ }
      throw error;
    } finally { running=false; }
  };
}

const key = Symbol.for("kr-report.sector-worker");
const host = globalThis as typeof globalThis & { [key]?: ReturnType<typeof setInterval> };
export function startSectorWorker(): "NOT_MING_HOST" | "ALREADY_REGISTERED" | "MISSING_ABSOLUTE_DIRECTORIES" | "WORKER_SCHEDULED" {
  if (!PUBLIC_OPERATOR_ARMED) return "NOT_MING_HOST";
  if (hostname().toUpperCase() !== "UNCONFIGURED_OPERATOR") return "NOT_MING_HOST";
  if (host[key]) return "ALREADY_REGISTERED";
  const data = process.env.STOCK_MONITOR_SECTOR_DATA_DIR?.trim() ?? "";
  const receiptDir = process.env.STOCK_MONITOR_SECTOR_RECEIPT_DIR?.trim() ?? "";
  if (!isAbsolute(data) || !isAbsolute(receiptDir)) {
    console.warn("[sector-worker] absolute snapshot and receipt directories required");
    return "MISSING_ABSOLUTE_DIRECTORIES";
  }
  const tick=createSectorTick(refreshSectorMarketWithReceipt,{receiptDir,profileRoot:homedir(),retryRankings:retrySectorRankingsWithReceipt});
  let waking=false;
  const wake=()=>{if(waking)return;waking=true;void (async()=>{
    if(recurringEnabled()){
      const now=Date.now(),proof=productionKrDay(now);
      if(inGrantWindow(proof,now)&&proof&&productionWebActivated(now)){
        const client=mainTossClient(),session=kstDay(now),pin=proof.proofSha256;
        const approvalId=createHash("sha256").update("recurring-kr-grant-v1|"+session+"|"+pin).digest("hex");
        // Existing shared token is reused; the journal denies until actual expiry.
        await client.ensureSectorOperatorSession({approvalId,recurringDay:session,assertOpen:()=>{
          const current=Date.now(),actual=productionKrDay(current,session);
          if(!productionWebActivated(current)||!actual||actual.proofSha256!==pin||!inGrantWindow(actual,current))throw new Error("Recurring grant proof or window closed");
        }}).catch(()=>false);
      }
    }
    return tick();
  })().catch(()=>console.warn("[sector-worker] receipt write failed")).finally(()=>{waking=false;});};
  host[key]=setInterval(wake,5_000);
  host[key].unref();
  wake();
  return "WORKER_SCHEDULED";
}

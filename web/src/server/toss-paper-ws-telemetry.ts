const stages = new Set([
  "socket_open_begin","socket_constructed","open","http","close","declare","ack","ack_timeout",
  "pilot","quote","mailbox_write","mailbox_written","mailbox_timing","mailbox_failed","mailbox_begin_failed","consumer_snapshot","backoff","existing_session_unavailable","runtime_io_error",
  "import","constructor","transport",
]);
const keys = ["durationMs","handshakeMs","ackMs","ackBudgetMs","pilotMs","sourceToReceiveMs","signMs","storeMs","mailboxMs","sourceToStoreMs","closeLifetimeMs","mailboxToObservedMs","assessmentAgeMs","waitMs"] as const;
type JsonRecord=Record<string,unknown>;
function row(v:unknown):v is JsonRecord{return !!v&&typeof v==="object"&&!Array.isArray(v)}
function stamp(v:unknown){return typeof v==="string"&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(v)?Date.parse(v):NaN}
function kstIso(ms:number){return new Date(ms+32_400_000).toISOString().replace("Z","+09:00")}
export type R9ConsumerSnapshot={state:string;linkedBooks:number;workerPid:number|null;supervisorState:string|null;
 assessmentAt:string|null;assessmentAgeMs:number|null;liveStatusAt?:string;formalPaperFills:number;
 arms:Record<string,Record<string,number>>;session?:string;pid?:number;generation?:string;workerState?:string|null;
 mailboxToObservedMs?:number|null;sourceAgeAtObservedMs?:number|null;freshLinkedBooks?:number;
 timelineJoins:Record<string,Record<string,unknown>|null>;source?:string;executionEligible?:false};
export type WsMailboxTiming={session:string;generation:string;symbol:string;sourceAt:string;receivedAt:number;signedAt:number;storedAt:number;
  signMs?:number;storeMs?:number};
const CAP=32, MAX_COUNT=2_147_483_647;

function quantile(values:readonly number[],fraction:number) {
  if(!values.length)return null;
  const sorted=[...values].sort((a,b)=>a-b);
  return sorted[Math.max(0,Math.ceil(sorted.length*fraction)-1)];
}

export function nextBoundedAckWait(samples:readonly number[]) {
  const measured=quantile(samples.filter(x=>Number.isSafeInteger(x)&&x>=0&&x<=60_000),.95);
  return Math.min(12_000,Math.max(8_000,measured===null?8_000:measured+2_000));
}

export function createWsTimingWindow(session:string,pid:number,startedAt:number) {
  const sampled=new Map<string,number[]>(), counts:Record<string,number>={},latest=new Map<string,Record<string,unknown>>();
  const mailboxErrors:Record<string,number>={};
  let events=0, overflow=false, checkedAt=startedAt;
  return {
    accept(event:Record<string,unknown>, at:number) {
      checkedAt=at;
      if(typeof event.stage!=="string"||!stages.has(event.stage))return null;
      if(events<MAX_COUNT)events++; else overflow=true;
      counts[event.stage]=Math.min(MAX_COUNT,(counts[event.stage]??0)+1);
      if(event.stage==="mailbox_failed"){
        const code=["EPERM","EACCES","EBUSY","EEXIST","ENOENT","ENOSPC","EROFS"].includes(String(event.errorCode))
          ?String(event.errorCode):"UNKNOWN";
        mailboxErrors[code]=Math.min(MAX_COUNT,(mailboxErrors[code]??0)+1);
      }
      const samples:Record<string,number>={};
      for(const key of keys){
        const value=event[key];
        if(typeof value==="number"&&Number.isFinite(value)&&value>=0&&value<=300_000){
          const values=sampled.get(key)??[];
          if(values.length===CAP)values.shift();
          values.push(Math.round(value));
          sampled.set(key,values);
          samples[key]=Math.round(value);
        }
      }
      if(event.stage==="mailbox_timing"&&typeof event.generation==="string"&&
         /^[A-Za-z0-9-]{1,64}$/.test(event.generation)&&typeof event.symbol==="string"&&
         /^[A-Z0-9]{6}$/.test(event.symbol)&&typeof event.sourceAt==="string"){
        const source=stamp(event.sourceAt),received=event.receivedAt,signed=event.signedAt,stored=event.storedAt;
        if(Number.isFinite(source)&&Number.isSafeInteger(received)&&Number.isSafeInteger(signed)&&Number.isSafeInteger(stored)&&
           Number(received)>=0&&Number(signed)>=Number(received)&&Number(stored)>=Number(signed)){
          const id=event.generation+"|"+event.symbol;
          latest.set(id,{generation:event.generation,symbol:event.symbol,sourceAt:new Date(source).toISOString(),
            receivedAt:kstIso(Number(received)),signedAt:kstIso(Number(signed)),storedAt:kstIso(Number(stored)),
            sourceToReceiveMs:Number(received)-source,sourceToSignMs:Number(signed)-source,
            signMs:samples.signMs??null,storeMs:samples.storeMs??null,sourceToStoreMs:Number(stored)-source});
          if(latest.size>6)latest.delete(latest.keys().next().value!);
        }
      }
      return {schemaVersion:1,session,pid,stage:event.stage,atMs:at,samples};
    },
    snapshot(at:number) {
      checkedAt=at;
      return {schemaVersion:1,session,pid,startedAt:new Date(startedAt).toISOString(),
        checkedAt:new Date(checkedAt).toISOString(),eventCount:events,overflow,
        stages:{...counts},mailboxErrors:{...mailboxErrors},timings:Object.fromEntries(keys.map(key=>{
          const values=sampled.get(key)??[];
          return [key,{count:values.length,p50Ms:quantile(values,.50),p95Ms:quantile(values,.95),latestMs:values.at(-1)??null}];
        })),latest:[...latest.values()]};
    },
  };
}

export function createWsMailboxRing() {
  const rows=new Map<string,WsMailboxTiming[]>();
  let session="",generation="";
  return {
    accept(sample:WsMailboxTiming) {
      const source=stamp(sample.sourceAt);
      if(!/^\d{4}-\d\d-\d\d$/.test(sample.session)||!/^[A-Za-z0-9-]{1,64}$/.test(sample.generation)||
         !/^[A-Z0-9]{6}$/.test(sample.symbol)||!Number.isFinite(source)||
         !Number.isSafeInteger(sample.receivedAt)||!Number.isSafeInteger(sample.signedAt)||!Number.isSafeInteger(sample.storedAt)||
         source>sample.receivedAt||sample.receivedAt>sample.signedAt||sample.signedAt>sample.storedAt)return false;
      if(session!==sample.session||generation!==sample.generation){rows.clear();session=sample.session;generation=sample.generation;}
      const old=(rows.get(sample.symbol)??[]).filter(x=>x.storedAt<=sample.storedAt&&sample.storedAt-x.storedAt<=12_000);
      if(!old.some(x=>stamp(x.sourceAt)===source))old.push(sample);
      rows.set(sample.symbol,old.sort((a,b)=>a.storedAt-b.storedAt).slice(-12));
      if(rows.size>6)rows.delete(rows.keys().next().value!);
      return true;
    },
    snapshot() { return new Map([...rows].map(([symbol,samples])=>[symbol,[...samples]])); },
  };
}

export function inspectR9Consumer(supervisor:unknown,live:unknown,assessment:unknown,session:string,
  generation:string,now:number,mailbox:ReadonlyMap<string,readonly WsMailboxTiming[]>):R9ConsumerSnapshot {
  const empty={state:"R9_UNAVAILABLE",linkedBooks:0,workerPid:null,supervisorState:null,
    assessmentAt:null,assessmentAgeMs:null,formalPaperFills:0,arms:{},timelineJoins:{}};
  if(!row(supervisor)||!row(live)||!row(assessment))return empty;
  const liveAt=stamp(live.generated),assessedAt=stamp(assessment.generated);
  const livePid=live.pid,supPid=supervisor.workerPid;
  if(supervisor.session!==session||live.session!==session||assessment.session!==session||
     live.mode!=="HYPOTHETICAL_BOOK_ONLY"||typeof livePid!=="number"||!Number.isSafeInteger(livePid)||livePid<=0||
     typeof supPid!=="number"||!Number.isSafeInteger(supPid)||supPid!==livePid||assessment.pid!==livePid||
     !Number.isFinite(liveAt)||!Number.isFinite(assessedAt))return {...empty,state:"R9_PROCESS_MISMATCH"};
  const relay=row(live.relay)?live.relay:{};
  if(relay.generation!==generation||assessment.formalPaperFillsFromThisLane!==0)
    return {...empty,state:"R9_GENERATION_MISMATCH"};
  const age=now-assessedAt;
  if(age < -2_000 || age>15_000)return {...empty,state:"R9_ASSESSMENT_STALE"};
  const arms:Record<string,Record<string,number>>={};
  if(row(assessment.strategies)){
    for(const name of ["breakout","pullback","smoke"]){
      const arm=assessment.strategies[name];
      if(!row(arm))continue;
      const values:Record<string,number>={};
      for(const field of ["signals","fills","pending","dataBlocked","unfilled"])
        if(Number.isSafeInteger(arm[field])&&Number(arm[field])>=0)values[field]=Number(arm[field]);
      if(Object.keys(values).length)arms[name]=values;
    }
  }
  let linked=0, freshLinked=0, maxMailboxToObserved=0, maxSourceAge=0;
  const timelineJoins:Record<string,Record<string,unknown>|null>={};
  const symbols=new Set<string>();
  for(const book of Array.isArray(relay.latestBooks)?relay.latestBooks:[])
    if(row(book)&&typeof book.symbol==="string"&&/^[A-Z0-9]{6}$/.test(book.symbol))symbols.add(book.symbol);
  const workerTiming:JsonRecord=row(live.workerTiming)?live.workerTiming:{};
  const workerLatest:JsonRecord=row(workerTiming.latest)?workerTiming.latest:{};
  for(const symbol of Object.keys(workerLatest))if(/^[A-Z0-9]{6}$/.test(symbol))symbols.add(symbol);
  for(const symbol of symbols){
    timelineJoins[symbol]=null;
    const consumer:JsonRecord|null=row(workerLatest[symbol])?workerLatest[symbol] as JsonRecord:null;
    if(workerTiming.generation!==generation||!consumer)continue;
    const source=stamp(consumer.sourceAt);
    const entry=(mailbox.get(symbol)??[]).find(item=>item.session===session&&item.generation===generation&&stamp(item.sourceAt)===source);
    if(!Number.isFinite(source)||!entry||
       !Number.isSafeInteger(entry.receivedAt)||!Number.isSafeInteger(entry.signedAt)||!Number.isSafeInteger(entry.storedAt)||
       source>entry.receivedAt||entry.receivedAt>entry.signedAt||entry.signedAt>entry.storedAt||entry.storedAt>now||
       now-entry.storedAt>12_000)continue;
    const readerLower=stamp(consumer.readerLower),readerUpper=stamp(consumer.readerUpper);
    const readFinishedUpper=stamp(consumer.readFinishedUpper),evaluationFinishedUpper=stamp(consumer.evaluationFinishedUpper);
    const ageAtEvaluationUpperMs=evaluationFinishedUpper-source;
    if(!Number.isFinite(readerLower)||!Number.isFinite(readerUpper)||!Number.isFinite(readFinishedUpper)||
       !Number.isFinite(evaluationFinishedUpper)||entry.storedAt>readerLower||readerLower>readerUpper||
       readerUpper>readFinishedUpper||readFinishedUpper>evaluationFinishedUpper||evaluationFinishedUpper>now||
       now-evaluationFinishedUpper>12_000||ageAtEvaluationUpperMs<0||!Number.isSafeInteger(consumer.ageAtEvaluationUpperMs)||
       Math.abs(Number(consumer.ageAtEvaluationUpperMs)-ageAtEvaluationUpperMs)>1_000||
       consumer.lateAtEvaluation!==(ageAtEvaluationUpperMs>4_000))continue;
    linked++;
    const sourceAge=now-source;
    maxMailboxToObserved=Math.max(maxMailboxToObserved,now-entry.storedAt);
    maxSourceAge=Math.max(maxSourceAge,sourceAge);
    if(sourceAge>=0&&sourceAge<=4_000)freshLinked++;
    timelineJoins[symbol]={generation,symbol,sourceAt:new Date(source).toISOString(),
      receivedAt:kstIso(entry.receivedAt),signedAt:kstIso(entry.signedAt),storedAt:kstIso(entry.storedAt),
      readerLower:consumer.readerLower,readerUpper:consumer.readerUpper,
      readFinishedUpper:consumer.readFinishedUpper,evaluationFinishedUpper:consumer.evaluationFinishedUpper,
      signMs:entry.signMs??null,storeMs:entry.storeMs??null,
      signedToReaderLowerMs:Math.round(readerLower-entry.signedAt),storedToReaderLowerMs:Math.round(readerLower-entry.storedAt),
      storedToReadFinishedUpperMs:Math.round(readFinishedUpper-entry.storedAt),
      storedToEvaluationFinishedUpperMs:Math.round(evaluationFinishedUpper-entry.storedAt),
      ageAtEvaluationUpperMs:Math.max(0,Math.round(ageAtEvaluationUpperMs)),
      lateAtEvaluation:ageAtEvaluationUpperMs>4_000};
  }
  return {state:"R9_ASSESSMENT_MATCHED",session,pid:livePid,workerPid:livePid,generation,
    supervisorState:typeof supervisor.state==="string"&&supervisor.state.length<64?supervisor.state:null,
    workerState:typeof live.state==="string"&&live.state.length<64?live.state:null,
    assessmentAt:new Date(assessedAt).toISOString(),assessmentAgeMs:Math.round(age),
    liveStatusAt:new Date(liveAt).toISOString(),linkedBooks:linked,
    mailboxToObservedMs:linked?Math.round(maxMailboxToObserved):null,
    sourceAgeAtObservedMs:linked?Math.round(maxSourceAge):null,arms,timelineJoins,
    freshLinkedBooks:freshLinked,
    formalPaperFills:0,source:"R9_LOCAL_PAPER_STATUS",executionEligible:false};
}

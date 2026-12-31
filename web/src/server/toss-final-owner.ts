import "server-only";
import {createHash} from "node:crypto";
import {existsSync,lstatSync,mkdirSync,readFileSync,realpathSync,writeFileSync} from "node:fs";
import {dirname,join,resolve} from "node:path";

type Obj = Record<string,unknown>;
type Options = {
  data: string; evidence: string | null; now: () => number;
  run: () => Promise<string>;
  verify: (date:string) => Promise<Obj>;
  counts: () => {providerCalls:number;dbWrites:number};
};
const SLOT = 300_000;
const sha = (raw:string|Buffer)=>createHash("sha256").update(raw).digest("hex");
const iso = (n:number)=>new Date(n).toISOString();
const kst = (n:number)=>iso(n+32_400_000).slice(0,19)+"+09:00";
const object = (x:unknown):x is Obj=>x!==null && typeof x==="object" && !Array.isArray(x);
function bytes(path:string,limit=65536){
  const meta=lstatSync(path);
  if (!meta.isFile() || meta.isSymbolicLink() || meta.nlink!==1 || meta.size>limit || realpathSync.native(path)!==resolve(path))
    throw Error("UNVERIFIED_OWNER_FILE");
  const raw=readFileSync(path);
  if(raw.length!==meta.size)throw Error("OWNER_READ_RACE");
  return raw;
}
function create(path:string,body:Buffer|string){
  mkdirSync(dirname(path),{recursive:true,mode:0o700});
  if(realpathSync.native(dirname(path))!==resolve(dirname(path)))throw Error("OWNER_REDIRECTED");
  writeFileSync(path,body,{flag:"wx",flush:true,mode:0o600});
  if(!bytes(path).equals(Buffer.from(body)))throw Error("OWNER_RECEIPT_LOST");
}
function source(data:string,date:string){
  const rel="data/toss-final-close/"+date+"/status.json";
  const path=join(data,"toss-final-close",date,"status.json");
  if(!existsSync(path))return {root:"MING_PROJECT",path:rel,sha256:null,checkedAt:null};
  const raw=bytes(path,32768), s=JSON.parse(raw.toString("utf8"));
  if(!object(s)||s.date!==date||typeof s.checkedAt!=="string"||!Number.isFinite(Date.parse(s.checkedAt)))
    throw Error("OWNER_STATUS_INVALID");
  return {root:"MING_PROJECT",path:rel,sha256:sha(raw),checkedAt:s.checkedAt};
}

function finishInterrupted(result:string,claim:string,id:string) {
  const pin=result.replace(/\.json$/,".sha256");
  if (!existsSync(claim) || existsSync(pin)) return;
  const reserved=JSON.parse(bytes(claim).toString("utf8"));
  if(!object(reserved) || reserved.requestId!==id || typeof reserved.payload!=="string" ||
      reserved.digest!==sha(reserved.payload)) return;
  const doc=JSON.parse(reserved.payload);
  if(!object(doc) || doc.requestId!==id || doc.schema!=="monitor-owner-retry-result-v1" ||
      doc.host!=="UNCONFIGURED_OPERATOR" || doc.lane!=="final_close" || doc.owner!=="final-close-collector")return;
  if(!existsSync(result))create(result,reserved.payload);
  if(sha(bytes(result))===reserved.digest)create(pin,reserved.digest);
}

function previous(opt: Options, now:number,date:string){
  if(!opt.evidence)return null;
  const bucket=Math.floor(now/SLOT)*SLOT-SLOT;
  const start=kst(bucket);
  if(start.slice(0,10)!==date || start.slice(11,16)<"20:05")return null;
  const slot=start.slice(11,16).replace(":","");
  const path=join(opt.evidence,"requests",date,slot,"final_close.json");
  if(!existsSync(path))return null;
  const request=JSON.parse(bytes(path,32768).toString("utf8"));
  const late=start.slice(11,16)>="20:20";
  const close=Date.parse(date+"T20:20:00+09:00");
  const finish=late?bucket+2*SLOT:Math.min(bucket+2*SLOT,close);
  if(!object(request)||request.schema!=="monitor-owner-retry-request-v1"||request.host!=="UNCONFIGURED_OPERATOR"||
      request.lane!=="final_close"||request.owner!=="final-close-collector"||request.session!==date||
      request.bucketAt!==start || request.existingCycleOnly!==true || request.maxAdditionalRetries!==0||
      request.policy!==(late?"LOCAL_CLOSED_DATA_RECONCILE":"NATURAL_OWNER_RETRY_ONLY")||
      (late&&request.providerCallsAllowed!==false)||!object(request.sourceReceipt)||!object(request.requesterEffects)||
      !Array.isArray(request.unresolved)||request.unresolved.length!==0||
      typeof request.reasonCode!=="string"||!/^[A-Z0-9_]{1,64}$/.test(request.reasonCode)||
      request.requestId!==sha([date,start,"final_close",request.reasonCode].join("|")))return null;
  const effects=request.requesterEffects;
  if(Object.keys(effects).length!==7||!["providerCalls","grants","dbWrites","orders","telegram","websocket","fills"].every(k=>effects[k]===0))return null;
  const requested=Date.parse(String(request.requestedAt));
  if(!/(Z|[+-]\d\d:\d\d)$/.test(String(request.requestedAt))||
      !(bucket<=requested&&requested<bucket+SLOT&&bucket+SLOT<=now&&now<finish)||
      Date.parse(String(request.ownerNotBefore))!==bucket+SLOT||Date.parse(String(request.expiresAt))!==finish)return null;
  const before=source(opt.data,date);
  if(request.sourceReceipt.root!==before.root || request.sourceReceipt.path!==before.path||
      request.sourceReceipt.sha256!==before.sha256 || request.sourceReceipt.checkedAt!==before.checkedAt||
      (before.checkedAt && Date.parse(before.checkedAt)>requested))return null;
  const result=join(opt.evidence,"results",date,slot,"final_close.json");
  const claim=join(dirname(result),"final_close.claim");
  if(existsSync(result)||existsSync(claim)){
    finishInterrupted(result,claim,String(request.requestId));
    return null;
  }
  return {requestId:request.requestId as string,bucketAt:start,claim,result,late,before,finish};
}

// No transport lives in the monitor. A ticket can only correlate actions already due in run().
export function createFinalOwnerTick(opt:Options){
  let active:Promise<string>|undefined;
  let lastProjection:string|undefined;
  let lastTicketError:string|undefined;
  async function tick(){
    const now=opt.now(),date=kst(now).slice(0,10), local=kst(now).slice(11,19);
    if(local<"20:05:00")return "OUTSIDE_WINDOW";
    const open=now<=Date.parse(date+"T20:20:00+09:00");
    let ticket;
    // 20261224 gap fix: log swallowed previous() parse errors (throttled per date), stay fail-closed.
    try {ticket=previous(opt,now,date);} catch(error){
      ticket=null;
      if(lastTicketError!==date){
        lastTicketError=date;
        console.warn("[final-owner] previous() failed for "+date+": "+String(error instanceof Error?error.message:error));
      }
    }
    if(!open&&!ticket?.late)return "OUTSIDE_WINDOW";
    const initial=opt.counts();
    const state=open?await opt.run():"LOCAL_CLOSED_DATA_RECONCILE";
    if(["COOLDOWN","LOCKED","OUTSIDE_WINDOW"].includes(state))return state;
    const current=source(opt.data,date);
    const projectionPath=join(opt.data,"toss-final-close",date,"verified-state.json");
    const previousProjection=existsSync(projectionPath)?sha(bytes(projectionPath)):null;
    const assess=!!current.sha256 && (state==="COMPLETED" || state==="HOLD" || state==="PREVIOUS_PARTIAL" || !!ticket?.late);
    const key=current.sha256+":"+Math.floor(now/SLOT);
    let verified:Obj|null=null, projectionError=false;
    if(assess && (key!==lastProjection || ticket)){
      try{
        verified=await opt.verify(date);
        const parent=join(opt.data,"toss-final-close",date);
        const raw=bytes(join(parent,"verified-state.json"));
        const check=JSON.parse(raw.toString("utf8"));
        if(sha(raw)!==bytes(join(parent,"verified-state.sha256"),64).toString("ascii")||
           check.statusSha256!==current.sha256?.toUpperCase()||check.schema!==2||check.date!==date||
           check.providerCalls!==0||check.orders!==0||check.fillEligible!==false||
           check.state!==verified.state || source(opt.data,date).sha256!==current.sha256)throw Error("OWNER_EVIDENCE_DRIFT");
        lastProjection=key;
      } catch {verified=null;projectionError=true;}
    }
    if(!ticket)return projectionError?"LOCAL_READBACK_FAILED":state;
    const end=opt.now();
    if(end<now || end>ticket.finish)return "OWNER_WINDOW_EXPIRED";
    const counts=opt.counts();
    const providerCalls=counts.providerCalls-initial.providerCalls;
    const dbWrites=counts.dbWrites-initial.dbWrites;
    if(ticket.late&&(providerCalls||dbWrites))throw Error("LATE_SIDE_EFFECTS");
    const output=ticket.late && verified ?
      {root:"MING_PROJECT",path:"data/toss-final-close/"+date+"/verified-state.json",
       sha256:sha(bytes(join(opt.data,"toss-final-close",date,"verified-state.json")))}:current;
    const outcome=projectionError?"FAILED":ticket.late&&verified?.state==="LATE_OBSERVATION"&&output.sha256!==previousProjection?"LOCAL_DERIVATIVE_SAVED":
      current.sha256!==null && current.sha256!==ticket.before.sha256&&providerCalls>0?"NEW_INPUT_SAVED":
      ["FAILED","PREVIOUS_PARTIAL","RETRY_LIMIT"].includes(state)?"FAILED":"UNCHANGED";
    const payload=JSON.stringify({schema:"monitor-owner-retry-result-v1",host:"UNCONFIGURED_OPERATOR",session:date,bucketAt:ticket.bucketAt,
      lane:"final_close",owner:"final-close-collector",requestId:ticket.requestId,startedAt:iso(now),finishedAt:iso(end),
      outcome,sourceBefore:ticket.before,sourceAfter:current,output,
      ownerEffects:{providerCalls,additionalProviderCalls:0,v2Calls:0,websocketCalls:0,tokenGrants:0,dbWrites,orders:0,telegram:0,fills:0}});
    try{
      create(ticket.claim,JSON.stringify({requestId:ticket.requestId,digest:sha(payload),payload}));
      create(ticket.result,payload);
      create(ticket.result.replace(/\.json$/,".sha256"),sha(payload));
    }catch{return "OWNER_RESULT_CONFLICT";}
    return state;
  }
  return ()=>active??=(tick().catch(()=>"OWNER_LOCAL_FAILURE").finally(()=>{active=undefined;}));
}

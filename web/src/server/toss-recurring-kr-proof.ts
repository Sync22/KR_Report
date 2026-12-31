import "server-only";
import {createHash} from "node:crypto";
import {closeSync,fsyncSync,lstatSync,openSync,readFileSync,writeFileSync} from "node:fs";
import {join,resolve} from "node:path";

export const RECURRING_APPROVAL_REF="";
// Public source is never an approval to start an operational worker.
export const PUBLIC_OPERATOR_ARMED: boolean = false;
type Obj=Record<string,unknown>;
type KrDayProof={session:string;previousTradingDay:string;state:"VERIFIED_TRADING_DAY"|"VERIFIED_CLOSED_DAY";
  openAt:number|null;closeAt:number|null;wsStartAt:number|null;paperEndAt:number|null;proofSha256:string;checkedAt:number};
const record=(v:unknown):v is Obj=>!!v&&typeof v==="object"&&!Array.isArray(v);
const hex=(v:unknown):v is string=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
export const kstDay=(ms:number)=>new Date(ms+32_400_000).toISOString().slice(0,10);
const day=(v:unknown):v is string=>typeof v==="string"&&/^\d{4}-\d\d-\d\d$/.test(v)&&Number.isFinite(Date.parse(v+"T00:00:00Z"))&&new Date(v+"T00:00:00Z").toISOString().slice(0,10)===v;
function canonical(v:unknown):string{
 if(Array.isArray(v))return "["+v.map(canonical).join(",")+"]";
 if(record(v))return "{"+Object.keys(v).sort().map(k=>JSON.stringify(k)+":"+canonical(v[k])).join(",")+"}";
 return JSON.stringify(v);
}
export function proofDigest(v:unknown){return createHash("sha256").update(canonical(v),"utf8").digest("hex");}
function stamp(v:unknown,session:string):number{
 if(typeof v!=="string"||!v.startsWith(session+"T")||!v.endsWith("+09:00")||!Number.isFinite(Date.parse(v)))return NaN;
 return Date.parse(v);
}
function present(p:string){try{lstatSync(p);return true;}catch(e){return (e as NodeJS.ErrnoException).code!=="ENOENT";}}
function matchesInstalledSeed(doc:Obj,session:string):boolean{
  if(!process.env.LOCALAPPDATA)return false;
  const file=resolve(process.env.LOCALAPPDATA,"StockMonitor","RecurringKRTradingDay-v1","rolling-calendar-seed.json");
  const info=lstatSync(file);
  if(!info.isFile()||info.isSymbolicLink()||info.size>262144)return false;
  const raw=readFileSync(file);
  if(createHash("sha256").update(raw).digest("hex")!==doc.seedSha256)return false;
  const seed:unknown=JSON.parse(raw.toString("utf8"));
  if(!record(seed)||!Array.isArray(seed.sessions)||!Array.isArray(seed.closed_dates))return false;
  const prior=seed.sessions.filter(r=>r.date<session).at(-1);
  if(!prior||prior.date!==doc.previousTradingDay)return false;
  if(doc.state==="VERIFIED_CLOSED_DAY")return seed.closed_dates.includes(session);
  const row=seed.sessions.find(r=>r.date===session);
  return !!row && row.open_at===doc.openAt && row.close_at===doc.closeAt;
}
export function readVerifiedKrDay(directory:string,session:string,now:number):KrDayProof|null{
 try{
  if(!RECURRING_APPROVAL_REF||!day(session)||kstDay(now)!==session)return null;
  const p=join(directory,session+".json");
  if(present(p+".conflict"))return null;
  const info=lstatSync(p);
  if(!info.isFile()||info.isSymbolicLink()||info.size>65536)return null;
  const raw=readFileSync(p);if(raw.length!==info.size)return null;
  const doc:unknown=JSON.parse(raw.toString("utf8"));
  if(!record(doc)||Object.keys(doc).length!==14||doc.schema!==1||doc.source!=="KR_TRADING_CALENDAR_V2"||doc.approvalRef!==RECURRING_APPROVAL_REF||doc.session!==session||
    !day(doc.previousTradingDay)||doc.previousTradingDay>=session||
    !["VERIFIED_TRADING_DAY","VERIFIED_CLOSED_DAY"].includes(String(doc.state))||!hex(doc.seedSha256)||!hex(doc.proofSha256)||
    doc.seedSha256!=="0000000000000000000000000000000000000000000000000000000000000000"||
    !Array.isArray(doc.evidence)||doc.evidence.length>16||doc.evidence.some(x=>!record(x)||Object.keys(x).length!==2||!day(x.date)||x.date>session||!hex(x.sha256)))return null;
  const {proofSha256,...rest}=doc;
  if(proofDigest(rest)!==proofSha256)return null;
  if(!doc.evidence.length&&!matchesInstalledSeed(doc,session))return null;
  const checkedAt=stamp(doc.checkedAt,session);
  if(!Number.isFinite(checkedAt)||checkedAt>now)return null;
  if(doc.state==="VERIFIED_CLOSED_DAY"){
   if([doc.openAt,doc.closeAt,doc.wsStartAt,doc.paperEndAt].some(x=>x!==null))return null;
   return {session,previousTradingDay:doc.previousTradingDay,state:doc.state,openAt:null,closeAt:null,wsStartAt:null,paperEndAt:null,proofSha256,checkedAt};
  }
  const openAt=stamp(doc.openAt,session),closeAt=stamp(doc.closeAt,session),wsStartAt=stamp(doc.wsStartAt,session),paperEndAt=stamp(doc.paperEndAt,session);
  if(session==="2027-01-04" && (doc.previousTradingDay!=="2026-12-30" ||
     openAt!==Date.parse(session+"T10:00:00+09:00")||closeAt!==Date.parse(session+"T15:30:00+09:00")))return null;
  if(session>="2026-12-31"&&session<="2027-01-03")return null;
  if(![openAt,closeAt,wsStartAt,paperEndAt].every(Number.isFinite)||wsStartAt!==openAt+60_000||paperEndAt!==closeAt-600_000||paperEndAt<=wsStartAt+160_000)return null;
  return {session,previousTradingDay:doc.previousTradingDay,state:"VERIFIED_TRADING_DAY",openAt,closeAt,wsStartAt,paperEndAt,proofSha256,checkedAt};
 }catch{return null;}
}
export function recurringEnabled(env:NodeJS.ProcessEnv=process.env){
 return PUBLIC_OPERATOR_ARMED&&Boolean(RECURRING_APPROVAL_REF)&&env.NODE_ENV==="production"&&env.COMPUTERNAME?.toUpperCase()==="UNCONFIGURED_OPERATOR"&&env.STOCK_MONITOR_RECURRING_KR_APPROVAL===RECURRING_APPROVAL_REF;
}
export function productionKrDay(now:number,session=kstDay(now)){
 if(!recurringEnabled()||session<="2026-12-28")return null;
 return readVerifiedKrDay(resolve(process.cwd(),"../data/toss-calendar/verified-KRX"),session,now);
}
export function inPaperWindow(proof:KrDayProof|null,at:number,session:string){
 return !!proof&&proof.session===session&&proof.state==="VERIFIED_TRADING_DAY"&&proof.wsStartAt!==null&&proof.paperEndAt!==null&&at>=proof.wsStartAt&&at<proof.paperEndAt;
}
export function inGrantWindow(proof:KrDayProof|null,at:number){
 return !!proof&&proof.state==="VERIFIED_TRADING_DAY"&&proof.openAt!==null&&at>=proof.openAt-3_600_000&&at<proof.openAt;
}
export function inInitialWindow(proof:KrDayProof|null,at:number){
 return !!proof&&proof.state==="VERIFIED_TRADING_DAY"&&proof.wsStartAt!==null&&at>=proof.wsStartAt&&at<proof.wsStartAt+160_000;
}
export function priorCleanClose(directory:string,prior:string):boolean{
 try{
  if(!day(prior))return false;
  const path=join(directory,"shadow-ws-events-"+prior+".jsonl");
  const info=lstatSync(path);
  if(!info.isFile()||info.isSymbolicLink()||info.size>1_048_576)return false;
  const raw=readFileSync(path,"utf8");if(!raw.endsWith("\n"))return false;
  let latest:string|null=null,owner=0,opened=false,closed=false,lastTime=-Infinity;
  for(const line of raw.trimEnd().split("\n")){
   if(!line||line.length>2048)return false;
   const event:unknown=JSON.parse(line);
   if(!record(event)||event.session!==prior||typeof event.attemptId!=="string"||typeof event.checkedAt!=="string")return false;
   const at=Date.parse(event.checkedAt);
   if(!Number.isFinite(at)||at<lastTime||kstDay(at)!==prior)return false;
   lastTime=at;
   if(event.stage==="reserved"){
    if(latest!==null||!event.attemptId||!Number.isSafeInteger(event.ownerPid)||Number(event.ownerPid)<=0)return false;
    latest=event.attemptId;owner=Number(event.ownerPid);continue;
   }
   if(event.attemptId!==latest||event.ownerPid!==owner)return false;
   if(event.stage==="open"){
    if(opened||closed||event.generation!==latest)return false;
    opened=true;
   }
   if(event.stage==="close"){
    if(!opened||closed||event.generation!==latest||event.verifiedClose!==true||event.opened!==true||
       event.ownerMatched===false||event.localSocketClosed===false||event.refused===true||
       typeof event.closeCode!=="number"||![1000,1001,1012].includes(event.closeCode))return false;
    closed=true;
   }
  }
  return !!latest&&opened&&closed;
 }catch{return false;}
}


// Permanent reservation consumes the normal initial budget before any constructor.
// No same-day refund, no 12/28 exceptional recovery reuse.
export function claimNormalInitial(directory:string,proof:KrDayProof|null,now:number,id:string,symbols:string[],pid=process.pid):string|null{
 if(!proof||proof.session<="2026-12-28"||!inInitialWindow(proof,now)||
   ["shadow-ws-unverified-close.hold","shadow-ws-attempt.active","shadow-ws-owner-"+proof.session+".json","shadow-ws-owner-"+proof.previousTradingDay+".json"]
    .some(n=>present(join(directory,n))))return "recurring_initial_not_armed";
 if(!priorCleanClose(directory,proof.previousTradingDay))return "prior_clean_close_missing";
 if(symbols.length!==6||new Set(symbols).size!==6||[...symbols].sort().join(",")!=="FIXTURE1,FIXTURE2,FIXTURE3,FIXTURE4,FIXTURE5,FIXTURE6")
   return "recurring_symbols_invalid";
 try{
  const policyPath=join(directory,"shadow-ws-owner-policy.json");
  const info=lstatSync(policyPath);
  if(!info.isFile()||info.isSymbolicLink()||info.size>32768)return "recurring_owner_or_window_invalid";
  const row:unknown=JSON.parse(readFileSync(policyPath,"utf8"));
  if(!record(row)||row.schemaVersion!==1||row.enabled!==true||row.session!==proof.session||row.host!=="UNCONFIGURED_OPERATOR"||row.owner!=="UNCONFIGURED_OPERATOR"||
    row.authority!=="operator-exclusive"||row.accountWideConfirmed!==false||row.existingConnections!==null||row.knownConflict!==false||row.operatorStop!==false)
    return "recurring_owner_or_window_invalid";
  const fd=openSync(join(directory,"shadow-ws-initial-"+proof.session+".used"),"wx",0o600);
  try{writeFileSync(fd,JSON.stringify({schema:1,session:proof.session,attemptId:id,pid,claimedAt:new Date(now).toISOString(),
    proofSha256:proof.proofSha256,previousTradingDay:proof.previousTradingDay,maxOpenAttempts:1,tokenGrant:false}));fsyncSync(fd);}
  finally{closeSync(fd);}
  return null;
 }catch{return "recurring_initial_spent_or_unavailable";}
}

// Cutover health/static proof is written by the verified local operator after the
// new owner responds; until then the recurring grant must not mint any token.
export function verifiedWebActivation(project:string,now:number):boolean{
 try{
  const build=readFileSync(join(project,"web",".next","BUILD_ID"),"ascii").trim();
  if(!/^[A-Za-z0-9_-]{8,64}$/.test(build))return false;
  const p=join(project,"data","toss-calendar","recurring-web-activation",build+".json");
  if(present(p+".conflict"))return false;
  const info=lstatSync(p);
  if(!info.isFile()||info.isSymbolicLink()||info.size>32768)return false;
  const raw=readFileSync(p);if(raw.length!==info.size)return false;
  const doc:unknown=JSON.parse(raw.toString("utf8"));
  if(!record(doc)||doc.schema!==1||doc.source!=="KR_RECURRING_WEB_ACTIVATION_V1"||doc.state!=="HEALTH_STATIC_VERIFIED"||
    doc.approvalRef!==RECURRING_APPROVAL_REF||doc.buildId!==build||!hex(doc.servedAssetSha256)||!hex(doc.receiptSha256)||
    !Number.isSafeInteger(doc.ownerPid)||Number(doc.ownerPid)<=4||typeof doc.checkedAt!=="string"||!doc.checkedAt.endsWith("+09:00"))return false;
  const checked=Date.parse(doc.checkedAt);
  if(!Number.isFinite(checked)||checked>now||kstDay(checked)<"2026-12-29")return false;
  const asset=join(project,"web",".next","static",build,"_buildManifest.js"),assetInfo=lstatSync(asset);
  if(!assetInfo.isFile()||assetInfo.isSymbolicLink()||assetInfo.size>4_194_304||
    createHash("sha256").update(readFileSync(asset)).digest("hex")!==doc.servedAssetSha256)return false;
  const {receiptSha256,...body}=doc;
  return receiptSha256===proofDigest(body);
 }catch{return false;}
}
export function productionWebActivated(now:number){return recurringEnabled()&&verifiedWebActivation(resolve(process.cwd(),".."),now);}

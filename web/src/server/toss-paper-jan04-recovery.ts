import "server-only";
import {createHash} from "node:crypto";
import {closeSync,fsyncSync,lstatSync,openSync,readFileSync,readdirSync,realpathSync,writeFileSync} from "node:fs";
import {join,resolve} from "node:path";
import {productionKrDay,proofDigest,verifiedWebActivation} from "./toss-recurring-kr-proof.ts";

// Deliberately unarmed. An independent operator must verify a NEW scoped decision before repinning a later build.
const APPROVAL_PIN="0000000000000000000000000000000000000000000000000000000000000000";
const PRIOR="0000000000000000000000000000000000000000000000000000000000000000";
const ATTEMPT="00000000-0000-0000-0000-000000000000";
// Exact actual historical owner records are retained; none is a clean-close claim.
const PRIOR_OWNERS:Record<string,string>={
  "shadow-ws-owner-2000-01-01.json":"0000000000000000000000000000000000000000000000000000000000000000",
  "shadow-ws-owner-2000-01-02.json":"0000000000000000000000000000000000000000000000000000000000000000".toLowerCase(),
  "shadow-ws-owner-2000-01-03.json":"0000000000000000000000000000000000000000000000000000000000000000"
};
const PRIOR_EVENTS="0000000000000000000000000000000000000000000000000000000000000000";
const DAY="2027-01-04", CODES="";
const start=Date.parse(DAY+"T10:01:00+09:00"),end=start+160_000;
const grantOpen=Date.parse(DAY+"T09:00:00+09:00"),grantEnd=Date.parse(DAY+"T10:00:00+09:00");
const hash=(bytes:Buffer|string)=>createHash("sha256").update(bytes).digest("hex");
const blocked="recurring_initial_not_armed", spent="recurring_initial_spent_or_unavailable";
function present(path:string){
  try{lstatSync(path);return true}catch(e){return (e as NodeJS.ErrnoException).code!=="ENOENT"}
}
function bytes(path:string){
  const s=lstatSync(path);
  if(!s.isFile()||s.isSymbolicLink()||s.size>65_536||realpathSync.native(path)!==path)throw Error("bad evidence path");
  const b=readFileSync(path);
  if(b.length!==s.size)throw Error("evidence changed");
  return b;
}
function object(b:Buffer):Record<string,unknown>{
  const v=JSON.parse(b.toString("utf8"));
  if(!v||typeof v!=="object"||Array.isArray(v))throw Error("bad evidence shape");
  return v;
}
function quietEnd(q:Record<string,unknown>,now:number):number {
  const stopped=q.stoppedAt, list=q.samples;
  const born=typeof q.processBornAt==="string"&&/(Z|[+-]\d\d:\d\d)$/.test(q.processBornAt)?Date.parse(q.processBornAt):NaN;
  if(q.identityVerified!==true||q.retired!==true||born!==Date.parse("2000-01-01T00:00:00.000+09:00")||
     typeof stopped!=="number"||!Number.isSafeInteger(stopped)||stopped<Date.parse(DAY+"T08:00:00+09:00")||stopped>=grantOpen||
     !Array.isArray(list)||list.length<19||list.length>400)return NaN;
  let wall=stopped,elapsed=0;
  for(const [i,r] of list.entries()){
    if(!r||r.priorAbsent!==true||r.portFree!==true||!Number.isSafeInteger(r.at)||!Number.isSafeInteger(r.elapsedMs)||
       (i===0?r.at<stopped||r.elapsedMs!==0:r.at<=wall||r.elapsedMs<=elapsed)||
       r.at-wall>10_000||r.elapsedMs-elapsed>10_000||Math.abs(r.at-list[0].at-r.elapsedMs)>3_000)return NaN;
    wall=r.at;elapsed=r.elapsedMs;
  }
  // The old owner must retire and remain port-free for >180s before
  // the new owner can activate, and before the recurring grant window.
  // Fresh local ownership is separately witnessed immediately before WS.
  return elapsed>=180_000&&wall-list[0].at>=180_000&&wall<grantOpen&&wall<=now&&now-wall<=7_200_000?wall:NaN;
}

// This function never moves a HOLD, creates a decision, contacts the broker or grants a token.
// Its single successful return is a constructor-time recheck of a durably consumed NORMAL daily slot.
export function reserveJan04(keys:string,id:string,symbols:string[],evidencePin:string):string|(()=>boolean){
  const user=process.env.USERPROFILE,project=resolve(process.cwd(),"..");
  if(/^0+$/.test(APPROVAL_PIN)||!user||process.pid===0||!/^[0-9a-f]{64}$/.test(evidencePin)||
     process.env.LOCALAPPDATA!==join(user,"AppData","Local")||keys!==join(user,"AppData","Local","StockMonitor","PaperRelay")||
     project!==join(user,"Codex","StockMonitor")||symbols.join(",")!==CODES||symbols.length!==6)return blocked;
  const path=(name:string)=>join(keys,name);
  const used=path("shadow-ws-initial-"+DAY+".used");
  let preflightPin:string|undefined;
  function validate(now:number,dispatch=false){
    if(now<start||now>=end||process.env.STOCK_MONITOR_JAN04_QUIET_SHA256!==evidencePin||
       ["shadow-ws-unverified-close.hold","shadow-ws-owner-2000-01-05.json","shadow-ws-initial-2000-01-05.used",
        "shadow-ws-events-2000-01-05.jsonl","shadow-ws-events-2027-01-04.jsonl.conflict"].some(n=>present(path(n)))||
       present(join(keys,"..","TossAuth","operator-grant-auth-rejected.json")))return false;
    const proof=productionKrDay(now,DAY);
    if(!proof||proof.previousTradingDay!=="2000-01-05"||proof.wsStartAt!==start||proof.state!=="VERIFIED_TRADING_DAY")return false;
    const original=path("shadow-ws-owner-2000-01-04.json"),retained=path("shadow-ws-20000104-retained.hold");
    // Preserve the exact three earlier dated owners actually observed on MING.
    // Their retention says nothing about the broker's current occupancy.
    for(const [name,digest] of Object.entries(PRIOR_OWNERS)){
      if(hash(bytes(path(name)))!==digest)return false;
    }
    if(hash(bytes(path("shadow-ws-events-2000-01-04.jsonl")))!==PRIOR_EVENTS||
       present(path("shadow-ws-terminal-"+ATTEMPT+".json")))return false;
    for(const name of readdirSync(keys)){
      if(!/^shadow-ws-owner-/i.test(name)||name==="shadow-ws-owner-policy.json"||
         /^shadow-ws-owner-before-\d{4}-\d\d-\d\d-[a-f0-9]{32}\.json$/.test(name))continue;
      if(name==="shadow-ws-owner-2000-01-04.json"||dispatch&&name==="shadow-ws-owner-"+DAY+".json")continue;
      if(Object.hasOwn(PRIOR_OWNERS,name)&&hash(bytes(path(name)))===PRIOR_OWNERS[name])continue;
      return false;
    }
    const a=lstatSync(original,{bigint:true}),b=lstatSync(retained,{bigint:true});
    if(!a.ino||a.ino!==b.ino||a.dev!==b.dev||hash(bytes(original))!==PRIOR||hash(bytes(retained))!==PRIOR)return false;
    const old=object(bytes(original));
    if(old.pid!==0||old.session!=="2000-01-04"||old.attemptId!==ATTEMPT||
       old.startedAt!=="2000-01-01T00:00:00.000Z"||old.claimedAt!==old.startedAt)return false;
    const raw=bytes(path("shadow-ws-quiet-20270104.json"));
    if(hash(raw)!==evidencePin)return false;
    const q=object(raw),quiet=quietEnd(q,now);
    if(q.kind!=="MING_WS_RETIREMENT_V1"||q.host!=="UNCONFIGURED_OPERATOR"||q.session!==DAY||q.decisionSha256!==APPROVAL_PIN||
       q.previousPid!==0||q.previousAttempt!==ATTEMPT||q.holdSha256!==PRIOR||q.ownerSha256!==PRIOR||
       q.previousClose!=="UNVERIFIED"||q.brokerConnections!==null||q.acceptPossibleEviction!==true||
       q.tokenGrant!==false||q.maxOpens!==1||q.calendarSha256!==proof.proofSha256||!Number.isFinite(quiet))return false;
    if(!verifiedWebActivation(project,now))return false;
    const build=bytes(join(project,"web",".next","BUILD_ID")).toString("ascii").trim();
    if(!/^[A-Za-z0-9_-]{8,64}$/.test(build)||q.buildId!==build)return false;
    const {receiptSha256,...activation}=object(bytes(join(project,"data","toss-calendar","recurring-web-activation",build+".json")));
    const activated=Date.parse(String(activation.checkedAt));
    if(activation.ownerPid!==process.pid||activation.buildId!==build||proofDigest(activation)!==receiptSha256||
       !(quiet<=performance.timeOrigin&&performance.timeOrigin<=activated&&activated<grantOpen&&activated<=now))return false;
    // The new owner naturally obtained this day's one shared grant in the
    // already-approved window. No grant function is called from this path.
    const auth=join(keys,"..","TossAuth");
    const dayBytes=bytes(join(auth,"operator-grant-day-"+DAY+".json"));
    const ownerBytes=bytes(join(auth,"operator-grant-owner.json"));
    const grant=object(dayBytes),tokenOwner=object(ownerBytes);
    const expectedApprovalHash=hash(hash("recurring-kr-grant-v1|"+DAY+"|"+proof.proofSha256));
    if(grant.schema!==1||grant.session!==DAY||grant.ownerPid!==process.pid||
       grant.approvalHash!==expectedApprovalHash||typeof grant.instanceId!=="string"||
       !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(grant.instanceId)||
       !Number.isSafeInteger(grant.startedAt)||Number(grant.startedAt)<grantOpen||Number(grant.startedAt)>=grantEnd||
       tokenOwner.schema!==1||tokenOwner.state!=="ISSUED"||tokenOwner.ownerPid!==process.pid||
       tokenOwner.approvalHash!==grant.approvalHash||tokenOwner.instanceId!==grant.instanceId||
       tokenOwner.startedAt!==grant.startedAt||!Number.isSafeInteger(tokenOwner.expiresAt)||Number(tokenOwner.expiresAt)<=now+30_000)return false;
    const attemptRecord=object(bytes(join(auth,"operator-grant-attempt-"+expectedApprovalHash+".json")));
    if(attemptRecord.schema!==1||attemptRecord.approvalHash!==grant.approvalHash||attemptRecord.instanceId!==grant.instanceId||
       attemptRecord.ownerPid!==process.pid||attemptRecord.startedAt!==grant.startedAt)return false;

    // Independent, fresh LOCAL ownership witness after the new process is
    // activated. It is not a replay of the earlier port-free samples, never a
    // broker close proof, and it cannot be modified after reservation.
    const freshRaw=bytes(path("shadow-ws-preflight-20270104.json"));
    const {receiptSha256:freshDigest,...fresh}=object(freshRaw);
    const freshPin=hash(freshRaw), age=now-Number(fresh.checkedAt);
    if(freshDigest!==proofDigest(fresh)||fresh.schema!==1||fresh.kind!=="MING_WS_PREFLIGHT_V1"||
       fresh.host!=="UNCONFIGURED_OPERATOR"||fresh.session!==DAY||fresh.decisionSha256!==APPROVAL_PIN||
       !Number.isSafeInteger(fresh.checkedAt)||Number(fresh.checkedAt)<start-30_000||age<0||age>30_000||
       fresh.previousPid!==0||fresh.previousClose!=="UNVERIFIED"||fresh.brokerConnections!==null||
       fresh.tokenGrant!==false||fresh.maxOpens!==1||fresh.oldProcessAbsent!==true||fresh.oldOwnerTcpCount!==0||
       fresh.newOwnerPid!==process.pid||fresh.newOwnerIdentityVerified!==true||
       fresh.loopbackListenerCount!==1||fresh.otherListenerCount!==0||
       fresh.noActiveAttempt!==true||fresh.noCurrentOwner!==true||fresh.noCurrentUsed!==true||fresh.noCurrentEvents!==true||
       fresh.subscriptions!==0||fresh.generationAbsent!==true||fresh.holdSha256!==PRIOR||fresh.ownerSha256!==PRIOR||
       fresh.retirementEvidenceSha256!==evidencePin||fresh.calendarSha256!==proof.proofSha256||
       fresh.activationReceiptSha256!==receiptSha256||fresh.grantDaySha256!==hash(dayBytes)||fresh.grantOwnerSha256!==hash(ownerBytes)||
       (dispatch&&preflightPin!==freshPin))return false;
    if(!dispatch)preflightPin=freshPin;
    const policy=object(bytes(path("shadow-ws-owner-policy.json")));
    const list=object(bytes(path("shadow-watchlist.json")));
    if(policy.schemaVersion!==1||policy.session!==DAY||policy.enabled!==true||policy.host!=="UNCONFIGURED_OPERATOR"||policy.owner!=="UNCONFIGURED_OPERATOR"||
       policy.authority!=="operator-exclusive"||policy.operatorStop!==false||policy.knownConflict!==false||
       policy.accountWideConfirmed!==false||policy.existingConnections!==null||
       Object.keys(list).sort().join(",")!=="enabled,session,symbols"||list.enabled!==true||list.session!==DAY||
       JSON.stringify(list.symbols)!==JSON.stringify(symbols))return false;
    if(present(path("shadow-ws-slot.json"))){
      const slot=object(bytes(path("shadow-ws-slot.json")));
      if(typeof slot.session!=="string"||!/^\d{4}-\d\d-\d\d$/.test(slot.session)||slot.session>=DAY||
         slot.knownConflict===true||slot.operatorStop===true||
         (slot.existingConnections!=null && slot.existingConnections!==0))return false;
    }
    return true;
  }
  try{
    const now=Date.now();
    if(!validate(now)||present(path("shadow-ws-attempt.active"))||present(path("shadow-ws-owner-"+DAY+".json"))||
       present(path("shadow-ws-events-"+DAY+".jsonl"))||Date.now()>=end)return blocked;
    const raw=JSON.stringify({schema:1,kind:"JAN04_RECOVERY",session:DAY,attemptId:id,pid:process.pid,
      claimedAt:new Date(now).toISOString(),previousClose:"UNVERIFIED",brokerConnections:null,evidencePin,preflightPin,
      previousAttempt:ATTEMPT,maxOpenAttempts:1,tokenGrant:false});
    const fd=openSync(used,"wx",0o600);
    try{writeFileSync(fd,raw);fsyncSync(fd)}finally{closeSync(fd)}
    let invoked=false;
    return ()=>{
      if(invoked)return false;
      invoked=true;
      try{return Date.now()>=now&&bytes(used).equals(Buffer.from(raw))&&validate(Date.now(),true)&&Date.now()<end}
      catch{return false}
    };
  }catch(error){return (error as NodeJS.ErrnoException).code==="EEXIST"?spent:blocked}
}

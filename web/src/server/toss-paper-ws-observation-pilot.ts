import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { openSync, closeSync, fsyncSync, writeFileSync, readFileSync, lstatSync, existsSync } from "node:fs";
import { join } from "node:path";
import type WebSocket from "ws";
import type { TossOpenApiClient } from "./toss-openapi.ts";
import { activeObservationWatchlist, replaceJson } from "./toss-paper-publisher.ts";
import { parseWsPaperBook } from "./toss-paper-ws.ts";

const SESSION="2026-12-24", WINDOW_START=Date.parse(SESSION+"T12:35:00+09:00"), WINDOW_END=Date.parse(SESSION+"T12:37:40+09:00");
const CODES: readonly string[] = []; // No approved public watchlist.
const PREFIX="orderbook:kr:", NAME="shadow-ws-diagnostic-20261224", HOLD="shadow-ws-unverified-close.hold", OWNER="shadow-ws-owner-2026-12-23.json";
const HOLD_PIN="0000000000000000000000000000000000000000000000000000000000000000", OWNER_PIN="0000000000000000000000000000000000000000000000000000000000000000";
const once=Symbol.for("kr-report.ws-observation-diagnostic-20261224");
const state=globalThis as typeof globalThis&{[once]?:boolean};
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const digest=(v:Buffer|string)=>createHash("sha256").update(v).digest("hex");
const stamp=(v:unknown)=>typeof v==="string"?Date.parse(v):NaN;
const hex=(v:unknown):v is string=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const own=(d:string,n:string)=>join(d,n);
function bytes(directory:string,name:string,maximum=4096):Buffer{
 const p=own(directory,name),s=lstatSync(p);if(!s.isFile()||s.isSymbolicLink()||s.size>maximum)throw Error("BAD_EVIDENCE");const b=readFileSync(p);if(b.length!==s.size)throw Error("EVIDENCE_RACE");return b;
}
function pinned(directory:string,name:string,hash:string){const data=bytes(directory,name);if(digest(data)!==hash)throw Error("PIN_DRIFT");const x=JSON.parse(data.toString("utf8"));if(!record(x))throw Error("EVIDENCE_SCHEMA");return x;}
export type PilotDeps={now:()=>number;symbols:string[];session:string;deadline:number;existing:()=>Promise<boolean>;authorized:()=>Promise<boolean>;reserve:()=>Promise<boolean>;open:()=>Promise<WebSocket|null>};
type Proof={symbol:string;sourceAt:string;receivedAt:string;ageMs:number;bid:number;ask:number};
type Result={state:string;session:string;observationOnly:true;usableForFill:false;fillEligible:false;grantInvoked:false;attemptClaimed:boolean;openInvoked:boolean;openedAt:string|null;pilotAckAt:string|null;fullAckAt:string|null;pilotQuote:Proof|null;quotes:Proof[];valid:number;closeRequested:boolean;closeCode:number|null;closeVerified:boolean;http:number|null;terminalAt:string};
export async function runWsObservationPilot(d:PilotDeps):Promise<Result>{
 const result:Result={state:"PILOT_NOT_AUTHORIZED",session:d.session,observationOnly:true,usableForFill:false,fillEligible:false,grantInvoked:false,attemptClaimed:false,openInvoked:false,openedAt:null,pilotAckAt:null,fullAckAt:null,pilotQuote:null,quotes:[],valid:0,closeRequested:false,closeCode:null,closeVerified:false,http:null,terminalAt:new Date(d.now()).toISOString()};
 const finish=(reason:string)=>{result.state=reason;result.terminalAt=new Date(d.now()).toISOString();return result;};
 if(d.session!==SESSION||d.symbols.join()!==CODES.join()||d.now()>=d.deadline||!await d.authorized())return finish("PILOT_NOT_AUTHORIZED");
 if(!await d.existing())return finish("EXISTING_SESSION_UNAVAILABLE");
 if(d.now()>=d.deadline||!await d.authorized())return finish("PILOT_NOT_AUTHORIZED");
 if(!await d.reserve())return finish("PILOT_ALREADY_CLAIMED");result.attemptClaimed=true;
 if(d.now()>=d.deadline||!await d.authorized())return finish("PILOT_AUTHORIZATION_CHANGED_AFTER_CLAIM");
 let socket:WebSocket|null;result.openInvoked=true;try{socket=await d.open();}catch{return finish("SOCKET_OPEN_FAILED_UNCERTAIN");}if(!socket)return finish("SOCKET_OPEN_UNAVAILABLE_NO_REPLAY");
 return new Promise<Result>(resolve=>{
  let done=false,ending=false,phase:"CONNECT"|"PILOT_ACK"|"PILOT_QUOTE"|"FULL_ACK"|"FULL_QUOTES"="CONNECT";
  let wanted=new Set<string>(),acked=new Set<string>(),requestId="",openedAt=0,ackAt=0,timer:ReturnType<typeof setTimeout>|undefined,closeTimer:ReturnType<typeof setTimeout>|undefined;
  const proof=(q:NonNullable<ReturnType<typeof parseWsPaperBook>>,at:number):Proof=>({symbol:q.symbol,sourceAt:q.timestamp,receivedAt:new Date(at).toISOString(),ageMs:at-Date.parse(q.timestamp),bid:q.bid,ask:q.ask});
  const complete=(reason:string)=>{if(done)return;done=true;if(timer)clearTimeout(timer);if(closeTimer)clearTimeout(closeTimer);resolve(finish(reason));};
  const end=(reason:string)=>{if(ending||done)return;ending=true;result.state=reason;if(timer)clearTimeout(timer);result.closeRequested=true;
   closeTimer=setTimeout(()=>{try{socket!.terminate();}catch{}complete(reason);},5_000);
   try{if(socket!.readyState===1)socket!.close(1000);else socket!.terminate();}catch{complete(reason);}};
  const deadline=()=>{if(timer)clearTimeout(timer);timer=setTimeout(()=>end("PILOT_DEADLINE"),Math.max(1,d.deadline-d.now()));};
  const declare=(codes:string[],stage:"PILOT_ACK"|"FULL_ACK")=>{if(ending||done||d.now()>=d.deadline){end("PILOT_DEADLINE");return;}phase=stage;wanted=new Set(codes.map(s=>PREFIX+s));acked=new Set();requestId="diagnostic-"+randomUUID();
   try{socket!.send(JSON.stringify([{id:requestId},{type:"orderbook:kr",codes}]));}catch{end("SUBSCRIPTION_SEND_UNCERTAIN");}};
  socket!.on("error",()=>end("SOCKET_ERROR_UNCERTAIN"));
  socket!.on("unexpected-response",(_req,response)=>{result.http=response.statusCode??null;response.destroy();end("HANDSHAKE_REJECTED");});
  socket!.on("close",code=>{result.closeCode=code;result.closeVerified=openedAt>0&&[1000,1001,1012].includes(code);complete(ending?result.state:"SOCKET_CLOSED_BEFORE_COMPLETE");});
  socket!.on("open",()=>{if(ending||done)return;openedAt=d.now();result.openedAt=new Date(openedAt).toISOString();declare([d.symbols[0]],"PILOT_ACK");});
  socket!.on("message",(raw,isBinary)=>{if(done||ending||isBinary)return;const at=d.now();if(at>=d.deadline){end("PILOT_DEADLINE");return;}
   let frame:unknown;try{const b=Array.isArray(raw)?Buffer.concat(raw):Buffer.from(raw as ArrayBuffer);if(b.length>64*1024)return;frame=JSON.parse(b.toString("utf8"));}catch{return;}
   if(!record(frame))return;
   if(frame.type==="error"&&record(frame.error)){end(frame.error.code==="auth-revoked"?"AUTH_REVOKED":"SUBSCRIPTION_BLOCKED");return;}
   if(frame.type==="subscriptions"&&(phase==="PILOT_ACK"||phase==="FULL_ACK")&&frame.id===requestId){
    if(!Array.isArray(frame.subscribed)||!Array.isArray(frame.rejected)||frame.rejected.length||frame.subscribed.length!==wanted.size||new Set(frame.subscribed).size!==wanted.size||frame.subscribed.some(x=>typeof x!=="string"||!wanted.has(x))){end("ACK_CONTRACT_REJECTED");return;}
    acked=new Set(frame.subscribed as string[]);ackAt=at;if(phase==="PILOT_ACK"){result.pilotAckAt=new Date(at).toISOString();phase="PILOT_QUOTE";}else{result.fullAckAt=new Date(at).toISOString();phase="FULL_QUOTES";}return;
   }
   if(phase!=="PILOT_QUOTE"&&phase!=="FULL_QUOTES")return;const q=parseWsPaperBook(frame,acked,at,d.session);if(!q||Date.parse(q.timestamp)<=ackAt||Date.parse(q.timestamp)<=openedAt)return;
   const item=proof(q,at);
   if(phase==="PILOT_QUOTE"){if(q.symbol!==d.symbols[0])return;result.pilotQuote=item;declare(d.symbols,"FULL_ACK");return;}
   if(!d.symbols.includes(q.symbol)||result.quotes.some(x=>x.symbol===q.symbol))return;result.quotes.push(item);result.valid=result.quotes.length;if(result.valid===d.symbols.length)end("OBSERVATION_COMPLETE");
  });deadline();
 });
}
export function startWsObservationDiagnostic(client:TossOpenApiClient,keys:string){
 if(!CODES.length||state[once]||process.env.COMPUTERNAME!=="UNCONFIGURED_OPERATOR"||process.env.NODE_ENV!=="production"||client.config.explicitGrantOnly!==true||keys!==join(process.env.LOCALAPPDATA??"","StockMonitor","PaperRelay"))return;
 const pin=process.env.STOCK_MONITOR_WS_DIAGNOSTIC_APPROVAL_SHA256;if(!hex(pin))return;
 state[once]=true;let busy=false,finished=false;const used=own(keys,NAME+".used");
 const gate=async()=>{try{
  const now=Date.now();if(now<WINDOW_START||now>=WINDOW_END||existsSync(own(keys,"shadow-ws-attempt.active"))||existsSync(own(keys,"shadow-ws-owner-2026-12-24.json"))||existsSync(own(keys,"shadow-ws-recovery-20261224.used"))||existsSync(own(keys,"shadow-ws-recovery-20261228.used")))return false;
  const d=pinned(keys,NAME+".json",pin);if(d.schema!==1||d.session!==SESSION||d.scope!=="WS_OBSERVATION_DIAGNOSTIC_ONLY"||d.acceptPossibleEviction!==true||d.maxOpenAttempts!==1||d.grantInvoked!==false||d.holdSha256!==HOLD_PIN||d.ownerSha256!==OWNER_PIN||!hex(d.watchSha256)||!hex(d.policySha256)||!hex(d.slotSha256)||!hex(d.publisherStatusSha256)||!hex(d.approvalRefSha256)||!hex(d.armNonceSha256)||!Array.isArray(d.symbols)||d.symbols.join()!==CODES.join())return false;
  const stopped=stamp(d.localSenderStoppedAt),quiet=stamp(d.quietCheckedAt);if(!Number.isFinite(stopped)||!Number.isFinite(quiet)||quiet-stopped<180_000||quiet>now||now-quiet>30*60_000)return false;
  const arm=JSON.parse(bytes(keys,NAME+".arm").toString("utf8"));if(!record(arm)||arm.pid!==process.pid||arm.decisionSha256!==pin||!hex(arm.nonce)||digest(arm.nonce)!==d.armNonceSha256||!["EXISTING_SESSION","ONE_ROUTE_FRESH_NATURAL"].includes(String(arm.grantEvidence))||stamp(arm.armedAt)<quiet||stamp(arm.armedAt)>now||!Number.isFinite(stamp(arm.armedAt)))return false;
  pinned(keys,HOLD,HOLD_PIN);pinned(keys,OWNER,OWNER_PIN);pinned(keys,"shadow-ws-20261223-retained.hold",HOLD_PIN);
  const watch=pinned(keys,"shadow-watchlist.json",d.watchSha256);if(!activeObservationWatchlist(watch,now))return false;
  const policy=pinned(keys,"shadow-ws-owner-policy.json",d.policySha256);if(policy.enabled!==true||policy.owner!=="UNCONFIGURED_OPERATOR"||policy.operatorStop!==false||policy.knownConflict!==false)return false;
  const slot=pinned(keys,"shadow-ws-slot.json",d.slotSha256);if(slot.session===SESSION&&typeof slot.existingConnections==="number"&&slot.existingConnections>=2)return false;
  const prior=pinned(keys,"shadow-publisher-status.json",d.publisherStatusSha256);if(prior.session===SESSION&&["daily_block","auth_revoked","persisted_day_block","subscription_blocked","no_approved_topics","operator_stop"].includes(String(prior.reason)))return false;
  const s=JSON.parse(bytes(keys,"shadow-ws-status.json").toString("utf8"));if(!record(s)||s.session!==SESSION||s.pid!==process.pid||s.reason!=="unverified_socket_close_hold"||s.subscriptions!==0||s.generation!==null||s.lastPublishedAt!==null||now-stamp(s.checkedAt)<0||now-stamp(s.checkedAt)>15_000)return false;
  try{process.kill(18468,0);return false;}catch(e){if((e as NodeJS.ErrnoException).code!=="ESRCH")return false;}
  return true;
 }catch{return false;}};
 const reserve=async()=>{let fd:number;try{fd=openSync(used,"wx",0o600);}catch{return false;}try{writeFileSync(fd,JSON.stringify({scope:"WS_OBSERVATION_ONLY",session:SESSION,at:new Date().toISOString(),pid:process.pid,decisionSha256:pin,usableForFill:false}));fsyncSync(fd);}finally{closeSync(fd);}return true;};
 const loop=async()=>{if(busy||finished||Date.now()<WINDOW_START)return;if(Date.now()>=WINDOW_END){finished=true;clearInterval(timer);return;}if(existsSync(used)){finished=true;clearInterval(timer);return;}busy=true;
  try{const result=await runWsObservationPilot({now:Date.now,symbols:[...CODES],session:SESSION,deadline:Math.min(WINDOW_END,Date.now()+90_000),authorized:gate,existing:()=>client.hasExistingToken(),reserve,open:()=>client.openPaperOrderbookSocket()});if(result.attemptClaimed||result.state==="PILOT_ALREADY_CLAIMED"){finished=true;clearInterval(timer);if(result.state==="AUTH_REVOKED")client.rejectOperatorSession();await replaceJson(keys,NAME+"-terminal",{...result,pid:process.pid,decisionSha256:pin});}}
  catch{if(existsSync(used)){finished=true;clearInterval(timer);}}
  finally{busy=false;}};
 const timer=setInterval(()=>{void loop();},1000);timer.unref();
}
import type { PaperOrderbookQuote, PaperOrderbookRejectReason } from "./toss-openapi.ts";

export const safeCode=(v:unknown)=>typeof v==='string'&&[
 "ERR_MODULE_NOT_FOUND","MODULE_NOT_FOUND","ECONNREFUSED","ECONNRESET","ETIMEDOUT","ENOTFOUND","EAI_AGAIN","ERR_TLS_CERT_ALTNAME_INVALID","UNABLE_TO_VERIFY_LEAF_SIGNATURE","WS_ERR_UNEXPECTED_RSV_1"
].includes(v)?v:null;
export function socketEvidence(stage:"import"|"constructor"|"transport", e:unknown){
 const x=e instanceof Error?e as Error&{code?:unknown}:null;
 return {stage,errorClass:x instanceof TypeError?"TypeError":x instanceof RangeError?"RangeError":x?"Error":null,errorCode:safeCode(x?.code),networkDefinitelyUnstarted:stage==="import"};
}
export function retryEvidence(x:ReturnType<typeof socketEvidence>,a:{used:number,ownerCount:number,watchVerified:boolean,newInventory:boolean}){
 return x.stage==="import"&&x.networkDefinitelyUnstarted&&a.used===0&&a.ownerCount===1&&a.watchVerified&&a.newInventory;
}
export async function observeRest(watch:string[], read:(s:string, report:(state:string,http:number|null,reason?:PaperOrderbookRejectReason)=>void)=>Promise<PaperOrderbookQuote|null>,clock:()=>number, permitted:()=>boolean=()=>true){
 if(watch.length!==6||new Set(watch).size!==6||watch.some(x=>!/^[A-Z0-9]{6}$/.test(x)))throw Error("WATCH_INVALID");
 const data=[]; let interrupted=false;
 for(const symbol of watch){
  if(!permitted()){interrupted=true;break;}
  let http:number|null=null;let state="NO_RESPONSE";
  let rejectReason:PaperOrderbookRejectReason|undefined;
  try{
   const q=await read(symbol,(s,h,reason)=>{
    http=h;
    state=["provider_response","existing_session_unavailable","provider_contract_rejected","provider_timestamp_rejected","provider_book_rejected","provider_book_validated","live_disabled","request_not_started"].includes(s)?s:"OTHER";
    if(s==="provider_book_rejected"&&["BID_INVALID","ASK_INVALID","BOTH_INVALID","CROSSED_OR_LOCKED"].includes(reason??""))rejectReason=reason;
   });
   if(!permitted()){data.push({symbol,sourceAt:null,state:String(state)==="request_not_started"?"REQUEST_NOT_STARTED_AFTER_WS_TRANSITION":"IN_FLIGHT_AFTER_WS_TRANSITION",http});interrupted=true;break;}
   const matchingSymbol=q?.symbol===symbol;
   const matchingMarket=q?.market==="TOSS_KR_INTEGRATED";
   const sourceAt=matchingSymbol&&matchingMarket&&typeof q?.timestamp==="string"?q.timestamp:null;
   const providerTime=sourceAt?Date.parse(sourceAt):NaN;
   const age=Number.isFinite(providerTime)?clock()-providerTime:NaN;
   const valid=q!==null&&age>=0&&age<=4000&&[q.bid,q.ask,q.bidSize,q.askSize].every(v=>Number.isSafeInteger(v)&&v>0)&&q.bid<q.ask;
   if(!valid&&state==="provider_book_validated"){
    state=!matchingSymbol?"POST_VALIDATION_SYMBOL_MISMATCH":
     !matchingMarket?"POST_VALIDATION_MARKET_MISMATCH":
     !Number.isFinite(providerTime)?"POST_VALIDATION_TIMESTAMP_INVALID":
     age<0?"POST_VALIDATION_TIMESTAMP_FUTURE":
     age>4000?"POST_VALIDATION_TTL_EXPIRED":"POST_VALIDATION_QUOTE_INVALID";
   }
   data.push({symbol,sourceAt:valid?sourceAt:null,state:valid?"OBSERVATION":state,http,
    ...(state==="provider_book_rejected"&&rejectReason?{reason:rejectReason}:{}),
    ...(valid?{bid:q.bid,ask:q.ask,bidSize:q.bidSize,askSize:q.askSize}:{})});
  }catch{if(!permitted()){data.push({symbol,sourceAt:null,state:"IN_FLIGHT_AFTER_WS_TRANSITION",http});interrupted=true;break;}data.push({symbol,sourceAt:null,state:"READ_FAILED",http})}
  if(http===401||http===403||http===429||state==="existing_session_unavailable")break;
 }
 return {source:"TOSS_REST_KRW_ORDERBOOK",scope:"KRW_PROVIDER_MARKET_SCOPE_UNVERIFIED",depth:"BEST_ONLY",fillEligible:false,grantInvoked:false,interrupted,rows:data};
}

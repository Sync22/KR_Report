import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
type Obj=Record<string,unknown>;
const obj=(v:unknown):v is Obj=>!!v&&typeof v==="object"&&!Array.isArray(v);
const day=(v:unknown):v is string=>typeof v==="string"&&/^\d{4}-\d\d-\d\d$/.test(v)&&Number.isFinite(Date.parse(v+"T00:00:00Z"))&&new Date(v+"T00:00:00Z").toISOString().slice(0,10)===v;
const keys=["preMarket","regularMarket","afterMarket"] as const;
function validate(requestedDate:string,result:unknown){
  if(!day(requestedDate)||!obj(result))throw new Error("CALENDAR_DATE_INVALID");
  const prev=result.previousBusinessDay, today=result.today, next=result.nextBusinessDay;
  if(!obj(prev)||!obj(today)||!obj(next)||!day(prev.date)||!day(today.date)||!day(next.date)||today.date!==requestedDate||prev.date>=requestedDate||next.date<=requestedDate)
    throw new Error("CALENDAR_DATE_ORDER_INVALID");
  for(const item of [prev,today,next]){
    const hours=item.integrated;
    if(hours===null&&item===today)continue;
    if(!obj(hours)||!keys.every(key=>Object.hasOwn(hours,key)))throw new Error("CALENDAR_SESSION_INVALID");
    if(!obj(hours.regularMarket))throw new Error("CALENDAR_REGULAR_MARKET_INVALID");
    let end=0;
    for(const key of keys){
      const value=hours[key];
      if(value===null)continue;
      if(!obj(value))throw new Error("CALENDAR_SESSION_INVALID");
      const stamp=(v:unknown)=>{
        if(typeof v!=="string"||!v.startsWith(item.date+"T")||!v.endsWith("+09:00")||!Number.isFinite(Date.parse(v)))throw new Error("CALENDAR_KST_INVALID");
        return Date.parse(v);
      };
      const start=stamp(value.startTime), stop=stamp(value.endTime);
      if(start>=stop||start<end)throw new Error("CALENDAR_INTERVAL_INVALID");
      for(const flag of ["singlePriceAuctionStartTime","singlePriceAuctionEndTime"]){
        if(value[flag]!=null){const at=stamp(value[flag]);if(at<start||at>stop)throw new Error("CALENDAR_AUCTION_INVALID");}
      }
      end=stop;
    }
  }
}
function canonical(value:unknown):string{
  if(Array.isArray(value))return "["+value.map(canonical).join(",")+"]";
  if(obj(value))return "{"+Object.keys(value).sort().map(k=>JSON.stringify(k)+":"+canonical(value[k])).join(",")+"}";
  return JSON.stringify(value);
}
function sha(value:unknown){return createHash("sha256").update(canonical(value),"utf8").digest("hex");}
function immutable(path:string,text:string){
  const temp=path+"."+randomUUID()+".tmp";
  try{
    const fd=openSync(temp,"wx");
    try{writeFileSync(fd,text,"utf8");fsyncSync(fd);}finally{closeSync(fd);}
    try{linkSync(temp,path);return true;}
    catch(error){if(!obj(error)||error.code!=="EEXIST")throw error;return false;}
  }finally{try{unlinkSync(temp);}catch{/* no temp */}}
}
export function persistKrCalendarReceipt(dir:string,requestedDate:string,fetchedAt:string,result:unknown):"SAVED"|"VERIFIED_EXISTING"|"CONFLICT"{
  validate(requestedDate,result);
  if(!Number.isFinite(Date.parse(fetchedAt)))throw new Error("CALENDAR_FETCH_TIME_INVALID");
  const record={schema:1,source:"TOSS_KR_MARKET_CALENDAR",apiVersion:"1.2.32",requestedDate,fetchedAt,result,resultSha256:sha(result)};
  mkdirSync(dir,{recursive:true});
  const path=join(dir,requestedDate+".json");
  const marker=path+".conflict";
  if(immutable(path,JSON.stringify(record)+"\n"))return "SAVED";
  try{
    const info=lstatSync(path);
    if(!info.isFile()||info.isSymbolicLink()||info.size>131072)throw new Error("unsafe existing file");
    const existing:unknown=JSON.parse(readFileSync(path,"utf8"));
    if(!obj(existing)||existing.schema!==1||existing.source!==record.source||existing.apiVersion!==record.apiVersion||existing.requestedDate!==requestedDate||existing.resultSha256!==sha(existing.result)||existing.resultSha256!==record.resultSha256)throw new Error("conflict");
    validate(requestedDate,existing.result);
    try{lstatSync(marker);return "CONFLICT";}catch(error){if(!obj(error)||error.code!=="ENOENT")throw error;}
    return "VERIFIED_EXISTING";
  }catch{
    immutable(marker,JSON.stringify({schema:1,requestedDate,fetchedAt,newResultSha256:record.resultSha256,reason:"CALENDAR_RECEIPT_CONFLICT"})+"\n");
    return "CONFLICT";
  }
}

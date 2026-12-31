import "server-only";
import {readFileSync,realpathSync} from "node:fs";
import {resolve} from "node:path";
import {isBusinessDate} from "../domain/daily.ts";
import {isV2PublishedObservation,publishedConfig} from "./v2-chart-replay.ts";
export type StoredMinuteBar={time:string;open:number;high:number;low:number;close:number;volume:number|null};
export type StoredMinuteObservation={session:string;symbol:string;observedAt:string;source:"TOSS_OPENAPI_1M";usableForFill:false;manifestSession:string;bars:StoredMinuteBar[];gaps:number};
const day=(ms:number)=>new Date(ms+9*3600000).toISOString().slice(0,10);
const kst=(ms:number)=>new Date(ms+9*3600000).toISOString().slice(0,19)+"+09:00";
const numeric=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0;
export function readStoredMinute(root:string,date:string,code:string,now=Date.now()):StoredMinuteObservation|null{
 try{
  if(!isBusinessDate(date)||date>day(now)||!/^\d{6}$/.test(code))return null;
  const dir=resolve(root,date),file=resolve(dir,code+".json");
  if(realpathSync(root)!==root||realpathSync(dir)!==dir||realpathSync(file)!==file)return null;
  const bytes=readFileSync(file);if(bytes.length>262144)return null;
  const j=JSON.parse(bytes.toString("utf8")),at=Date.parse(j.observedAt);
  if(j.kind!=="paper-minute-observation"||j.session!==date||j.symbol!==code||j.source!=="TOSS_OPENAPI_1M"||j.usableForFill!==false||typeof j.manifestSession!=="string"||!isBusinessDate(j.manifestSession)||j.manifestSession>date||typeof j.observedAt!=="string"||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(j.observedAt)||!Number.isFinite(at)||at>now||day(at)!==date||!Array.isArray(j.bars)||!j.bars.length||j.bars.length>1000)return null;
  const bars:StoredMinuteBar[]=[];let prev=0,gaps=0;
  for(const b of j.bars){
   if(typeof b.time!=="string"||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(?:\.000)?Z$/.test(b.time))return null;
   const t=Date.parse(b.time);
   if(!Number.isFinite(t)||day(t)!==date||t>at||t<=prev||![b.open,b.high,b.low,b.close].every(numeric)||Math.min(b.open,b.high,b.low,b.close)<=0||b.low>Math.min(b.open,b.close)||b.high<Math.max(b.open,b.close)||b.high<b.low||(b.volume!==null&&!numeric(b.volume)))return null;
   if(prev)gaps+=Math.max(0,(t-prev)/60000-1);
   prev=t;bars.push({time:kst(t),open:b.open,high:b.high,low:b.low,close:b.close,volume:b.volume});
  }
  return {session:date,symbol:code,observedAt:kst(at),source:"TOSS_OPENAPI_1M",usableForFill:false,manifestSession:j.manifestSession,bars,gaps};
 }catch{return null;}
}
export function getStoredMinute(date:string,code:string,host:string|null,forwarded:string|null){
 if(!isV2PublishedObservation(host,forwarded))return null;
 const root=publishedConfig(process.env)?.minuteRoot;
 return root?readStoredMinute(root,date,code):null;
}

import "server-only";
import {readFileSync,realpathSync} from "node:fs";
import {resolve} from "node:path";
import {createHash} from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isBusinessDate } from "../domain/daily.ts";
import { buildChartLabAnalysis } from "../domain/chart-lab/analysis.ts";
import type { ChartExplorerBar } from "../domain/chart-explorer.ts";
import type { V2StoredReplay } from "../domain/v2-chart-replay.ts";
import { withReadOnlyDatabase } from "./sqlite.ts";

export function isV2LocalReplay(host:string|null,forwardedHost:string|null,env:Record<string,string|undefined>=process.env):boolean {
 const local=env.STOCK_MONITOR_V2_LOCAL_PREVIEW_HOST,machine=env.STOCK_MONITOR_V2_LOCAL_PREVIEW_MACHINE;
 return !!local&&/^(?:127\.0\.0\.1|localhost):[0-9]{4,5}$/.test(local)&&!!machine&&env.COMPUTERNAME===machine&&env.STOCK_MONITOR_V2_LOCAL_REPLAY==="1"&&(!forwardedHost||forwardedHost===host)&&host===local;
}
// Durable local deployment marker and digest. Both must be staged by the operator;
// absent marker means default-off. The public repository contains no machine/site config.
export function publishedConfig(env:Record<string,string|undefined>){
 try{
  const root=resolve(process.cwd(),"../data/v2-public-observations"),path=resolve(root,"publication-authority.json"),stamp=resolve(root,"publication-authority.sha256");
  if(realpathSync(root)!==root||realpathSync(path)!==path||realpathSync(stamp)!==stamp)return null;
  const bytes=readFileSync(path),pin=readFileSync(stamp,"utf8").trim();
  if(bytes.length>1024||!/^[0-9a-f]{64}$/.test(pin)||createHash("sha256").update(bytes).digest("hex")!==pin)return null;
  const m=JSON.parse(bytes.toString("utf8"));
  if(m.schema!==1||m.scope!=="KR_REPORT_V2_PUBLISHED_OBSERVATIONS_ONLY"||m.machine!==env.COMPUTERNAME||!m.machine||m.formal!==false||m.fill_eligible!==false||m.provider_calls!==0||typeof m.site_host!=="string"||!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(m.site_host)||!m.site_host.includes(".")||!Number.isInteger(m.loopback_port)||m.loopback_port<1024||m.loopback_port>65535)return null;
  const segments=m.minute_observation_relative;
  const minuteRoot=Array.isArray(segments)&&segments.length>=1&&segments.length<=6&&segments.every(v=>typeof v==="string"&&/^[A-Za-z0-9._-]{1,80}$/.test(v)&&v!=="."&&v!=="..")&&env.LOCALAPPDATA?resolve(env.LOCALAPPDATA,...segments):null;
  return {minuteRoot,site:m.site_host as string,local:["127.0.0.1:"+m.loopback_port,"localhost:"+m.loopback_port]};
 }catch{return null;}
}
export function isV2PublishedObservation(host:string|null,forwardedHost:string|null,env:Record<string,string|undefined>=process.env):boolean {
 const c=publishedConfig(env);if(!c)return false;
 return (host===c.site&&(!forwardedHost||forwardedHost===c.site))||
 (c.local.includes(host??"")&&(!forwardedHost||forwardedHost===host||forwardedHost===c.site));
}
export function isV2ObservationRead(host:string|null,forwardedHost:string|null,env:Record<string,string|undefined>=process.env):boolean {
 return isV2LocalReplay(host,forwardedHost,env)||isV2PublishedObservation(host,forwardedHost,env);
}
export function buildStoredV2Replay(db:DatabaseSync,date:string,symbol:string):V2StoredReplay|null {
 if(!isBusinessDate(date)||!/^\d{6}$/.test(symbol))return null;
 const bars=(db.prepare("SELECT business_date AS time, open_price AS open, high_price AS high, low_price AS low, close_price AS close, volume FROM stock_market_daily WHERE stock_code=? AND source='krx' AND business_date<=? ORDER BY business_date DESC LIMIT 800").all(symbol,date) as unknown as ChartExplorerBar[]).reverse().map(b=>({time:b.time,open:b.open,high:b.high,low:b.low,close:b.close,volume:b.volume}));
 if(bars.length<200||bars.some((b,i)=>!isBusinessDate(b.time)||b.time>date||(i>0&&b.time<=bars[i-1].time)||![b.open,b.high,b.low,b.close,b.volume].every(Number.isFinite)||Math.min(b.open,b.high,b.low,b.close)<=0||b.volume<0||b.high<Math.max(b.open,b.close,b.low)||b.low>Math.min(b.open,b.close,b.high)))return null;
 const first=bars[0].time,basis=bars.at(-1)!.time;
 const calendar=db.prepare("SELECT DISTINCT business_date AS date FROM market_index_daily WHERE source='krx' AND index_series='KOSPI' AND index_class='KOSPI' AND business_date BETWEEN ? AND ? ORDER BY business_date").all(first,basis) as unknown as {date:string}[];
 if(calendar.length!==bars.length||calendar.some((r,i)=>r.date!==bars[i].time))return null;
 const analysis=buildChartLabAnalysis(bars,{symbol,timeframe:"1d",asOfIndex:bars.length-1,selected:["A","B","C","F"],mode:"any"});
 return {requestedDate:date,source:"KRX stored OHLCV",basis,first,count:bars.length,calendarMatch:true,bars,analysis:JSON.parse(JSON.stringify(analysis))};
}
export function getStoredV2Replay(date:string,symbol:string,host:string|null,forwardedHost:string|null):V2StoredReplay|null {
 if(!isV2ObservationRead(host,forwardedHost))return null;
 try {return withReadOnlyDatabase(db=>buildStoredV2Replay(db,date,symbol));}catch{return null;}
}

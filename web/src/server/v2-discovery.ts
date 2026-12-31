import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { withReadOnlyDatabase } from "./sqlite.ts";
import { isBusinessDate } from "../domain/daily.ts";
import { isV2ObservationRead } from "./v2-chart-replay.ts";

export type DiscoveryStock = {code:string;name:string;turnover:number;change:number|null};
export type DiscoveryRank = {basis:string;count:number;rows:DiscoveryStock[];source?:"NAVER"|"KRX";observedRows?:number};
export function buildArchivedKospiRank(db:DatabaseSync,date:string):DiscoveryRank|null {
 if(!isBusinessDate(date))return null;
 const basis=db.prepare("SELECT MAX(business_date) AS basis FROM stock_market_daily WHERE source='krx' AND market='KOSPI' AND business_date<=?").get(date)?.basis;
 if(typeof basis!=="string"||!isBusinessDate(basis))return null;
 const count=Number(db.prepare("SELECT COUNT(*) AS count FROM stock_market_daily WHERE source='krx' AND market='KOSPI' AND business_date=? AND turnover IS NOT NULL AND turnover>=0").get(basis)?.count??0);
 const total=Number(db.prepare("SELECT COUNT(*) AS count FROM stock_market_daily WHERE source='krx' AND market='KOSPI' AND business_date=?").get(basis)?.count??0);
 // Do not present sparse candidate observations or incomplete turnover as a market ranking.
 if(count<100||total!==count)return null;
 const rows=db.prepare("SELECT stock_code AS code,stock_name AS name,turnover,change_percent AS change FROM stock_market_daily WHERE source='krx' AND market='KOSPI' AND business_date=? AND length(stock_code)=6 AND stock_code NOT GLOB '*[^0-9]*' ORDER BY turnover DESC,stock_code ASC LIMIT 10").all(basis).map(r=>({code:String(r.code),name:String(r.name),turnover:Number(r.turnover),change:typeof r.change==="number"&&Number.isFinite(r.change)?r.change:null}));
 return rows.length===10&&rows.every(r=>Number.isSafeInteger(r.turnover)&&r.turnover>=0)?{basis,count,rows}:null;
}
export function getArchivedKospiRank(date:string,host:string|null,forwarded:string|null):DiscoveryRank|null {
 if(!isV2ObservationRead(host,forwarded))return null;
 try{return withReadOnlyDatabase(db=>buildArchivedKospiRank(db,date));}catch{return null;}
}

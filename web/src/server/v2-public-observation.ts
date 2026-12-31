import "server-only";
import { readFileSync,realpathSync,readdirSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { isBusinessDate } from "../domain/daily.ts";
import {detectChartLabPatterns,type ChartLabPattern} from "../domain/chart-lab/patterns.ts";
import {calculateChartLabIndicators,type ChartLabIndicatorPoint} from "../domain/chart-lab/indicators.ts";
import { buildChartLabAnalysis } from "../domain/chart-lab/analysis.ts";
import type { ChartExplorerBar } from "../domain/chart-explorer.ts";
import type { V2StoredReplay } from "../domain/v2-chart-replay.ts";
import { isV2ObservationRead } from "./v2-chart-replay.ts";

type Rec=Record<string,unknown>;
const record=(x:unknown):Rec=>x&&typeof x==="object"&&!Array.isArray(x)?x as Rec:{};
const sha=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
const integer=(v:unknown)=>typeof v==="string"&&/^\d+$/.test(v)&&Number.isSafeInteger(Number(v))?Number(v):null;
const num=(v:unknown)=>typeof v==="number"&&Number.isFinite(v)?v:typeof v==="string"&&/^-?\d+(?:\.\d+)?$/.test(v)&&Number.isFinite(Number(v))?Number(v):null;
const codeOK=(x:unknown):x is string=>typeof x==="string"&&/^\d{6}$/.test(x);
const filesRoot=()=>resolve(process.cwd(),"../data/v2-public-observations");
function readPinned(root:string,filename:string,hash?:unknown){
 if(!/^[A-Za-z0-9][A-Za-z0-9.-]{0,79}$/.test(filename))throw Error("invalid file");
 const p=record(JSON.parse(readFileSync(resolve(root,"manifest.json"),"utf8")));
 const expected=record(p.files)[filename];
 if(p.schema!==1||typeof expected!=="string"||!/^[0-9a-f]{64}$/.test(expected)||(hash!==undefined&&expected!==hash))throw Error("unverified pin");
 const data=readFileSync(resolve(root,filename));
 if(data.byteLength>4_000_000||sha(data)!==expected)throw Error("hash mismatch");
 return data;
}
function sameDayStamp(value:unknown,basis:string):boolean{
 return typeof value==="string"&&value.startsWith(basis+"T")&&value.endsWith("+09:00")&&Number.isFinite(Date.parse(value));
}
export type PublicMarketRow={code:string;name:string;type:"stock"|"etf"|"other";providerRank:number;turnover:number;price:number;volume:number;change:number|null;tradedAt:string};
export type PublicMarketObservation={basis:string;count:number;observedRows:number;fetchedAt:string;stocks:PublicMarketRow[];etfs:PublicMarketRow[]};
export function readPublicMarketObservation(date:string,root=filesRoot()):PublicMarketObservation|null{
 try{
  if(!isBusinessDate(date))return null;
  const r=record(JSON.parse(readPinned(root,"market-stock-top10.json").toString("utf8")));
  const basis=r.data_date;
  if(typeof basis!=="string"||!isBusinessDate(basis)||basis>date||r.schema!==1||r.source!=="NAVER_PRICE_TOP_PUBLIC_OBSERVATION"||r.market!=="KOSPI"||r.sort_type!=="PRICE_TOP"||r.formal!==false||r.fill_eligible!==false||r.unit!=="KRW"||r.scope!=="NAVER_KOSPI_PRICE_TOP_STOCK_CATEGORY_EXCLUDES_ETF_INCLUDES_PREFERRED"||!Array.isArray(r.source_pages)||r.source_pages.length!==2)return null;
  const count=r.provider_total_count;
  if(typeof count!=="number"||!Number.isInteger(count)||count<40)return null;
  const rows:PublicMarketRow[]=[];let latest="";
  for(const [i,meta] of r.source_pages.entries()){
   const m=record(meta),pg=i+1;
   if(m.page!==pg||m.source_url!=="https://m.stock.naver.com/api/stocks/priceTop/KOSPI?page="+pg+"&pageSize=20"||typeof m.raw_file!=="string"||m.raw_file!==(pg===1?"rank-kospi.raw.json":"rank-kospi-page2.raw.json")||m.provider_total_count!==count||typeof m.fetched_at!=="string"||!Number.isFinite(Date.parse(m.fetched_at)))return null;
   latest=Date.parse(m.fetched_at)>Date.parse(latest)||!latest?m.fetched_at:latest;
   const raw=record(JSON.parse(readPinned(root,m.raw_file,m.raw_sha256).toString("utf8")));
   if(raw.stockListSortType!=="PRICE_TOP"||raw.stockListCategoryType!=="KOSPI"||raw.totalCount!==count||raw.page!==pg||raw.pageSize!==20||raw.marketStatus!=="CLOSE"||!Array.isArray(raw.stocks)||raw.stocks.length!==20)return null;
   for(const item of raw.stocks){
    const x=record(item),c=x.itemCode,turnover=integer(x.accumulatedTradingValueRaw),price=integer(x.closePriceRaw),volume=integer(x.accumulatedTradingVolumeRaw);
    if(typeof c!=="string"||!/^[0-9A-Z]{6}$/.test(c)||typeof x.stockName!=="string"||!x.stockName||turnover===null||price===null||price<=0||volume===null||x.marketStatus!=="CLOSE"||!sameDayStamp(x.localTradedAt,basis)||record(x.stockExchangeType).code!=="KS"||rows.some(y=>y.code===c)||(rows.length&&rows.at(-1)!.turnover<turnover))return null;
    rows.push({code:c,name:x.stockName,type:x.stockEndType==="stock"?"stock":x.stockEndType==="etf"?"etf":"other",providerRank:rows.length+1,turnover,price,volume,change:num(x.fluctuationsRatio),tradedAt:String(x.localTradedAt)});
   }
  }
  const stocks=rows.filter(x=>x.type==="stock").slice(0,10),etfs=rows.filter(x=>x.type==="etf").slice(0,10);
  if(stocks.length!==10||etfs.length!==10||!Array.isArray(r.rows)||r.rows.length!==10||r.rows.some((x,i)=>record(x).stock_code!==stocks[i].code||record(x).trade_amount!==stocks[i].turnover||record(x).provider_rank!==stocks[i].providerRank))return null;
  return {basis,count,observedRows:rows.length,fetchedAt:latest,stocks,etfs};
 }catch{return null}
}
type VerifiedDaily=Omit<V2StoredReplay,"analysis">;
export function readPublicDailySource(date:string,symbol:string,root=filesRoot()):VerifiedDaily|null{
 try{
  if(!isBusinessDate(date)||!codeOK(symbol))return null;
  const all=record(JSON.parse(readPinned(root,"daily-bars-top10.json").toString("utf8")));
  const s=record(record(all.symbols)[symbol]),basis=s.data_date;
  if(all.schema!==1||all.source!=="NAVER_FCHART_PUBLIC_DAILY"||all.formal!==false||all.fill_eligible!==false||all.exact_same_date_sequence!==true||all.shared_observed_dates!==300||typeof basis!=="string"||!isBusinessDate(basis)||basis>date||s.symbol!==symbol||s.source!=="NAVER_FCHART_PUBLIC_DAILY"||s.formal!==false||s.fill_eligible!==false||s.row_count!==300||s.timeframe!=="1d"||s.currency!=="KRW"||s.timezone!=="Asia/Seoul"||s.adjustment!=="PROVIDER_UNDISCLOSED_UNTRANSFORMED_OHLC"||s.raw_file!=="naver-fchart-"+symbol+".raw.xml"||s.source_url!=="https://fchart.stock.naver.com/sise.nhn?symbol="+symbol+"&timeframe=day&count=300&requestType=0"||typeof s.fetched_at!=="string"||!Number.isFinite(Date.parse(s.fetched_at))||!Array.isArray(s.bars)||s.bars.length!==300)return null;
  const xml=readPinned(root,String(s.raw_file),s.source_raw_sha256).toString("latin1");
  if(!new RegExp('<chartdata symbol="'+symbol+'"[^>]*count="300"[^>]*timeframe="day"').test(xml))return null;
  const raw=[...xml.matchAll(/<item data="(\d{8})\|(\d+)\|(\d+)\|(\d+)\|(\d+)\|(\d+)"\s*\/>/g)];
  if(raw.length!==300)return null;
  const bars:ChartExplorerBar[]=raw.map(m=>({time:m[1].slice(0,4)+"-"+m[1].slice(4,6)+"-"+m[1].slice(6,8),open:Number(m[2]),high:Number(m[3]),low:Number(m[4]),close:Number(m[5]),volume:Number(m[6])}));
  if(bars.at(-1)?.time!==basis||bars[0].time!==s.first_date||bars.some((b,i)=>!isBusinessDate(b.time)||b.time>date||(i>0&&b.time<=bars[i-1].time)||![b.open,b.high,b.low,b.close,b.volume].every(Number.isSafeInteger)||Math.min(b.open,b.high,b.low,b.close)<=0||b.volume<0||b.high<Math.max(b.open,b.close,b.low)||b.low>Math.min(b.open,b.close,b.high)||Object.entries(b).some(([k,v])=>record((s.bars as unknown[])[i])[k]!==v)))return null;
  // All declared series must have the same source-date sequence; no preferred stock code is assumed.
  const references=Object.values(record(all.symbols));
  if(references.length<1||references.length>40||references.some(entry=>{const reference=record(entry).bars;return !Array.isArray(reference)||reference.length!==bars.length||bars.some((b,i)=>record(reference[i]).time!==b.time)}))return null;
  return {requestedDate:date,source:"NAVER public daily OHLCV",basis,first:bars[0].time,count:bars.length,calendarMatch:false,dateEvidence:"공급자 동일 관측일열 검증 · 거래소 전체 캘린더 미확인",bars};
 }catch{return null}
}
export function getPublicMarketObservation(date:string,host:string|null,forwarded:string|null){return isV2ObservationRead(host,forwarded)?readPublicMarketObservation(date):null;}
function withAnalysis(source:VerifiedDaily|null,symbol:string):V2StoredReplay|null{
 try{
  if(!source)return null;
  const analysis=buildChartLabAnalysis(source.bars,{symbol,timeframe:"1d",asOfIndex:source.bars.length-1,selected:["A","B","C","F"],mode:"any"});
  return {...source,analysis:JSON.parse(JSON.stringify(analysis))};
 }catch{return null;}
}
export function readPublicDailyReplay(date:string,symbol:string,root=filesRoot()):V2StoredReplay|null{return withAnalysis(readPublicDailySource(date,symbol,root),symbol);}
export function readIncrementalDailyReplay(date:string,symbol:string,root=filesRoot()):V2StoredReplay|null{return withAnalysis(readIncrementalDailySource(date,symbol,root),symbol);}
export function getPublicDailySource(date:string,symbol:string,host:string|null,forwarded:string|null){return isV2ObservationRead(host,forwarded)?readIncrementalDailySource(date,symbol)??readPublicDailySource(date,symbol):null;}
export function getPublicDailyReplay(date:string,symbol:string,host:string|null,forwarded:string|null){return isV2ObservationRead(host,forwarded)?readIncrementalDailyReplay(date,symbol)??readPublicDailyReplay(date,symbol):null;}

export type PublicFlowPoint={date:string;foreign:number;institution:number;individual:number};
export type PublicFlowObservation={basis:string;source:"NAVER_KRX_SHARES";rows:PublicFlowPoint[]};
function readInvestorFlowLane(date:string,symbol:string,root:string,filename:string):PublicFlowObservation|null{
 try{
  if(!isBusinessDate(date)||!codeOK(symbol))return null;
  const all=record(JSON.parse(readPinned(root,filename).toString("utf8")));
  const s=record(record(all.symbols)[symbol]),basis=s.data_date;
  if(all.schema!==1||all.source!=="NAVER_PUBLIC_KRX_TREND"||all.formal!==false||all.fill_eligible!==false||s.symbol!==symbol||s.formal!==false||s.fill_eligible!==false||s.unit!=="shares"||s.amount_available!==false||s.scope!=="NAVER_KRX_SELECTED_INVESTOR_VOLUME"||typeof basis!=="string"||!isBusinessDate(basis)||basis>date||s.row_count!==10||!Array.isArray(s.rows)||s.rows.length!==10||s.source_url!=="https://m.stock.naver.com/front-api/stock/domestic/trend?code="+symbol+"&exchangeType=KRX&size=10"||typeof s.raw_file!=="string"||!Number.isFinite(Date.parse(String(s.fetched_at))))return null;
  if(filename!=="investor-flow.json"&&s.raw_file!=="naver-trend-"+symbol+".raw.json")return null;
  const raw=record(JSON.parse(readPinned(root,s.raw_file,s.source_raw_sha256).toString("utf8"))),items=record(raw.result).items;
  if(raw.isSuccess!==true||!Array.isArray(items)||items.length!==10)return null;
  const rows:PublicFlowPoint[]=[];
  for(const [i,v] of items.entries()){
   const x=record(v),k=record(x.krx),normalized=record(s.rows[i]),day=x.localTradedAt;
   if(typeof day!=="string"||!isBusinessDate(day)||day>date||(i&&rows[i-1].date<=day)||day!==normalized.date||!Object.keys(k).length)return null;
   for(const [source,dest] of [["foreign","foreign"],["organization","institution"],["individual","individual"]]){
    const buy=num(k[source+"BuyVolume"]),sell=num(k[source+"SellVolume"]),net=num(k[source+"NetVolume"]);
    if(buy===null||sell===null||net===null||![buy,sell,net].every(Number.isSafeInteger)||buy<0||sell<0||buy-sell!==net||normalized[dest+"_buy_shares"]!==buy||normalized[dest+"_sell_shares"]!==sell||normalized[dest+"_net_shares"]!==net)return null;
   }
   if(normalized.provider_closing_price!==num(k.closingPrice)||normalized.regular_market_closing_price!==num(k.regularMarketClosingPrice)||normalized.provider_trading_volume!==num(k.tradingVolume)||normalized.foreign_holding_shares!==num(x.foreignHoldingStockQuantity)||normalized.foreign_holding_ratio_percent!==num(x.foreignHoldingRatio)||normalized.nxt_data_present!==(x.nxt!==null&&x.nxt!==undefined))return null;
   rows.push({date:day,foreign:num(k.foreignNetVolume)!,institution:num(k.organizationNetVolume)!,individual:num(k.individualNetVolume)!});
  }
  return rows[0].date===basis?{basis,source:"NAVER_KRX_SHARES",rows}:null;
 }catch{return null}
}
export function readPublicInvestorFlow(date:string,symbol:string,root=filesRoot()):PublicFlowObservation|null{
 return readInvestorFlowLane(date,symbol,root,"investor-flow.json")??readInvestorFlowLane(date,symbol,root,"investor-flow-incremental.json")??readInvestorFlowLane(date,symbol,root,"investor-flow-formal-incremental.json")??readInvestorFlowLane(date,symbol,root,"investor-flow-formal-final.json");
}
export function getPublicInvestorFlow(date:string,symbol:string,host:string|null,forwarded:string|null){return isV2ObservationRead(host,forwarded)?readPublicInvestorFlow(date,symbol):null;}
export type PublicIndexObservation={basis:string;rows:{name:"코스피"|"코스닥";close:number;change:number}[]};
export function readPublicIndices(date:string,root=filesRoot()):PublicIndexObservation|null{
 try{
  if(!isBusinessDate(date))return null;
  const all=record(JSON.parse(readPinned(root,"market-indices.json").toString("utf8"))),basis=all.data_date;
  if(all.schema!==1||all.source!=="NAVER_FCHART_PUBLIC_INDEX_DAILY"||all.formal!==false||all.fill_eligible!==false||typeof basis!=="string"||!isBusinessDate(basis)||basis>date)return null;
  const rows:PublicIndexObservation["rows"]=[];
  for(const code of ["KOSPI","KOSDAQ"]){
   const r=record(record(all.symbols)[code]);
   if(r.symbol!==code||r.formal!==false||r.fill_eligible!==false||r.data_date!==basis||r.row_count!==300||r.unit!=="index_points"||r.raw_file!=="naver-index-"+code+".raw.xml"||r.source_url!=="https://fchart.stock.naver.com/sise.nhn?symbol="+code+"&timeframe=day&count=300&requestType=0")return null;
   const xml=readPinned(root,String(r.raw_file),r.source_raw_sha256).toString("latin1");
   const m=[...xml.matchAll(/<item data="(\d{8})\|(\d+(?:\.\d+)?)\|(\d+(?:\.\d+)?)\|(\d+(?:\.\d+)?)\|(\d+(?:\.\d+)?)\|(\d+)"\s*\/>/g)];
   if(m.length!==300||!new RegExp('<chartdata symbol="'+code+'"[^>]*count="300"[^>]*timeframe="day"').test(xml))return null;
   const v=m.at(-1)!,previous=Number(m.at(-2)![5]),close=Number(v[5]),last=record(r.latest);
   const day=v[1].slice(0,4)+"-"+v[1].slice(4,6)+"-"+v[1].slice(6,8);
   if(day!==basis||last.time!==basis||last.close!==close||r.previous_close!==previous||previous<=0||close<=0||last.open!==Number(v[2])||last.high!==Number(v[3])||last.low!==Number(v[4]))return null;
   rows.push({name:code==="KOSPI"?"코스피":"코스닥",close,change:(close/previous-1)*100});
  }
  return {basis,rows};
 }catch{return null}
}
export function getPublicIndices(date:string,host:string|null,forwarded:string|null){return isV2ObservationRead(host,forwarded)?readPublicIndices(date):null;}

export type PublicMinuteBar={time:string;open:number;high:number;low:number;close:number;volume:number|null;accumulated_volume:number;phase:string};
export type PublicMinuteReplay={basis:string;regular:PublicMinuteBar[];auction:PublicMinuteBar;latest:PublicMinuteBar;afterCount:number;allCount:number;analysisCount:number;patterns:ChartLabPattern[];indicators:ChartLabIndicatorPoint[]};
export function readPublicMinuteReplay(date:string,symbol:string,root=filesRoot()):PublicMinuteReplay|null{
 try{
  if(!isBusinessDate(date)||!codeOK(symbol))return null;
  const all=record(JSON.parse(readPinned(root,"minute-history.json").toString("utf8"))),s=record(record(all.symbols)[symbol]),basis=s.data_date;
  if(all.schema!==1||all.source!=="NAVER_PUBLIC_KRX_MINUTE_HISTORY"||all.formal!==false||all.fill_eligible!==false||all.live_e45_verified!==false||s.symbol!==symbol||s.formal!==false||s.fill_eligible!==false||s.live_e45_verified!==false||s.exchange!=="KRX"||s.marketStatus!=="CLOSE"||s.observation_mode!=="NEXT_DAY_RETROSPECTIVE_NOT_LIVE_AVAILABILITY"||basis!==date||s.regular_expected!==380||s.regular_observed!==380||s.raw_file!=="naver-minute-history-"+symbol+".raw.json"||s.source_url!=="https://stock.naver.com/api/securityService/chart/domestic/item/"+symbol+"?periodType=day"||!Array.isArray(s.all_rows)||!Number.isFinite(Date.parse(String(s.fetched_at))))return null;
  const raw=record(JSON.parse(readPinned(root,String(s.raw_file),s.source_raw_sha256).toString("utf8")));
  if(raw.code!==symbol||raw.periodType!=="day"||raw.stockExchangeType!=="KRX"||raw.marketStatus!=="CLOSE"||raw.tradeBaseAt!==date.replaceAll("-","")||!Array.isArray(raw.priceInfos)||raw.priceInfos.length!==s.row_count||raw.priceInfos.length!==s.all_rows.length)return null;
  const bars:PublicMinuteBar[]=[];
  for(const [i,v] of raw.priceInfos.entries()){
   const x=record(v),n=record(s.all_rows[i]),t=x.localDateTime;
   if(typeof t!=="string"||!/^\d{14}$/.test(t)||t.slice(0,8)!==date.replaceAll("-","")||t.slice(12)!=="00")return null;
   const hh=Number(t.slice(8,10)),mm=Number(t.slice(10,12)),clock=hh*60+mm;
   const time=date+"T"+t.slice(8,10)+":"+t.slice(10,12)+":00+09:00";
   const open=num(x.openPrice),high=num(x.highPrice),low=num(x.lowPrice),close=num(x.currentPrice),volume=num(x.accumulatedTradingVolume);
   if(hh>=24||mm>=60||![open,high,low,close,volume].every(v=>v!==null&&Number.isSafeInteger(v))||Math.min(open!,high!,low!,close!)<=0||volume!<0||high!<Math.max(open!,close!,low!)||low!>Math.min(open!,close!,high!))return null;
   const prev=bars.at(-1);
   if(prev&&(Date.parse(time)<=Date.parse(prev.time)||volume!<prev.accumulated_volume))return null;
   const phase=clock>=540&&clock<=919?"REGULAR_CONTINUOUS":clock===930?"REGULAR_CLOSE_AUCTION_RESULT":clock>930&&clock<=1199?"AFTER_REGULAR_OBSERVATION":null;
   if(!phase)return null;
   const delta=prev&&Date.parse(time)-Date.parse(prev.time)===60_000?volume!-prev.accumulated_volume:null;
   const b={time,open:open!,high:high!,low:low!,close:close!,volume:delta,accumulated_volume:volume!,phase};
   if(Object.entries(b).some(([k,val])=>n[k]!==val))return null;
   bars.push(b);
  }
  const regular=bars.filter(x=>x.phase==="REGULAR_CONTINUOUS"),auction=bars.filter(x=>x.phase==="REGULAR_CLOSE_AUCTION_RESULT"),after=bars.filter(x=>x.phase==="AFTER_REGULAR_OBSERVATION");
  if(regular.length!==380||regular[0].time!==date+"T09:00:00+09:00"||regular.at(-1)!.time!==date+"T15:19:00+09:00"||regular[0].volume!==null||regular.slice(1).some((b,i)=>b.volume===null||Date.parse(b.time)-Date.parse(regular[i].time)!==60_000)||auction.length!==1||auction[0].volume!==null||after.length!==s.after_regular_observed)return null;
  const input=regular.slice(1).map(({time,open,high,low,close,volume})=>({time,open,high,low,close,volume:volume!}));
  return {basis:date,regular,auction:auction[0],latest:bars.at(-1)!,afterCount:after.length,allCount:bars.length,analysisCount:input.length,patterns:JSON.parse(JSON.stringify(detectChartLabPatterns(input,"1m"))),indicators:JSON.parse(JSON.stringify(calculateChartLabIndicators(input)))};
 }catch{return null}
}
export function getPublicMinuteReplay(date:string,symbol:string,host:string|null,forwarded:string|null){return isV2ObservationRead(host,forwarded)?readPublicMinuteReplay(date,symbol):null;}
export type ObservedMarketFlow={basis:string;sourceUpdatedAt:string;receivedAt:string;foreign:number;institution:number;individual:number};
export function readObservedMarketFlow(date:string,root=filesRoot()):ObservedMarketFlow|null{
 try{
  if(!isBusinessDate(date))return null;
  const all=record(JSON.parse(readPinned(root,"market-flow-toss-observed.json").toString("utf8")));
  if(all.schema!==1||all.source!=="TOSS_OFFICIAL_STORE_POST_CLOSE_OBSERVATION"||all.data_date!==date||all.status!=="FORMAL_FINAL_CLOSE_HOLD_NONCANONICAL"||all.unit!=="KRW"||all.formal!==false||all.fill_eligible!==false||all.provider_calls!==0||!Array.isArray(all.rows)||all.rows.length!==2)return null;
  let out:ObservedMarketFlow|null=null;
  for(const v of all.rows){
   const r=record(v),actors=record(r.actors);
   if(!["KOSPI","KOSDAQ"].includes(String(r.market))||r.source_date!==date||!sameDayStamp(r.source_updated_at,date)||typeof r.received_at!=="string"||!Number.isFinite(Date.parse(r.received_at))||Date.parse(r.received_at)<Date.parse(String(r.source_updated_at))||typeof r.receipt_sha256!=="string"||!/^[0-9a-f]{64}$/.test(r.receipt_sha256))return null;
   let buys=0,sells=0,net=0;
   for(const k of ["individual","foreigner","institution","otherCorporation"]){
    const actor=record(actors[k]),b=actor.buy_krw,s=actor.sell_krw,n=actor.net_krw;
    if(typeof b!=="number"||typeof s!=="number"||typeof n!=="number"||![b,s,n].every(Number.isSafeInteger)||b<0||s<0||b-s!==n)return null;
    buys+=b;sells+=s;net+=n;
   }
   if(buys!==sells||net!==0||r.total_buy_krw!==buys||r.total_sell_krw!==sells||r.sum_net_krw!==net)return null;
   if(r.market==="KOSPI")out={basis:date,sourceUpdatedAt:String(r.source_updated_at),receivedAt:r.received_at,foreign:Number(record(actors.foreigner).net_krw),institution:Number(record(actors.institution).net_krw),individual:Number(record(actors.individual).net_krw)};
  }
  return out;
 }catch{return null}
}
export function getObservedMarketFlow(date:string,host:string|null,forwarded:string|null){return isV2ObservationRead(host,forwarded)?readObservedMarketFlow(date):null;}

/** Read only an explicitly collected and published single-symbol sample. No live I/O. */
export function readIncrementalDailySource(date:string,symbol:string,root=filesRoot()):VerifiedDaily|null{
 try{
  if(!isBusinessDate(date)||!codeOK(symbol))return null;
  const rootPath=realpathSync(root),dir=resolve(rootPath,"incremental",date,symbol);
  if(realpathSync(dir)!==dir) return null;
  const m=record(JSON.parse(readFileSync(resolve(dir,"manifest.json"),"utf8")));
  const url="https://fchart.stock.naver.com/sise.nhn?symbol="+symbol+"&timeframe=day&count=300&requestType=0";
  if(m.schema!==2||m.state!=="VERIFIED_PREVIEW_OBSERVATION"||m.symbol!==symbol||m.data_date!==date||m.source_url!==url||m.formal!==false||m.fill_eligible!==false||m.rows!==300)return null;
  function part(kind:string,name:unknown,pin:unknown,extension:string){
   if(typeof name!=="string"||typeof pin!=="string"||!/^[0-9a-f]{64}$/.test(pin)||name!==kind+"."+pin+"."+extension)throw Error("invalid part name");
   const file=resolve(dir,name);if(realpathSync(file)!==file)throw Error("redirected cache");
   const data=readFileSync(file);if(data.length>1_048_576||sha(data)!==pin)throw Error("unverified part");return data;
  }
  const claim=record(JSON.parse(part("claim",m.claim_file,m.source_claim_sha256,"json").toString("utf8")));
  const receipt=record(JSON.parse(part("receipt",m.receipt_file,m.source_receipt_sha256,"json").toString("utf8")));
  const xmlBytes=part("raw",m.raw_file,m.raw_sha256,"xml"),xml=xmlBytes.toString("latin1");
  const sample=record(JSON.parse(part("sample",m.sample_file,m.sample_sha256,"json").toString("utf8")));
  if(claim.symbol!==symbol||claim.expected_date!==date||claim.url!==url||claim.count!==300||claim.state!=="CLAIMED"||claim.attempt!==1||receipt.symbol!==symbol||receipt.expected_date!==date||receipt.url!==url||receipt.count!==300||receipt.state!=="VERIFIED_OBSERVATION"||receipt.provider_calls!==1||receipt.status!==200||receipt.rows!==300||receipt.raw_sha256!==m.raw_sha256||receipt.cache_sha256!==m.source_cache_sha256||receipt.bytes!==xmlBytes.length||sample.symbol!==symbol||sample.schema!==1||sample.formal!==false||sample.fill_eligible!==false||sample.source!=="NAVER_FCHART_PUBLIC_DAILY"||sample.source_url!==url||sample.source_raw_sha256!==m.raw_sha256||sample.data_date!==date||sample.row_count!==300||sample.adjustment!=="PROVIDER_UNDISCLOSED_UNTRANSFORMED_OHLC"||!Array.isArray(sample.bars)||sample.bars.length!==300)return null;
  if(!new RegExp('<chartdata symbol="'+symbol+'"[^>]*count="300"[^>]*timeframe="day"').test(xml))return null;
  const raw=[...xml.matchAll(/<item data="(\d{8})\|(\d+)\|(\d+)\|(\d+)\|(\d+)\|(\d+)"\s*\/>/g)];
  if(raw.length!==300)return null;
  const bars:ChartExplorerBar[]=raw.map(m=>({time:m[1].slice(0,4)+"-"+m[1].slice(4,6)+"-"+m[1].slice(6,8),open:Number(m[2]),high:Number(m[3]),low:Number(m[4]),close:Number(m[5]),volume:Number(m[6])}));
  if(bars.at(-1)?.time!==date||bars[0].time!==sample.first_date||bars.some((b,i)=>!isBusinessDate(b.time)||b.time>date||(i>0&&b.time<=bars[i-1].time)||![b.open,b.high,b.low,b.close,b.volume].every(Number.isSafeInteger)||Math.min(b.open,b.high,b.low,b.close)<=0||b.volume<0||b.high<Math.max(b.open,b.close,b.low)||b.low>Math.min(b.open,b.close,b.high)||Object.entries(b).some(([k,v])=>record((sample.bars as unknown[])[i])[k]!==v)))return null;
  return {requestedDate:date,source:"NAVER public daily OHLCV",basis:date,first:bars[0].time,count:bars.length,calendarMatch:false,dateEvidence:"개별 종목 증분 원본 검증 · 거래소 전체 캘린더 미확인",bars};
 }catch{return null}
}

export const riskMetricKeys=["return_5d_pct","return_22d_pct","return_63d_pct","volatility_22d_ann_pct","volatility_63d_ann_pct","max_drawdown_22obs_pct","max_drawdown_63obs_pct","max_drawdown_252obs_pct"] as const;
export type RiskMetricKey=typeof riskMetricKeys[number];
export type RiskMetric={value:number;basisStart:string;basisEnd:string;observations:number};
export type ObservedRiskRow={code:string;name:string;close:number;metrics:Record<RiskMetricKey,RiskMetric>;validationCount:number;runs:number};
export type ObservedRisk={basis:string;engine:string;rows:ObservedRiskRow[];validationCount:number;runs:number};
function verifyRiskRow(code:string,r:Record<string,unknown>,date:string,chart:VerifiedDaily|null,rawHash:unknown,validationCount:number,runs:number):ObservedRiskRow|null{
 if(!codeOK(code)||r.symbol!==code||r.data_date!==date||r.formal!==false||r.fill_eligible!==false||r.observed_price_count!==300||typeof r.display_name!=="string"||r.source_raw_sha256!==rawHash||!chart||chart.count!==300||chart.basis!==date||chart.bars.at(-1)?.close!==r.latest_close_krw)return null;
 const sourceMetrics=record(r.metrics),metrics={} as Record<RiskMetricKey,RiskMetric>;
 for(const key of riskMetricKeys){
  const m=record(sourceMetrics[key]),window=Number(/_(\d+)/.exec(key)?.[1]),drawdown=key.startsWith("max_drawdown"),vol=key.startsWith("volatility");
  const priceCount=drawdown?window:window+1,bars=chart.bars.slice(-priceCount),closes=bars.map(b=>b.close);
  if(m.full_window!==true||m.observation_count!==window||m.required_observations!==window||m.price_observation_count!==priceCount||m.basis_start_date!==bars[0].time||m.basis_end_date!==date||typeof m.value!=="number"||!Number.isFinite(m.value))return null;
  let independent:number;
  if(drawdown){let peak=closes[0],dd=0;for(const price of closes){peak=Math.max(peak,price);dd=Math.min(dd,price/peak-1);}independent=dd*100;}
  else if(vol){const returns=closes.slice(1).map((price,i)=>price/closes[i]-1),mean=returns.reduce((a,b)=>a+b,0)/returns.length;independent=Math.sqrt(returns.reduce((a,v)=>a+(v-mean)**2,0)/(returns.length-1))*Math.sqrt(252)*100;}
  else independent=(closes.at(-1)!/closes[0]-1)*100;
  if(Math.abs(independent-m.value)>1e-8)return null;
  metrics[key]={value:m.value,basisStart:String(m.basis_start_date),basisEnd:date,observations:window};
 }
 return {code,name:r.display_name,close:chart.bars.at(-1)!.close,metrics,validationCount,runs};
}
function validRiskEnvelope(data:Record<string,unknown>,date:string){
 return data.schema===2&&data.engine==="GS_QUANT_NATIVE_TIMESERIES"&&data.engine_version==="3.0.7"&&data.data_date===date&&data.formal===false&&data.fill_eligible===false&&data.db_writes===0&&data.provider_calls===0&&data.network_attempts===0&&data.adjustment==="PROVIDER_UNDISCLOSED_UNTRANSFORMED_OHLC";
}
function readSeedRisk(date:string,root:string):ObservedRiskRow[]{
 try{
  const data=record(JSON.parse(readPinned(root,"risk-summary-v2.json").toString("utf8"))),validation=record(data.validation);
  if(!validRiskEnvelope(data,date)||data.mode!=="PUBLIC_HISTORICAL_PRICE_OBSERVATION_ONLY"||data.covered_symbol_count!==12||validation.native_full_runs!==3||validation.native_oracle_checks_per_run!==43212||validation.all_three_result_hash_equal!==true||data.source_sha256!==sha(readPinned(root,"daily-bars-top10.json")))return [];
  const seed=record(JSON.parse(readPinned(root,"daily-bars-top10.json").toString("utf8")));
  const symbols=record(data.symbols),rows:ObservedRiskRow[]=[];
  if(Object.keys(symbols).length!==12)return [];
  for(const [code,value] of Object.entries(symbols)){
   const r=record(value),rawSymbol=record(record(seed.symbols)[code]);
   const row=verifyRiskRow(code,r,date,readPublicDailySource(date,code,root),rawSymbol.source_raw_sha256,43212,3);
   if(!row)continue;
   rows.push(row);
  }
  return rows;
 }catch{return []}
}
function readIncrementalRisk(date:string,root:string,code:string,expected?:unknown):ObservedRiskRow|null{
 try{
  const data=record(JSON.parse(readPinned(root,"risk-incremental-"+code+".json",expected).toString("utf8"))),validation=record(data.validation),proof=record(data.source_proof);
  if(!validRiskEnvelope(data,date)||data.mode!=="PUBLIC_HISTORICAL_PRICE_OBSERVATION_INCREMENTAL"||data.covered_symbol_count!==1||!Array.isArray(data.covered_codes)||data.covered_codes.length!==1||data.covered_codes[0]!==code||validation.native_full_runs!==3||validation.native_oracle_checks_per_run!==2701||validation.all_three_result_hash_equal!==true||validation.independent_metric_checks!==8||validation.independent_basis_checks!==8||validation.independent_raw_field_checks!==1800||validation.sibling_hash_checks!==4)return null;
  const manifestBytes=readFileSync(resolve(root,"incremental",date,code,"manifest.json"));
  const manifest=record(JSON.parse(manifestBytes.toString("utf8")));
  if(sha(manifestBytes)!==data.source_manifest_sha256||data.source_manifest_sha256!==proof.manifest_sha256||data.source_sha256!==manifest.sample_sha256||proof.sample_sha256!==manifest.sample_sha256||proof.raw_sha256!==manifest.raw_sha256||proof.source_claim_sha256!==manifest.source_claim_sha256||proof.source_receipt_sha256!==manifest.source_receipt_sha256||proof.raw_rows_verified!==300||proof.sibling_hashes_verified!==4||proof.source_date!==date)return null;
  const symbols=record(data.symbols);if(Object.keys(symbols).length!==1)return null;
  return verifyRiskRow(code,record(symbols[code]),date,readIncrementalDailySource(date,code,root),manifest.raw_sha256,2701,3);
 }catch{return null}
}
function readBatchRisk(date:string,root:string):ObservedRiskRow[]{
 try{
  const batch=record(JSON.parse(readPinned(root,"risk-batch-manifest.json").toString("utf8")));
  if(batch.status!=="PASS"||batch.date!==date||batch.engine!=="GS_QUANT_NATIVE_TIMESERIES"||batch.engine_version!=="3.0.7"||batch.count!==18||batch.native_repeats_total!==54||batch.native_oracle_checks_total!==145854||batch.independent_metric_checks!==144||batch.independent_basis_checks!==144||batch.independent_raw_field_checks!==32400||batch.base_pins_unchanged!==true||batch.provider_calls!==0||batch.db_writes!==0||batch.formal!==false||batch.fill_eligible!==false||!Array.isArray(batch.codes)||batch.codes.length!==18||new Set(batch.codes).size!==18)return [];
  const symbols=record(batch.symbols);if(Object.keys(symbols).length!==18)return [];
  const rows:ObservedRiskRow[]=[];
  for(const code of batch.codes){if(typeof code!=="string"||!codeOK(code))continue;const p=record(symbols[code]);if(p.status!=="PASS"||p.file!=="risk-incremental-"+code+".json"||typeof p.sha256!=="string"||!/^[0-9a-f]{64}$/.test(p.sha256))continue;const row=readIncrementalRisk(date,root,code,p.sha256);if(row)rows.push(row);}
  return rows;
 }catch{return [];}
}
// Recurring native GS Quant publication consumes only exact-date schema2 input
// and an independently checked, content-addressed risk receipt. It never calls a provider.
function readPublishedRiskRows(date:string, root:string):ObservedRiskRow[]{
 try{
  const day=resolve(root,"../v2-risk-published",date);
  if(realpathSync(day)!==day)return [];
  const codes=readdirSync(day,{withFileTypes:true}).filter(d=>d.isDirectory()&&codeOK(d.name)).map(d=>d.name);
  if(codes.length>8)return [];
  const result:ObservedRiskRow[]=[];
  for(const code of codes){try{
   const manifestPath=resolve(root,"incremental",date,code,"manifest.json");
   if(realpathSync(manifestPath)!==manifestPath)continue;
   const input=readFileSync(manifestPath),sourcePin=sha(input),source=record(JSON.parse(input.toString("utf8")));
   const dir=resolve(day,code,sourcePin),mp=resolve(dir,"manifest.json");
   if(realpathSync(dir)!==dir||realpathSync(mp)!==mp)continue;
   const m=record(JSON.parse(readFileSync(mp,"utf8")));
   if(m.schema!==1||m.state!=="VERIFIED_LOCAL_RISK_PUBLICATION"||m.symbol!==code||m.data_date!==date||m.source_manifest_sha256!==sourcePin||m.formal!==false||m.fill_eligible!==false)continue;
   const part=(kind:"risk"|"receipt")=>{
    const pin=m[kind+"_sha256"],f=m[kind+"_file"];
    if(typeof pin!=="string"||!/^[a-f0-9]{64}$/.test(pin)||f!==kind+"."+pin+".json")throw Error("publication part");
    const p=resolve(dir,String(f));if(realpathSync(p)!==p)throw Error("redirected publication");
    const bytes=readFileSync(p);if(bytes.length>128_000||sha(bytes)!==pin)throw Error("publication hash");
    return record(JSON.parse(bytes.toString("utf8")));
   };
   const risk=part("risk"),receipt=part("receipt"),proof=record(risk.source_proof),native=record(receipt.native_stats),adapters=record(receipt.native_adapter_pins);
   if(risk.schema!==1||risk.state!=="LOCAL_OFFLINE_RISK_OBSERVATION"||risk.engine!=="GS_QUANT_NATIVE_TIMESERIES"||risk.engine_version!=="3.0.7"||risk.data_date!==date||risk.formal!==false||risk.fill_eligible!==false||risk.provider_calls!==0||risk.db_writes!==0||risk.source_manifest_sha256!==sourcePin||risk.source_sha256!==source.sample_sha256||risk.adjustment!=="PROVIDER_UNDISCLOSED_UNTRANSFORMED_OHLC"||risk.currency!=="KRW")continue;
   if(proof.manifest_sha256!==sourcePin||proof.sample_sha256!==source.sample_sha256||proof.raw_sha256!==source.raw_sha256||proof.source_claim_sha256!==source.source_claim_sha256||proof.source_receipt_sha256!==source.source_receipt_sha256||proof.raw_rows_verified!==300||proof.sibling_hashes_verified!==4||proof.source_date!==date)continue;
   if(receipt.status!=="PASS"||receipt.risk_sha256!==m.risk_sha256||receipt.source_manifest_sha256!==sourcePin||receipt.engine_version!=="3.0.7"||receipt.native_compute_count!==1||receipt.independent_metric_checks!==8||receipt.independent_basis_checks!==8||receipt.provider_calls!==0||receipt.db_writes!==0||!Array.isArray(receipt.network_attempts)||receipt.network_attempts.length!==0||native.native_oracle_checks!==2701||!((adapters["gsquant_observation.py"]==="2e6441caa6d5b827e1b1c3e6c16b577ba74be3fb4b4ac005c6049b9ef4b17f26"&&adapters["incremental_risk.py"]==="a9e49cf3ca9a25e6f74cfc57c8be3cb48a60e69f06c1f87a89c8c0473fd0a39e")||(adapters["gsquant_observation.py"]==="b986efe6382d22b633833052f0a8b376f9243f1761e61831acae34b67042125a"&&adapters["incremental_risk.py"]==="71eebe1c91f6c916d55b2428d660b3fd2f7ff23000ad62fd80a0474bf2a954ca")))continue;
   const symbols=record(risk.symbols);if(Object.keys(symbols).length!==1)continue;
   const verified=verifyRiskRow(code,record(symbols[code]),date,readIncrementalDailySource(date,code,root),source.raw_sha256,2701,1);
   if(verified)result.push(verified);
  }catch{/* failed source isolates this stock */}}
  return result;
 }catch{return [];}
}
export function readObservedRisk(date:string,root=filesRoot()):ObservedRisk|null{
 if(!isBusinessDate(date))return null;
 const rows=readSeedRisk(date,root),extra=readIncrementalRisk(date,root,"005380");
 if(extra&&!rows.some(r=>r.code===extra.code))rows.push(extra);
 for(const row of [...readBatchRisk(date,root),...readPublishedRiskRows(date,root)]){if(!rows.some(r=>r.code===row.code))rows.push(row);}
 if(!rows.length)return null;
 return {basis:date,engine:"GS Quant 3.0.7",rows,validationCount:rows.reduce((n,r)=>n+ (r.validationCount===2701?2701:0),rows.some(r=>r.validationCount===43212)?43212:0),runs:Math.min(...rows.map(r=>r.runs))};
}
export function getObservedRisk(date:string,host:string|null,forwarded:string|null){return isV2ObservationRead(host,forwarded)?readObservedRisk(date):null;}
export type PublicIndexSeries={basis:string;series:{code:"KOSPI"|"KOSDAQ";bars:{date:string;close:number}[]}[]};
export function readPublicIndexSeries(date:string,root=filesRoot()):PublicIndexSeries|null{
 try{
  if(!isBusinessDate(date))return null;
  const all=record(JSON.parse(readPinned(root,"market-indices.json").toString("utf8")));
  if(all.data_date!==date||all.schema!==1||all.source!=="NAVER_FCHART_PUBLIC_INDEX_DAILY"||all.formal!==false||all.fill_eligible!==false)return null;
  const series:PublicIndexSeries["series"]=[];
  for(const code of ["KOSPI","KOSDAQ"] as const){
   const row=record(record(all.symbols)[code]);
   if(row.symbol!==code||row.formal!==false||row.fill_eligible!==false||row.data_date!==date||row.row_count!==300||row.unit!=="index_points"||row.raw_file!=="naver-index-"+code+".raw.xml"||!Array.isArray(row.bars)||row.bars.length!==300)return null;
   const xml=readPinned(root,String(row.raw_file),row.source_raw_sha256).toString("latin1");
   const raw=[...xml.matchAll(/<item data="(\d{8})\|(\d+(?:\.\d+)?)\|(\d+(?:\.\d+)?)\|(\d+(?:\.\d+)?)\|(\d+(?:\.\d+)?)\|(\d+)"\s*\/>/g)];
   if(raw.length!==300||!new RegExp('<chartdata symbol="'+code+'"[^>]*count="300"[^>]*timeframe="day"').test(xml))return null;
   const parsed=raw.map((m,i)=>{const d=m[1].slice(0,4)+"-"+m[1].slice(4,6)+"-"+m[1].slice(6,8),b={time:d,open:Number(m[2]),high:Number(m[3]),low:Number(m[4]),close:Number(m[5]),provider_volume_raw:Number(m[6])};if(!isBusinessDate(d)||d>date||b.close<=0||b.low<=0||b.high<Math.max(b.open,b.close,b.low)||b.low>Math.min(b.open,b.close,b.high)||Object.entries(b).some(([k,v])=>record((row.bars as unknown[])[i])[k]!==v))throw Error("index bar mismatch");return {date:d,close:b.close};});
   if(parsed.at(-1)?.date!==date||parsed[0].date!==row.first_date||parsed.some((v,i)=>i>0&&v.date<=parsed[i-1].date))return null;
   series.push({code,bars:parsed});
  }
  return {basis:date,series};
 }catch{return null}
}
export function getPublicIndexSeries(date:string,host:string|null,forwarded:string|null){return isV2ObservationRead(host,forwarded)?readPublicIndexSeries(date):null;}

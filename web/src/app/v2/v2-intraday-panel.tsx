import "server-only";
import Link from "next/link";
import { headers } from "next/headers";
import { isChartLabLocalHost } from "@/server/chart-lab-local";
import { isCandidateEvidenceSnapshot } from "@/domain/candidate-evidence";
import { isIntradaySnapshot } from "@/domain/intraday";
import { isStockDetailSnapshot } from "@/domain/stocks";
import { isTop2PriceSessionOpen } from "@/domain/top2-intraday-prices";
import { getCandidateEvidenceSnapshot } from "@/server/candidate-evidence";
import { getStockDetailSnapshot } from "@/server/stock-detail";
import { getIntradaySnapshot } from "@/server/intraday";
import { getDailySnapshot } from "@/server/daily-snapshot";
import { isDailySnapshot } from "@/domain/daily";
import { currentTop2PriceSession } from "@/server/toss-top2-intraday-prices";
import { readTossOpenApiConfig } from "@/server/toss-openapi";
import V2MarketWorkbench, { type WorkbenchSymbol } from "./v2-market-workbench";
import styles from "./v2-preview.module.css";
import { getStoredV2Replay,isV2LocalReplay,isV2PublishedObservation,isV2ObservationRead } from "@/server/v2-chart-replay";
import { getStockSearchSnapshot } from "@/server/stock-search";
import { getArchivedKospiRank } from "@/server/v2-discovery";
import { getPublicMarketObservation,getPublicDailyReplay,getPublicInvestorFlow,getPublicMinuteReplay,getPublicIndexSeries } from "@/server/v2-public-observation";
import {readCspEvidence} from "@/server/v2-evidence-replay";
import {getStoredMinute} from "@/server/v2-stored-minute";
import {getIntradayLatencyEvidence} from "@/server/v2-latency-evidence";
import V2LatencyPanel from "./v2-latency-panel";
import {projectV2Daily,projectV2Minute} from "@/domain/v2-chart-wire";

export default async function V2IntradayPanel({ date, latestDate, requestedStock,requestedChart }: { date: string; latestDate: string | null; requestedStock: string | null; requestedChart:"minute"|null }) {
 const now=new Date();
 const h=await headers();
 const chartAllowed=isChartLabLocalHost(h.get("host"),h.get("x-forwarded-host"));
 const safe=async(fn:()=>unknown)=>Promise.resolve().then(fn).catch(()=>null);
 const [raw,batchRaw,dailyRaw]=await Promise.all([safe(()=>getCandidateEvidenceSnapshot(date,8)),safe(()=>getIntradaySnapshot(date,now)),safe(()=>getDailySnapshot(date))]);
 const candidates=isCandidateEvidenceSnapshot(raw,date)?raw.rows.filter(r=>r.selected).slice(0,2):[];
 const daily=isDailySnapshot(dailyRaw,date)?dailyRaw:null;
 const batches=isIntradaySnapshot(batchRaw,date)?batchRaw.batches:null;
 const replayEvidence=readCspEvidence(date,h.get("host"),h.get("x-forwarded-host"));
 const latency=getIntradayLatencyEvidence(date,h.get("host"),h.get("x-forwarded-host"));
 const localDiscovery=isV2LocalReplay(h.get("host"),h.get("x-forwarded-host"));
 const published=isV2PublishedObservation(h.get("host"),h.get("x-forwarded-host"));
 const discovery=isV2ObservationRead(h.get("host"),h.get("x-forwarded-host"));
 const topCodes=candidates.map(r=>r.stock_code);
 const publicMarket=getPublicMarketObservation(date,h.get("host"),h.get("x-forwarded-host"));
 const indices=getPublicIndexSeries(date,h.get("host"),h.get("x-forwarded-host"));
 const archivedRank=getArchivedKospiRank(date,h.get("host"),h.get("x-forwarded-host"));
 const rank=publicMarket&&(!archivedRank||publicMarket.basis>=archivedRank.basis)?{source:"NAVER" as const,basis:publicMarket.basis,count:publicMarket.count,observedRows:publicMarket.observedRows,rows:publicMarket.stocks.map(({code,name,turnover,change})=>({code,name,turnover,change}))}:archivedRank;
 const selectedSearch=discovery&&requestedStock&&/^\d{6}$/.test(requestedStock)&&!topCodes.includes(requestedStock)?await safe(()=>getStockSearchSnapshot(date,requestedStock,8)):null;
 const publicExtra=publicMarket?.stocks.find(r=>r.code===requestedStock&&!topCodes.includes(r.code));
 const extra=(selectedSearch as ReturnType<typeof getStockSearchSnapshot>|null)?.items?.find(r=>r.stock_code===requestedStock)??(publicExtra?{stock_code:publicExtra.code,stock_name:publicExtra.name}:null);
 const entries=extra?[...candidates,{stock_code:extra.stock_code,stock_name:extra.stock_name}]:candidates;
 const symbols:WorkbenchSymbol[]=await Promise.all(entries.map(async row=>{
   const d=await safe(()=>getStockDetailSnapshot(date,row.stock_code));
   const detail=isStockDetailSnapshot(d,date,row.stock_code)?d:null;
   const prices=(detail?.recent_volume_days.items??[]).filter(v=>v.business_date<=date&&v.close_price!==null&&v.close_price>0).map(v=>({date:v.business_date,close:v.close_price!,volume:v.volume})).sort((a,b)=>a.date.localeCompare(b.date));
   const refs=detail?.investor_flow_tabs;
   const publicFlow=getPublicInvestorFlow(date,row.stock_code,h.get("host"),h.get("x-forwarded-host"));
   const storedFlows=(refs?.retail_foreign_institution??[]).filter(f=>f.business_date<=date).map(f=>({date:f.business_date,foreign:f.foreign,institution:f.institution,individual:f.individual})).sort((a,b)=>b.date.localeCompare(a.date));
   const usePublicFlow=!!publicFlow&&(!storedFlows.length||publicFlow.basis>=storedFlows[0].date);
   const observed=getPublicDailyReplay(date,row.stock_code,h.get("host"),h.get("x-forwarded-host"));
   const archived=getStoredV2Replay(date,row.stock_code,h.get("host"),h.get("x-forwarded-host"));
   const best=observed&&(!archived||observed.basis>=archived.basis)?observed:archived;
   return {code:row.stock_code,name:row.stock_name,prices,flows:usePublicFlow?publicFlow.rows:storedFlows,flowUnit:usePublicFlow?"주":refs?.volume_unit??"주",priceSource:detail?.recent_volume_days.source??null,flowSource:usePublicFlow?publicFlow.source:refs?.source??null,currentMinute:published?getStoredMinute(date,row.stock_code,h.get("host"),h.get("x-forwarded-host")):null,minute:projectV2Minute(getPublicMinuteReplay(date,row.stock_code,h.get("host"),h.get("x-forwarded-host"))),replay:projectV2Daily(best)};
 }));
 const configured=published&&readTossOpenApiConfig().configured&&date===latestDate;
 const session=configured?currentTop2PriceSession(date,now):null;
 const live=false;
 const stamp=(x:string)=>new Intl.DateTimeFormat("ko-KR",{hour:"2-digit",minute:"2-digit",timeZone:"Asia/Seoul",hourCycle:"h23"}).format(new Date(x));
 return <section className={styles.intradayDeck} data-v2-intraday-panel="true" data-v2-live-enabled={String(live)} aria-label="장중·실시간">
  <V2MarketWorkbench key={date+":"+requestedStock} date={date} symbols={symbols} topCodes={topCodes} initialCode={symbols.some(s=>s.code===requestedStock)?requestedStock:null} initialChart={requestedChart} discoveryEnabled={discovery} collectionEnabled={localDiscovery} publishedReadOnly={published} rank={rank} indices={indices} session={session} live={live} canOverlap={daily?.market_commentary?.same_day_report_status?.can_overlap_intraday_market_top??false} chartHref={chartAllowed?"/daily/"+date+"/chart":null}/>
  {latency&&<V2LatencyPanel evidence={latency}/>}
  <div className={styles.intradayLower}><section data-v2-intraday-batches="true" className={styles.ledger}><div className={styles.sectionHead}><div><span className={styles.eyebrow}>SESSION / REPORT LOG</span><h2>장중 리포트 기록</h2></div><span className={styles.count}>{batches===null?"미확인":batches.length+"회"}</span></div>
   {batches?.length?<div className={styles.logTable}><table><thead><tr><th>수집 시각(KST)</th><th>상태</th><th>리포트</th><th>종목</th></tr></thead><tbody>{batches.map((r,i)=><tr key={i}><td>{stamp(r.created_at)}</td><td>{r.status_label}</td><td>{r.report_count}</td><td>{r.stock_count}</td></tr>)}</tbody></table></div>:<p className={styles.muted}>{batches===null?"저장 기록 조회 실패":"선택일 저장된 장중 리포트 기록 없음"}</p>}
  {replayEvidence?.rows.length?<details className={styles.secondaryDetails}><summary>실제 기록시각 재생 (배치 기록 별개)</summary><div className={styles.logTable}><table><thead><tr><th>기록 시각</th><th>리포트</th><th>요약</th><th>뉴스</th></tr></thead><tbody>{replayEvidence.rows.map((r,i)=><tr key={i}><td>{r.as_of.slice(0,10)} {r.as_of.slice(11,16)}</td><td>{r.reports}</td><td>{r.summaries}</td><td>{r.news_evidence}</td></tr>)}</tbody></table></div><p className={styles.muted}>CSP 기록시각 재생 · 예약 배치 성공으로 추정하지 않음</p></details>:null}</section><section className={styles.ledger}><div className={styles.sectionHead}><div><span className={styles.eyebrow}>REFERENCE</span><h2>시장 상세</h2></div></div><div className={styles.links}><Link href={"/v2?date="+date+"&view=rotation"} prefetch={false}>산업 순환매 ↗</Link><Link href={"/v2?date="+date+"&view=etf"} prefetch={false}>ETF ↗</Link><Link href={"/v2?date="+date+"&view=observations"} prefetch={false}>관찰 원장 ↗</Link><Link href={"/daily/"+date+"/intraday"} prefetch={false}>장중 리포트 ↗</Link></div></section></div>
 </section>;
}

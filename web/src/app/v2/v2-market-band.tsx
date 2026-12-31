import "server-only";
import {headers} from "next/headers";
import {getPublicIndices,getObservedMarketFlow} from "@/server/v2-public-observation";
import { type DailySnapshot } from "@/domain/daily";
import styles from "./v2-preview.module.css";

const num=(v:number|null|undefined)=>v==null?"—":new Intl.NumberFormat("ko-KR").format(v);
const signed=(v:number)=> (v>0?"+":"")+v.toFixed(2)+"%";
const flow=(v:number)=> (v>0?"+":"")+(Math.abs(v)>=1e12?(v/1e12).toLocaleString("ko-KR",{minimumFractionDigits:2,maximumFractionDigits:2})+"조":Math.abs(v)>=1e8?(v/1e8).toLocaleString("ko-KR",{minimumFractionDigits:1,maximumFractionDigits:1})+"억":num(v)+"원");
export default async function V2MarketBand({date,daily,latestDate}:{date:string;daily:DailySnapshot|null;latestDate:string|null}){
 const indices=daily?.toss_context.indices.filter(i=>i.business_date===date)??[];
 const h=await headers();const publicIndices=getPublicIndices(date,h.get("host"),h.get("x-forwarded-host"));
 const observedFlow=getObservedMarketFlow(date,h.get("host"),h.get("x-forwarded-host"));
 const flowRows=daily?.toss_investor_flow.snapshot_date===date?daily.toss_investor_flow.market_flows:[];
 const foreignRow=flowRows.find(f=>f.market_label==="KOSPI"&&f.investor_label==="외국인");
 const foreign=foreignRow?.amount_unit==="원"?foreignRow.net_buy_amount??null:null;
 const institutionRow=flowRows.find(f=>f.market_label==="KOSPI"&&f.investor_label==="기관");
 const institution=institutionRow?.amount_unit==="원"?institutionRow.net_buy_amount??null:null;
 const kospi=indices.find(x=>x.index_series==="KOSPI"||x.index_name==="코스피")?.change_percent??publicIndices?.rows.find(x=>x.name==="코스피")?.change??null;
 const kosdaq=indices.find(x=>x.index_series==="KOSDAQ"||x.index_name==="코스닥")?.change_percent??publicIndices?.rows.find(x=>x.name==="코스닥")?.change??null;
 const news=daily?.news_observation_summary;
 const domestic=<div className={styles.marketMetric}><span>국내 지수 · 선택일</span>{indices.length?<div className={styles.indexValues}>{indices.map((i,j)=><p key={j}><b>{i.index_name||i.index_series}</b> {num(i.close_index)} <span className={(i.change_percent??0)<0?styles.down:styles.up}>{i.change_percent==null?"—":signed(i.change_percent)}</span></p>)}</div>:publicIndices?<div data-v2-public-index-basis={publicIndices.basis} className={styles.indexValues}>{publicIndices.rows.map(x=><p key={x.name}><b>{x.name}</b> {num(x.close)} <span className={x.change<0?styles.down:styles.up}>{signed(x.change)}</span></p>)}<small>네이버 공개 지수 관측 · {publicIndices.basis}</small></div>:<><strong className={styles.unavailable}>미확인</strong><p>당일 저장 종가 없음</p></>}</div>;
 const flows=<div className={styles.marketMetric}><span>코스피 투자자 수급 · 선택일</span>{foreign!==null||institution!==null?<div className={styles.indexValues}><p><b>외국인</b> {foreign===null?"미확인":flow(foreign)}</p><p><b>기관</b> {institution===null?"미확인":flow(institution)}</p></div>:observedFlow?<div className={styles.indexValues} data-v2-market-flow-basis={observedFlow.basis} data-v2-market-flow-formal="false"><p><b>외국인</b> {flow(observedFlow.foreign)}</p><p><b>기관</b> {flow(observedFlow.institution)}</p><small>Toss 장후 관측 {observedFlow.sourceUpdatedAt.slice(11,16)} · 정식 대사 HOLD</small></div>:<><strong className={styles.unavailable}>미확인</strong><p>당일 저장 수급 없음</p></>}</div>;
 return <section data-v2-market="true" className={styles.marketBand} aria-label="시장 한눈에"><div className={styles.marketBandHead}><strong>시장 한눈에</strong><span>{date} · 당일값 우선 / 과거값 별도</span></div><div className={styles.market}>
   <>{domestic}{flows}</>
   <div className={styles.marketMetric}><span>당일 리포트</span><strong>{daily?num(daily.report_count):"—"}<small> 건</small></strong><p>{daily?num(daily.summary_stock_count)+"종목":"집계 미확인"}</p></div>
   <div className={styles.marketMetric}><span>뉴스 직접 연결</span><strong>{news?.available?num(news.direct_count):"—"}<small> 건</small></strong><p>{news?.available?news.display_label:"저장 자료 없음"}</p></div>
 </div></section>;
}

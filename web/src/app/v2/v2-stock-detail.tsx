import "server-only";
import Link from "next/link";
import {headers} from "next/headers";
import {isStockDetailSnapshot} from "@/domain/stocks";
import {targetOutcomeLabel} from "@/domain/target-observation";
import {getStockDetailSnapshot} from "@/server/stock-detail";
import {getPublicDailyReplay,getPublicInvestorFlow,getPublicMarketObservation,getObservedRisk} from "@/server/v2-public-observation";
import styles from "./v2-preview.module.css";
import {RiskPanel} from "./v2-risk-panel";

const n=(x:number|null|undefined)=>x==null?"미확인":x.toLocaleString("ko-KR",{maximumFractionDigits:2});
const signed=(x:number|null|undefined)=>x==null?"미확인":(x>0?"+":"")+n(x);
const money=(x:number|null|undefined)=>x==null?"미확인":n(x)+"원";
const safeUrl=(v:string|null)=>{try{const u=new URL(v??"");return u.protocol==="https:"?u.href:undefined;}catch{return undefined}};
const href=(date:string,view:string,stock?:string)=>"/v2?"+new URLSearchParams({date,view,...(stock?{stock}:{})});
function Empty({children}:{children:React.ReactNode}){return <div className={styles.empty}>{children}</div>;}
export default async function V2StockDetail({date,code}:{date:string;code:string|null}){
 if(!code||!/^\d{6}$/.test(code))return <section className={styles.ledger}><h2>종목 선택</h2><Empty>정확한 종목을 선택하세요.</Empty><div className={styles.links}><Link href={href(date,"stocks")}>전체 리포트 종목 ↗</Link><Link href={href(date,"intraday")}>종목 검색 ↗</Link></div></section>;
 let raw:unknown=null;try{raw=getStockDetailSnapshot(date,code)}catch{}
 const d=isStockDetailSnapshot(raw,date,code)?raw:null;
 if(!d)return <Empty>선택 종목 자료를 확인하지 못했습니다. 종목 탐색에서 공개 일봉을 개별 수집할 수 있습니다.</Empty>;
 const h=await headers(),naver=getPublicDailyReplay(date,code,h.get("host"),h.get("x-forwarded-host")),flow=getPublicInvestorFlow(date,code,h.get("host"),h.get("x-forwarded-host")),rank=getPublicMarketObservation(date,h.get("host"),h.get("x-forwarded-host"));
 const risk=getObservedRisk(date,h.get("host"),h.get("x-forwarded-host")),riskRow=risk?.rows.find(r=>r.code===code);
 const formal=d.market_reference?.business_date===date?d.market_reference:null;
 const q=(rank?.basis===date||!formal)?rank?.stocks.find(x=>x.code===code):undefined,last=(naver?.basis===date||!formal)?naver?.bars.at(-1):undefined,prev=naver?.bars.at(-2),change=last&&prev?(last.close/prev.close-1)*100:null;
 const targets=d.reports.map(r=>r.target_price_value).filter((x):x is number=>x!==null),
 storedFlow=d.investor_flow_tabs.retail_foreign_institution.filter(x=>x.business_date<=date).sort((a,b)=>b.business_date.localeCompare(a.business_date))[0],latestFlow=flow&&(!storedFlow||flow.basis>=storedFlow.business_date)?flow.rows[0]:undefined;
 const price=last?.close??formal?.close_price??null;
 const dataSource=last?"NAVER":formal?"TOSS":"NONE";
 const targetsText=targets.length?(Math.min(...targets)===Math.max(...targets)?money(targets[0]):money(Math.min(...targets))+" ~ "+money(Math.max(...targets))):"미확인";
 return <div className={styles.secondaryStack} data-v2-stock-detail={code}>
  <section className={styles.ledger}><div className={styles.sectionHead}><div><span className={styles.eyebrow}>STOCK / RESEARCH</span><h2>{d.stock_name??code} <small className={styles.ticker}>{code}</small></h2></div><Link className={styles.detailLink} href={href(date,"intraday",code)} prefetch={false}>일봉·분봉 차트 ↗</Link></div>
   <p className={styles.secondaryBasis}>선택일 {date} · 리포트 {d.report_evidence.message??d.report_evidence.status} · 뉴스 {d.news_observation_detail.display_label}</p>
   <div className={styles.stockDetailMetrics}>
    <div data-v2-detail-price-source={dataSource}><small>{last?"네이버 공개 일봉 관측":formal?"Toss 저장 가격":"현재 가격"}</small><strong>{money(price)}</strong><span>{last?naver!.basis:formal?.business_date??"선택일 미확인"}{last&&change!=null?" · "+signed(change)+"%":""}</span></div>
    <div><small>증권사 제시 목표가</small><strong>{targetsText}</strong><span>원문에 값이 있는 {targets.length}건 · 추천/확정가격 아님</span></div>
    <div><small>일별 거래대금 관측</small><strong>{q?money(q.turnover):money(formal?.turnover)}</strong><span>{q?"네이버 KOSPI 상위 관측 · "+rank!.basis:formal?"Toss 저장 "+formal.business_date:"선택 자료 미확인"}</span></div>
    <div><small>선택일 저장 리포트</small><strong>{d.reports.length}건</strong><span>{d.report_evidence.message??"원문 목록 기준"}</span></div>
   </div>
  </section>
  <div className={styles.stockDetailGrid}>
   <section className={styles.ledger}><div className={styles.sectionHead}><div><span className={styles.eyebrow}>REPORT / BROKER</span><h2>리포트 원문과 의견</h2></div><span className={styles.count}>{d.reports.length}건</span></div>
    {d.reports.length?<div className={styles.secondaryTable}><table><thead><tr><th>증권사·제목</th><th>목표가</th><th>표기 의견</th></tr></thead><tbody>{d.reports.map((r,i)=><tr key={i} data-v2-report-row="true"><td><b>{r.broker_name}</b><small>{r.published_at.replace("T"," ").slice(0,16)}</small>{safeUrl(r.source_url)?<a href={safeUrl(r.source_url)} rel="noopener noreferrer" target="_blank">{r.title_display||r.title} ↗</a>:<span>{r.title_display||r.title}</span>}</td><td>{r.target_price_display}</td><td>{r.opinion_display}</td></tr>)}</tbody></table></div>:<Empty>{d.report_empty_state??"선택일 저장 리포트 없음"}</Empty>}
   </section>
   <section className={styles.ledger} data-v2-news-evidence="true"><div className={styles.sectionHead}><div><span className={styles.eyebrow}>NEWS / LINEAGE</span><h2>뉴스 관찰 근거</h2></div><span className={styles.count}>{d.news_observation_detail.display_label}</span></div><div className={styles.pricePair}><div><span>직접 연결</span><strong>{n(d.news_observation_detail.direct_count)}건</strong></div><div><span>주의 관측</span><strong>{n(d.news_observation_detail.caution_count)}건</strong></div></div>
    <p className={styles.muted}>{d.news_observation_detail.connection_reason??d.news_observation_detail.reason}</p>
    {d.news_observation_detail.news_digest?.length?<ul className={styles.list}>{d.news_observation_detail.news_digest.map((r,i)=><li key={i}><b>{r.label}</b><small>{r.date} · {r.evidence_label} · {r.lineage_label}</small></li>)}</ul>:d.news_observation_detail.top_titles?.length?<ul className={styles.list}>{d.news_observation_detail.top_titles.map((r,i)=><li key={i}>{r}</li>)}</ul>:<Empty>연결 근거 미확인</Empty>}
   </section>
  </div>
  <div className={styles.stockDetailGrid}>
   <section className={styles.ledger}><div className={styles.sectionHead}><div><span className={styles.eyebrow}>TARGET / HISTORY</span><h2>목표가 변경·사후 관측</h2></div><span className={styles.count}>{d.target_journey.items.length}건</span></div><p className={styles.muted}>{d.target_journey.notice} · {d.target_journey.price_basis}</p>
    {d.target_journey.items.length?<div className={styles.secondaryTable}><table><thead><tr><th>리포트일 / 증권사</th><th>목표가</th><th>사후 상태</th></tr></thead><tbody>{d.target_journey.items.map((r,i)=><tr key={i}><td>{r.report_date}<small>{r.broker_name}</small></td><td>{r.target_price_display}<small>{r.revision_direction_label??"변경 미확인"}</small></td><td>{r.observation?targetOutcomeLabel(r.observation):r.status==="hit"?"달성 관측":r.status==="in_progress"?"진행 관측":"가격 검증 대기"}<small>{r.observed_through?"관측 "+r.observed_through:"관측일 미확인"}</small></td></tr>)}</tbody></table></div>:<Empty>목표가 관련 검증된 이전 관찰 없음</Empty>}
   </section>
   <section className={styles.ledger}><div className={styles.sectionHead}><div><span className={styles.eyebrow}>INVESTOR / CLASSIFICATION</span><h2>수급 및 관련 분류</h2></div></div>
    <p className={styles.secondaryBasis}>{latestFlow?"네이버 KRX 순매수 수량(주) · "+latestFlow.date:storedFlow?"저장 수급 · "+storedFlow.business_date+" · "+d.investor_flow_tabs.volume_unit:"수급 관측 미확인"}</p>
    {(latestFlow||storedFlow)&&<div className={styles.stockFlowMini}>{[["외국인",latestFlow?.foreign??storedFlow?.foreign],["기관",latestFlow?.institution??storedFlow?.institution],["개인",latestFlow?.individual??storedFlow?.individual]].map(([label,val])=><div key={String(label)}><span>{label}</span><b className={typeof val==="number"?val>0?styles.gain:val<0?styles.loss:"":""}>{signed(typeof val==="number"?val:null)}</b></div>)}</div>}
    {d.related_context.categories.length?<ul className={styles.list}>{d.related_context.categories.map(r=><li key={r.public_category_id}><b>{r.category_label} · {r.category_display_name}</b><small>{r.display}</small>{r.related_etfs.length>0&&<small>{r.related_etfs.map(e=>e.etf_name).join(" · ")}</small>}</li>)}</ul>:<p className={styles.muted}>관련 저장 분류 미확인</p>}
    <div className={styles.links}><Link href={href(date,"intraday",code)} prefetch={false}>수급 10일·차트 확장 ↗</Link><Link href={href(date,"rotation")} prefetch={false}>토스 산업 순위 ↗</Link></div>
   </section>
  </div>
  {risk&&riskRow&&<RiskPanel row={riskRow} source={risk}/>}
  <details className={styles.secondaryDetails}><summary>기준·출처·정식 저장 공백</summary><p>공개 일봉·호가 관측은 비교·복기용이며 공식 종가 대사 및 모의체결 판정으로 대체하지 않습니다.</p><ul className={styles.list}>{Object.entries(d.value_context).map(([key,val])=><li key={key}>{key} · {Array.isArray(val)?val.join(", "):String(val??"미확인")}</li>)}</ul><p><Link href={"/daily/"+date+"/stocks/"+code} prefetch={false}>기존 상세 원문 ↗</Link></p></details>
 </div>;
}

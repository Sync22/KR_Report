import "server-only";
import {headers} from "next/headers";
import {getPublicMarketObservation,getObservedRisk,getPublicDailySource,getPublicInvestorFlow} from "@/server/v2-public-observation";
import {isV2PublishedObservation} from "@/server/v2-chart-replay";
import {readCspEvidence} from "@/server/v2-evidence-replay";
import V2StockDetail from "./v2-stock-detail";
import {RiskComparison} from "./v2-risk-panel";
import Link from "next/link";
import type {ArchiveSnapshot} from "@/domain/archive";
import type {DailySnapshot} from "@/domain/daily";
import {isEtfTrendSnapshot} from "@/domain/market";
import {isObservationSummarySnapshot,isBacktestObservationSnapshot} from "@/domain/observation";
import {targetOutcomeLabel} from "@/domain/target-observation";
import {getEtfTrendSnapshot} from "@/server/etf-trend";
import {getObservationSummarySnapshot} from "@/server/observation-summary";
import {getBacktestObservationSnapshot} from "@/server/backtest-observation";
import {periods,readSectorBoard,sectorFilters,type SectorQuery} from "@/server/toss-sectors";
import styles from "./v2-preview.module.css";

export const secondaryTitles={archive:"리서치 아카이브",rotation:"산업 순환매",etf:"ETF 흐름",observations:"관찰·복기",stocks:"전체 리포트 종목",stock:"종목 상세"} as const;
export type SecondaryView=keyof typeof secondaryTitles;
const fmt=(n:unknown)=>typeof n==="number"&&Number.isFinite(n)?n.toLocaleString("ko-KR"):"—";
const pct=(n:unknown)=>typeof n==="number"&&Number.isFinite(n)?(n>0?"+":"")+n.toFixed(2)+"%":"—";
const money=(n:unknown)=>typeof n==="number"&&Number.isFinite(n)?(n/1e8).toLocaleString("ko-KR",{maximumFractionDigits:1})+"억":"—";
const tone=(n:unknown)=>typeof n==="number"&&n>0?styles.gain:typeof n==="number"&&n<0?styles.loss:"";
const href=(date:string,view:string,extra:Record<string,string>={})=>"/v2?"+new URLSearchParams({date,view,...extra});
function CodeLink({code,name,date}:{code:unknown;name:unknown;date:string}){
 return typeof code==="string"&&/^\d{6}$/.test(code)?<Link href={href(date,"intraday",{stock:code})} prefetch={false}><b>{String(name??code)}</b><small>{code}</small></Link>:<b>{String(name??"미확인")}</b>;
}
function Empty({children}:{children:React.ReactNode}){return <div className={styles.empty}>{children}</div>;}
function SectionHead({kicker,title,detail}:{kicker:string;title:string;detail?:string}){return <div className={styles.sectionHead}><div><span className={styles.eyebrow}>{kicker}</span><h2>{title}</h2></div>{detail&&<span className={styles.count}>{detail}</span>}</div>;}
function EvidenceTable({head,children}:{head:string[];children:React.ReactNode}){return <div className={styles.secondaryTable}><table><thead><tr>{head.map(h=><th key={h} scope="col">{h}</th>)}</tr></thead><tbody>{children}</tbody></table></div>;}
function Archive({archive,date}:{archive:ArchiveSnapshot|null;date:string}){
 if(!archive)return <Empty>아카이브를 확인하지 못했습니다.</Empty>;
 const max=Math.max(1,...archive.dates.map(x=>x.report_count));
 return <section className={styles.ledger}><SectionHead kicker="ARCHIVE / DATE" title="거래일별 연구 자료" detail={archive.date_count+"일"}/>
  <p className={styles.muted}>리포트·요약·뉴스는 각각의 저장 수이며, 수치가 동일할 필요는 없습니다. 날짜를 선택하면 해당 리서치로 이동합니다.</p>
  <EvidenceTable head={["기준일","리포트","요약 종목","뉴스 관찰","분류 기준"]}>{archive.dates.map(r=><tr key={r.business_date} data-v2-archive-date={r.business_date}><td><Link href={"/v2?date="+r.business_date} prefetch={false}><b>{r.business_date}</b>{r.business_date===date&&<small>현재 선택일</small>}</Link></td><td><span className={styles.miniCount}><i style={{width:r.report_count/max*100+"%"}}/>{fmt(r.report_count)}</span></td><td>{fmt(r.summary_stock_count)}</td><td>{fmt(r.news_observation_count)}</td><td>{r.category_mapping.label}{r.report_evidence?.message&&<small>{r.report_evidence.message}</small>}</td></tr>)}</EvidenceTable>
 </section>;
}
async function Stocks({daily,date}:{daily:DailySnapshot|null;date:string}){
 if(!daily)return <Empty>선택일 리포트 집계 확인하지 못했습니다.</Empty>;
 const h=await headers(),host=h.get("host"),forwarded=h.get("x-forwarded-host");
 const rows=daily.stocks.map(r=>{
  const code=r.stock_code&&/^\d{6}$/.test(r.stock_code)?r.stock_code:null;
  return {r,code,price:code?getPublicDailySource(date,code,host,forwarded):null,flow:code?getPublicInvestorFlow(date,code,host,forwarded):null};
 });
 const priced=rows.filter(v=>v.price?.basis===date).length,flowed=rows.filter(v=>v.flow?.basis===date).length;
 return <section className={styles.ledger}><SectionHead kicker="RESEARCH / UNIVERSE" title="전체 리포트 종목" detail={rows.length+"종"}/>
 <p className={styles.muted}>리포트 집계 종목 전체. 종목명을 누르면 V2 차트·수급, 상세를 누르면 근거 자료로 이동합니다.</p>
 <p className={styles.secondaryBasis} data-v2-stock-public-coverage={priced+":"+flowed}>공개 원본 관측 당일 일봉 {priced}/{rows.length} · 수급 {flowed}/{rows.length} · 기존 정식 시장자료는 별도 보존, 공개 수급 단위 주.</p>
 {rows.length?<EvidenceTable head={["종목","리포트 수","증권사","목표가","정식 종가","공개 관측 종가","외국인 / 기관 / 개인","상세"]}>{rows.map(({r,code,price,flow},i)=>{
   const latest=flow?.rows[0];
   return <tr key={code??i} data-v2-stock-row="true" data-stock-public={price?.basis===date?"current":"unverified"} data-flow-public={flow?.basis===date?"current":"unverified"}>
    <td><CodeLink date={date} code={code} name={r.stock_name}/></td><td>{fmt(r.mention_count)}</td><td>{r.broker_display}</td><td>{fmt(r.target_price_min)}{r.target_price_max!==r.target_price_min?" ~ "+fmt(r.target_price_max):""}</td><td>{r.market_reference?.business_date===date?fmt(r.market_reference.close_price):"미확인"}</td>
    <td>{price?.basis===date?<><b>{fmt(price.bars.at(-1)?.close)}원</b><small>네이버 · {price.basis.slice(5)}</small></>:"미확인"}</td>
    <td>{latest?.date===date?<><span className={tone(latest.foreign)}>{fmt(latest.foreign)}</span>{" / "}<span className={tone(latest.institution)}>{fmt(latest.institution)}</span>{" / "}<span className={tone(latest.individual)}>{fmt(latest.individual)}</span><small>KRX 주</small></>:"미확인"}</td>
    <td>{code?<Link href={href(date,"stock",{stock:code})} prefetch={false}>상세 ↗</Link>:"?"}</td></tr>})}</EvidenceTable>:<Empty>해당일 리포트 집계 없음. 공시/수집 부재와 구분합니다.</Empty>}
 </section>;
}
function Rotation({date,query}:{date:string;query:SectorQuery}){
 const f=sectorFilters(query);let b:ReturnType<typeof readSectorBoard>|null=null;
 try{b=readSectorBoard(f);}catch{}
 const change=(key:string,value:string)=>href(date,"rotation",{...f,[key]:value});
 const max=Math.max(.001,...(b?.rows??[]).slice(0,8).map(x=>Math.abs(x.changeRate??0)));
 return <section className={styles.ledger} data-v2-sector-market={f.market} data-v2-sector-period={f.period}><SectionHead kicker="INDUSTRY / ROTATION" title="토스 산업 순위" detail={b?b.rows.length+"개":"저장본 미확인"}/>
 <div className={styles.filterLine}><div>{Object.entries({KR:"국내",US:"미국"}).map(([k,v])=><Link key={k} aria-current={f.market===k?"true":undefined} href={change("market",k)} prefetch={false}>{v}</Link>)}</div><div>{Object.entries(periods).map(([k,v])=><Link key={k} aria-current={f.period===k?"true":undefined} href={change("period",k)} prefetch={false}>{v}</Link>)}</div><div>{Object.entries({TOP_GAINERS:"등락률",MARKET_TRADING_AMOUNT:"거래대금"}).map(([k,v])=><Link key={k} aria-current={f.sort===k?"true":undefined} href={change("sort",k)} prefetch={false}>{v}</Link>)}</div></div>
 {!b?<Empty>이 시장·기간의 검증된 저장 순위를 발견하지 못했습니다.</Empty>:<>
 <p className={styles.secondaryBasis}>현지 거래일 {b.tradingDate??"미확인"} · 수집 {new Date(b.fetchedAt).toLocaleString("ko-KR",{timeZone:"Asia/Seoul"})} KST · 선택 리포트 날짜 {date}와 독립 · 저장 관측</p>
 {b.rows.length?<><div className={styles.secondaryHighlights}>{b.rows.slice(0,6).map(r=><div key={r.sectorId} className={styles.sectorMini}><small>{r.rank}위 · {periods[f.period as keyof typeof periods]}</small><b>{r.name}</b><strong className={tone(r.changeRate)}>{pct(r.changeRate==null?null:r.changeRate*100)}</strong><span className={styles.sparkTrack}><i style={{width:r.changeRate==null?"0":Math.min(100,Math.abs(r.changeRate)/max*100)+"%",background:r.changeRate!=null&&r.changeRate<0?"#346ab2":"#b4483f"}}/></span><small>기간 거래대금 {money(r.tradingAmount)}</small></div>)}</div>
 <EvidenceTable head={["순위","산업","등락률","거래대금","1일 / 1주 / 1개월 / 3개월 / 6개월 / 1년","구성 근거"]}>{b.rows.map(r=><tr key={r.sectorId} data-v2-sector-row={r.sectorId}><td>{r.rank}</td><td><b>{r.name}</b></td><td className={tone(r.changeRate)}>{pct(r.changeRate==null?null:r.changeRate*100)}</td><td>{money(r.tradingAmount)}</td><td><span className={styles.rankCompare}>{Object.keys(periods).map(k=><span key={k}>{b!.comparisons.get(k)?.get(r.sectorId)?.rank??"—"}</span>)}</span></td><td><details><summary>{b!.members.has(r.sectorId)?"종목 "+b!.members.get(r.sectorId)!.length+" · ETF "+(b!.etfs.get(r.sectorId)?.length??"미수집"):"구성 미수집"}</summary>{b!.summaries.get(r.sectorId)&&<p>{b!.summaries.get(r.sectorId)}</p>}{b!.members.get(r.sectorId)?.length?<div className={styles.secondaryMembers}>{b!.members.get(r.sectorId)!.map(s=><span key={s.symbol}>{f.market==="KR"&&/^\d{6}$/.test(s.symbol)?<Link href={href(date,"intraday",{stock:s.symbol})} prefetch={false}>{s.name} ({s.symbol})</Link>:s.name+" ("+s.symbol+")"}</span>)}</div>:null}{b!.etfs.get(r.sectorId)?.length?<p>ETF · {b!.etfs.get(r.sectorId)!.map(s=>s.name).join(" · ")}</p>:null}</details></td></tr>)}</EvidenceTable></>:<Empty>공급자가 해당 기간 빈 순위를 반환했습니다.</Empty>}
 <p className={styles.muted}>대·중분류 최대 100개 · 원화 환산 · 중복 소속 가능. 기간별 비교나 구성 자료는 동일 수집 회차에 확인된 것만 표시합니다.</p></>}
 <div className={styles.links}><Link href={"/daily/"+date+"/rotation"} prefetch={false}>기존 산업 상세·업종 테마 위치도 ↗</Link></div>
 </section>;
}
async function Etf({date}:{date:string}){
 const h=await headers();const publicObs=getPublicMarketObservation(date,h.get("host"),h.get("x-forwarded-host"));
 let raw:unknown=null;try{raw=getEtfTrendSnapshot(date,5);}catch{}
 const data=isEtfTrendSnapshot(raw,date)?raw:null;
 if(!data&&!publicObs)return <Empty>ETF 저장 흐름을 검증하지 못했습니다.</Empty>;
 const days=data?.items??[],latest=days.find(d=>d.business_date===data?.reference_date)??days[0],rows=latest?.top_etfs_by_turnover??[];
 return <div className={styles.secondaryStack}>{publicObs&&<section className={styles.ledger} data-v2-public-etf-basis={publicObs.basis}><SectionHead kicker="ETF / NAVER PUBLIC" title="네이버 코스피 ETF 거래대금 Top10" detail={publicObs.basis}/><p className={styles.secondaryBasis}>공개 종가 관측 · 코스피 거래대금 정렬 상위 {publicObs.observedRows}행에서 ETF 분리 · 공급자 기록 시각과 정식 종가 대사 별개</p><EvidenceTable head={["ETF","관측 종가","등락률","거래대금","공급자 전체 순위"]}>{publicObs.etfs.map((r,i)=><tr key={r.code} data-v2-public-etf-row="true"><td><b>{r.name}</b><small>{r.code}</small></td><td>{fmt(r.price)}</td><td className={tone(r.change)}>{pct(r.change)}</td><td>{money(r.turnover)}</td><td>{r.providerRank}위</td></tr>)}</EvidenceTable></section>}<section className={styles.ledger}><SectionHead kicker="ETF / CAPITAL FLOW" title="Toss ETF 저장 거래대금" detail={data?.exact_date_available?"선택일 저장":"이전 저장 / 미확인"}/><p className={styles.secondaryBasis}>선택일 {date} · 저장 기준일 {data?.reference_date??"없음"} · {data?.notice??"Toss 저장본 미확인"}</p>
 {rows.length?<EvidenceTable head={["ETF","저장 종가","등락률","거래대금",...days.filter(d=>d!==latest).map(d=>d.business_date.slice(5))]}>{rows.map((r,i)=><tr key={String(r.etf_code??i)} data-v2-etf-row="true"><td><b>{String(r.etf_name??"미확인")}</b><small>{String(r.etf_code??"")} · {String(r.underlying_index_name??"기초지수 미확인")}</small></td><td>{fmt(r.close_price)}</td><td className={tone(r.change_percent)}>{pct(r.change_percent)}</td><td>{money(r.turnover)}</td>{days.filter(d=>d!==latest).map(d=>{const match=d.top_etfs_by_turnover.find(x=>x.etf_code===r.etf_code);return <td key={d.business_date}>{match?money(match.turnover):"—"}</td>;})}</tr>)}</EvidenceTable>:<Empty>확인 가능한 ETF 거래대금 순위가 없습니다. 누락 값을 0으로 채우지 않습니다.</Empty>}
 <p className={styles.muted}>이전 날짜 열은 각 날짜의 저장 상위 표에 포함된 ETF 거래대금입니다. — 는 미수록 또는 자료 없음이며 0원이 아닙니다. {data?.composition_scope??""}</p>
 <details className={styles.secondaryDetails}><summary>날짜별 저장 상위 전체 ({days.length}일)</summary>{days.map(d=><section key={d.business_date}><h3>{d.business_date}</h3>{d.top_etfs_by_turnover.length?<EvidenceTable head={["ETF","등락률","거래대금"]}>{d.top_etfs_by_turnover.map((r,i)=><tr key={String(r.etf_code??i)}><td>{String(r.etf_name??"미확인")}</td><td>{pct(r.change_percent)}</td><td>{money(r.turnover)}</td></tr>)}</EvidenceTable>:<Empty>미수록</Empty>}</section>)}</details>
 </section></div>;
}
async function Observations({date,daily}:{date:string;daily:DailySnapshot|null}){
 const h=await headers();const csp=readCspEvidence(date,h.get("host"),h.get("x-forwarded-host"));const risk=getObservedRisk(date,h.get("host"),h.get("x-forwarded-host"));
 let x:unknown=null,y:unknown=null;try{x=getObservationSummarySnapshot(date);}catch{}try{y=getBacktestObservationSnapshot(date,20,2);}catch{}
 const s=isObservationSummarySnapshot(x,date)?x:null,back=isBacktestObservationSnapshot(y,date)?y:null;
 const published=isV2PublishedObservation(h.get("host"),h.get("x-forwarded-host"));
 const entries=s?[["리포트 집중",s.report_concentration.items],["수급 관측",s.flow_reference.items],["가격·거래량 참고",s.price_volume_reference.items]] as const:[];
 return <div className={styles.secondaryStack}>{csp&&<section className={styles.ledger} data-v2-csp-proof="true"><SectionHead kicker="CSP / PERSPECTIVE" title="실제 기록 시점 재생·증거 피벗" detail={"CSP "+csp.version}/><p className={styles.secondaryBasis}>실제 Point72 CSP 그래프 · {csp.events} 이벤트 · {csp.checkpoints} 시점 · 동일 결과 {csp.repetitions}회 · 모의체결 원장과 별개</p>{csp.rows.length?<EvidenceTable head={["기록 시점(KST)","리포트","요약","뉴스 관측","고유 뉴스","요약 미포함 종목","지연 기록"]}>{csp.rows.map((r,i)=><tr key={r.as_of+":"+i} data-v2-csp-checkpoint="true"><td>{r.as_of.slice(0,10)} {r.as_of.slice(11,16)}</td><td>{r.reports}</td><td>{r.summaries}</td><td>{r.news_evidence}</td><td>{r.news_unique_stock_url}</td><td>{r.report_codes_without_summary}</td><td>{r.late_recorded}</td></tr>)}</EvidenceTable>:<Empty>이 선택일은 재생 검증 범위 밖입니다: {csp.dates.join(" · ")}</Empty>}<p className={styles.muted}>실제 기록시각 기준 누적 관측. 0은 해당 컷오프까지 이 사본에 기록된 행이 없었다는 뜻이며 당시 시장 자료 부재의 증명은 아닙니다.</p></section>}<section className={styles.ledger}><SectionHead kicker="OBSERVATION / EVIDENCE" title="저장 근거 대조" detail={date}/>
 {s?<><p className={styles.secondaryBasis}>{s.market_mood.display} · {s.notice}</p><div className={styles.observationGrid}>{entries.map(([label,rows])=><div className={styles.observationBox} key={label}><h3>{label} <small>{rows.length}개</small></h3>{rows.length?<ul>{rows.map((r,i)=><li key={i}><CodeLink date={date} code={r.stock_code} name={r.stock_name}/><span>{r.display}</span>{typeof r.reference_date==="string"&&<small>기준일 {r.reference_date}</small>}</li>)}</ul>:<Empty>확인된 저장 근거 없음</Empty>}</div>)}</div>
 <details className={styles.secondaryDetails}><summary>시장 문맥·분류 참고</summary><ul className={styles.list}>{s.market_mood.lines.map((r,i)=><li key={i}>{r}</li>)}</ul>{[...s.sector_breadth.sectors,...s.sector_breadth.themes].map((r,i)=><p key={i}>{r.display} · {r.snapshot_date??"분류일 미확인"}</p>)}</details></>:<Empty>선택일 관찰 요약 없음</Empty>}</section>
 <section className={styles.ledger}><SectionHead kicker="REPLAY / HISTORICAL" title="과거 리포트 반응" detail={back?back.rows.length+"행":"미확인"}/><p className={styles.secondaryBasis}>과거 KRX 관측 · 공식 A/B 및 장중 실시간 모의체결과 별개. {back?.notice??"복기 원본 미확인"}</p>
 {back?.rows.length?<EvidenceTable head={["종목","기준 시세","리포트 수",...back.horizons.map(d=>"D+"+d),"목표가 관측"]}>{back.rows.map((r,i)=><tr key={r.business_date+":"+r.stock_code+":"+i} data-v2-observation-row="true"><td><CodeLink date={r.business_date} code={r.stock_code} name={r.stock_name}/><small>{r.business_date}</small></td><td>{r.base_market?fmt(r.base_market.close_price):"—"}</td><td>{r.report_summary.report_count}</td>{back.horizons.map(h=>{const w=r.reaction_windows.find(v=>v.horizon_days===h);return <td key={h} className={tone(w?.available?w.close_return_percent:null)} title={w?.horizon_date??w?.unavailable_reason??"미확인"}>{w?.available?pct(w.close_return_percent):"—"}</td>;})}<td>{r.target_observation.target_outcomes?.minimum?targetOutcomeLabel(r.target_observation.target_outcomes.minimum):r.target_observation.validation_notice??"미확인"}<small>{r.target_observation.progress_caution?r.target_observation.progress_notice:null}</small></td></tr>)}</EvidenceTable>:<Empty>선택일 조건에 맞는 복기 결과가 없습니다.</Empty>}
 <div className={styles.links}><Link href={"/daily/"+date+"/observations"} prefetch={false}>기존 상세 근거 원문 ↗</Link></div></section>{published&&risk&&risk.rows.length>0&&<section className={styles.ledger}><SectionHead kicker="PERSPECTIVE / WASM" title="실제 위험·수급 피벗" detail={date}/><p className={styles.secondaryBasis}>검증된 {risk.rows.length}종 선택일 위험 관측 · 브라우저 WASM에서 계산 · 수급 미확인 땐 표시하지 않음 · 체결 및 공식 인증과 별개</p><Link href={"/v2/research-pivot/index.html?"+new URLSearchParams({date})} prefetch={false} data-v2-perspective-risk-published="true">Perspective 피벗 열기 ↗</Link></section>}{risk&&<RiskComparison source={risk} formalCodes={daily?.stocks.map(r=>r.stock_code).filter((c):c is string=>typeof c==="string")??[]}/>}</div>;
}
export default function V2Secondary({view,date,query,archive,daily}:{view:SecondaryView;date:string;query:SectorQuery;archive:ArchiveSnapshot|null;daily:DailySnapshot|null}){
 return <div className={styles.secondaryDeck} data-v2-secondary={view}>{view==="archive"?<Archive archive={archive} date={date}/>:view==="rotation"?<Rotation date={date} query={query}/>:view==="etf"?<Etf date={date}/>:view==="stocks"?<Stocks daily={daily} date={date}/>:view==="stock"?<V2StockDetail date={date} code={typeof query.stock==="string"?query.stock:daily?.stocks[0]?.stock_code??null}/>:<Observations date={date} daily={daily}/>}</div>;
}

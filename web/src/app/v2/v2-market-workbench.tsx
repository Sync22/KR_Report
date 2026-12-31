"use client";
import { useEffect, useState } from "react";
import { useTop2IntradayPrices } from "@/components/client/use-top2-intraday-prices";
import { QuoteReference, MarketContext, IntradayMarketTop, IndicatorsView } from "@/components/client/main-top2";
import { isMainTop2IndicatorsSnapshot, isPriorityQuoteSnapshot, isPriorityCurrentQuotesSnapshot, isTossMarketContextSnapshot, isIntradayMarketTopSnapshot, indicatorPriceChartBars, type MainTop2IndicatorsSnapshot } from "@/domain/main-top2";
import { isTop2PriceOld, type Top2PriceSession } from "@/domain/top2-intraday-prices";
import styles from "./v2-preview.module.css";
import type { V2DisplayReplay,V2DisplayMinute } from "@/domain/v2-chart-wire";
import V2PatternReplayView from "./v2-pattern-replay";
import {StockLookup,DiscoveryRail} from "./v2-discovery";
import type {DiscoveryRank} from "@/server/v2-discovery";
import type {PublicIndexSeries} from "@/server/v2-public-observation";
import V2StoredMinute from "./v2-stored-minute";
import type {StoredMinuteObservation} from "@/server/v2-stored-minute";
import V2MinuteReplayView from "./v2-minute-replay";
import V2Collect from "./v2-collect";
import V2RelativeCompare from "./v2-relative-compare";

type PricePoint={date:string;close:number;volume:number|null};
type FlowPoint={date:string;foreign:number|null;institution:number|null;individual:number|null};
export type WorkbenchSymbol={code:string;name:string;prices:PricePoint[];flows:FlowPoint[];flowUnit:string;priceSource:string|null;flowSource:string|null;replay:V2DisplayReplay|null;minute:V2DisplayMinute|null;currentMinute:StoredMinuteObservation|null};
type RecordValue=Record<string,unknown>;
type Series="rsi14"|"obv"|"macd"|"atr14"|"volume"|"hidden";
const nf=new Intl.NumberFormat("ko-KR");
const amount=(x:number|null|undefined, unit="")=>x==null?"미확인":nf.format(x)+unit;
const signed=(x:number|null|undefined,unit="")=>x==null?"—":(x>0?"+":"")+nf.format(x)+unit;
const stamp=(x:string)=>new Intl.DateTimeFormat("ko-KR",{month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",timeZone:"Asia/Seoul",hourCycle:"h23"}).format(new Date(x));
const rec=(x:unknown):RecordValue=>x && typeof x==="object"&&!Array.isArray(x)?x as RecordValue:{};
const tone=(x:number|null|undefined)=>x==null||x===0?"":x>0?styles.gain:styles.loss;

function PriceChart({points,candles,unit}: {points:PricePoint[];candles:ReturnType<typeof indicatorPriceChartBars>;unit:string}) {
  const [mounted,setMounted]=useState(false);
  useEffect(()=>setMounted(true),[]);
  const actual=candles.length?candles.map(x=>({date:x.time,close:x.close,volume:x.volume})):points;
  if(!actual.length) return <div className={styles.chartEmpty}>검증된 종가 자료 없음<br/><small>가상 가격이나 0값을 그리지 않습니다.</small></div>;
  const values=candles.length?candles.flatMap(c=>[c.low,c.high]):actual.map(v=>v.close);
  const lo=Math.min(...values),hi=Math.max(...values),pad=Math.max((hi-lo)*.14,hi*.012,1),min=lo-pad,max=hi+pad;
  const left=72,right=680,top=20,bottom=200;
  const start=Date.parse(actual[0].date),end=Date.parse(actual[actual.length-1].date);
  const xPos=(i:number)=>actual.length===1?(left+right)/2:candles.length?left+i*(right-left)/(actual.length-1):left+(Date.parse(actual[i].date)-start)/Math.max(1,end-start)*(right-left);
  const y=(v:number)=>bottom-(v-min)/(max-min)*(bottom-top);
  const maxVol=Math.max(1,...actual.map(x=>x.volume??0));
  const ticks=Array.from({length:5},(_,i)=>min+(max-min)*i/4);
  const dates=[...new Set([0,Math.floor((actual.length-1)/2),actual.length-1])];
  const w=Math.max(2,Math.min(10,(right-left)/Math.max(1,candles.length)*.62));
  const hasVol=actual.some(x=>x.volume!==null);
  if(!mounted)return <div className={styles.chartEmpty} style={{minHeight:200}}>차트 렌더링 준비 중</div>;
  return <svg data-v2-chart-svg="true" role="img" aria-label={candles.length?"검증된 수정 일봉 캔들":"실제 저장 종가 관측점, 미관측 날짜는 공백"} viewBox="0 0 700 275" className={styles.priceSvg}>
    {ticks.map((v,i)=><g key={i}><line x1={left} x2={right} y1={y(v)} y2={y(v)} stroke="#dce5df" strokeDasharray="3 5"/><text x={left-8} y={y(v)+4} textAnchor="end" fontSize="12" fill="#65766c">{nf.format(Math.round(v))}</text></g>)}
    {candles.length?candles.map((c,i)=><g key={c.time} data-v2-price-point="true" data-date={c.time}><title>{c.time}: 시 {amount(c.open,unit)} 고 {amount(c.high,unit)} 저 {amount(c.low,unit)} 종 {amount(c.close,unit)}</title><line x1={xPos(i)} x2={xPos(i)} y1={y(c.high)} y2={y(c.low)} stroke={c.close>=c.open?"#bd4137":"#346ab2"} strokeWidth="1.5"/><rect x={xPos(i)-w/2} y={Math.min(y(c.open),y(c.close))} width={w} height={Math.max(2,Math.abs(y(c.open)-y(c.close)))} fill={c.close>=c.open?"#bd4137":"#346ab2"}/></g>):<>
      {actual.length>1&&<polyline points={actual.map((v,i)=>xPos(i)+","+y(v.close)).join(" ")} fill="none" stroke="#669989" strokeWidth="1.5" strokeDasharray="4 6"/>}
      {actual.map((v,i)=><g key={v.date} data-v2-price-point="true" data-date={v.date}><title>{v.date} 저장 종가 {amount(v.close,unit)}</title><circle cx={xPos(i)} cy={y(v.close)} r={5} fill="#177658" stroke="white" strokeWidth="2"/></g>)}
    </>}
    {hasVol?actual.map((v,i)=>v.volume==null?null:<rect key={v.date} x={xPos(i)-w/2} y={248-v.volume/maxVol*34} height={Math.max(1,v.volume/maxVol*34)} width={w} fill="#91b4a7" opacity=".8"/>):<text x={left} y="236" fill="#65766c" fontSize="12">거래량 저장값 없음</text>}
    {dates.map(i=><text key={i} x={xPos(i)} y="270" textAnchor={i===0?"start":i===actual.length-1?"end":"middle"} fill="#65766c" fontSize="12">{actual[i].date.slice(5)}</text>)}
  </svg>;
}
function FlowBars({rows,unit,count}:{rows:FlowPoint[];unit:string;count:number}){
 const max=Math.max(1,...rows.flatMap(r=>[Math.abs(r.foreign??0),Math.abs(r.institution??0),Math.abs(r.individual??0)]));
 const bar=(v:number|null)=>v===null?<span className={styles.flowMissing}>—</span>:<div className={styles.flowBar}><span className={v>=0?styles.buyBar:styles.sellBar} style={{width:Math.abs(v)/max*48+"%",left:v>=0?"50%":(50-Math.abs(v)/max*48)+"%"}}/><b className={tone(v)}>{signed(v)}</b></div>;
 if(!rows.length)return <p className={styles.chartEmpty}>저장 수급 시계열 없음</p>;
 return <div className={styles.flowTable}><div className={styles.flowLegend}><span>거래일</span><span>외국인</span><span>기관</span><span>개인</span></div>{rows.slice(0,count).map(r=><div className={styles.flowRow} key={r.date}><time>{r.date.slice(5).replace("-",".")}</time>{bar(r.foreign)}{bar(r.institution)}{bar(r.individual)}</div>)}<p className={styles.muted}>단위: {unit||"미확인"} · 가운데 0 기준 · 과거 관측일별</p></div>;
}
export default function V2MarketWorkbench({date,symbols,topCodes,initialCode,initialChart,discoveryEnabled,collectionEnabled,publishedReadOnly,rank,indices,session,live,canOverlap,chartHref}: {date:string;symbols:WorkbenchSymbol[];topCodes:string[];initialCode:string|null;initialChart:"minute"|null;discoveryEnabled:boolean;collectionEnabled:boolean;publishedReadOnly:boolean;rank:DiscoveryRank|null;indices:PublicIndexSeries|null;session:Top2PriceSession|null;live:boolean;canOverlap:boolean;chartHref:string|null}) {
  const [code,setCode]=useState(initialCode??symbols[0]?.code??"");
  const [showCount,setShowCount]=useState(5);
  const [flowCount,setFlowCount]=useState(5);
  const [chartMode,setChartMode]=useState<"replay"|"points"|"minute"|"storedMinute">(()=>{const initial=symbols.find(s=>s.code===(initialCode??symbols[0]?.code));return initialChart==="minute"&&initial?.minute?"minute":initial?.currentMinute?"storedMinute":initial?.replay?"replay":"points";});
  const [range,setRange]=useState(100);
  const [series,setSeries]=useState<Series>("rsi14");
  const [indicators,setIndicators]=useState<MainTop2IndicatorsSnapshot|null>(null);
  const [quoteView,setQuoteView]=useState<{data:RecordValue;source:"Toss"|"Naver"}|null>(null);
  const [marketView,setMarketView]=useState<RecordValue|null>(null);
  const [overlap,setOverlap]=useState<RecordValue|null>(null);
  const [busy,setBusy]=useState("");
  const [error,setError]=useState("");
  const codes=topCodes;
  const selected=symbols.find(s=>s.code===code)??symbols[0];
  const selectedIsTop=!!selected&&topCodes.includes(selected.code);
  function choose(next:string){
   const match=symbols.find(s=>s.code===next);
   if(match){setCode(next);setChartMode(chartMode==="minute"&&match.minute?"minute":match.currentMinute?"storedMinute":match.replay?"replay":"points");return;}
   if(discoveryEnabled&&/^\d{6}$/.test(next))window.location.assign("/v2?"+new URLSearchParams({date,view:"intraday",stock:next,...(chartMode==="minute"?{chart:"minute"}:{})}));
  }
  const view=useTop2IntradayPrices(date,codes,session,!!codes.length,"/v2",publishedReadOnly);
  const qp=view?.snapshot.prices.find(q=>q.symbol===selected?.code);
  const qf=view?.snapshot.investorFlow?.find(q=>q.symbol===selected?.code);
  const quoteOld=qp?isTop2PriceOld(qp,view?.now??Date.now()):true;
  const stored=selected?.prices??[];
  const last=stored[stored.length-1];
  const replay=selected?.replay??null;
  const showReplay=chartMode==="replay"&&replay!==null;
  const minute=selected?.minute??null;
  const [polledMinute,setPolledMinute]=useState<StoredMinuteObservation|null>(null);
  const currentMinute=polledMinute?.session===date&&polledMinute?.symbol===selected?.code?polledMinute:selected?.currentMinute??null;
  const showStoredMinute=chartMode==="storedMinute"&&currentMinute!==null;
  useEffect(()=>{
   const code=selected?.code;if(!publishedReadOnly||!code||date!==new Date(Date.now()+9*3600000).toISOString().slice(0,10))return;
   const controller=new AbortController();let running=false;
   const poll=async()=>{
    if(running||controller.signal.aborted||document.visibilityState!=="visible")return;
    running=true;
    try{
     const res=await fetch("/v2/stored-minute?"+new URLSearchParams({date,symbol:code}),{cache:"no-store",redirect:"error",signal:AbortSignal.any([controller.signal,AbortSignal.timeout(5000)])});
     if(!res.ok)return;
     const r:StoredMinuteObservation=await res.json();
     if(r.session===date&&r.symbol===code&&r.source==="TOSS_OPENAPI_1M"&&r.usableForFill===false&&Array.isArray(r.bars)&&r.bars.length&&!controller.signal.aborted)setPolledMinute(previous=>previous?.symbol===code&&previous.session===date&&Date.parse(previous.observedAt)>Date.parse(r.observedAt)?previous:r);
    }catch{/* leave last verified observation */}finally{running=false;}
   };
   const timer=setInterval(poll,30000);void poll();
   document.addEventListener("visibilitychange",poll);
   return()=>{clearInterval(timer);document.removeEventListener("visibilitychange",poll);controller.abort();};
  },[publishedReadOnly,date,selected?.code]);
  const showMinute=chartMode==="minute"&&minute!==null;
  const flows=selected?.flows??[];
  const latestFlow=flows[0];
  const publicFlow=selected?.flowSource==="NAVER_KRX_SHARES";
  const chartItem=indicators?.items.find(x=>x.stock_code===selected?.code);
  const candles=indicatorPriceChartBars(chartItem?.chart?.bars,range);
  async function retrieve(kind:string) {
    if(!live||busy||!codes.length||((kind==="chart"||kind==="quote")&&!selectedIsTop))return;
    setBusy(kind);setError("");
    const enc=encodeURIComponent(date);
    async function get(path:string){const res=await fetch(path,{cache:"no-store",redirect:"error",signal:AbortSignal.timeout(65000)});if(!res.ok)throw Object.assign(Error("조회 실패"),{status:res.status});return await res.json();}
    try{
      if(kind==="quote"){
        let toss:unknown=null;
        try { toss=await get("/api/toss-priority-quotes?date="+enc); } catch(e) { if(![502,503,504].includes(Number(rec(e).status)))throw e; }
        if(toss!==null&&!isPriorityQuoteSnapshot(toss,date,codes))throw Error("Toss 응답 검증 실패");
        if(isPriorityQuoteSnapshot(toss,date,codes)&&toss.configured===true&&(toss.quotes as unknown[]).length===codes.length)setQuoteView({data:toss,source:"Toss"});
        else{const data=await get("/api/priority-current-quotes?date="+enc);if(!isPriorityCurrentQuotesSnapshot(data,date,codes))throw Error("Naver 자료 없음");setQuoteView({data,source:"Naver"});}
      }else if(kind==="chart"){const data=await get("/api/priority-indicators?date="+enc);if(!isMainTop2IndicatorsSnapshot(data,date,codes))throw Error("지표 응답 미확인");setIndicators(data);setChartMode("points");}
      else if(kind==="market"){const data=await get("/api/toss-market-context?date="+enc);if(!isTossMarketContextSnapshot(data,date))throw Error("시장 응답 미확인");setMarketView(data);}
      else if(kind==="overlap"&&canOverlap){const data=await get("/api/daily/"+enc+"?intraday_market_top=1&market_top_limit=100&market_top_page_size=20");if(!isIntradayMarketTopSnapshot(data,date,codes))throw Error("거래대금 응답 미확인");setOverlap(rec(rec(data).market_commentary));}
    }catch{setError("일부 조회를 확인하지 못했습니다. 저장 근거는 유지됩니다.");}finally{setBusy("");}
  }
  return <div className={styles.workbench}>
    <div className={styles.workspaceToolbar}><div className={styles.symbolSelector} aria-label="차트 종목 선택">{symbols.map(s=><button type="button" key={s.code} data-v2-symbol={s.code} onClick={()=>choose(s.code)} aria-pressed={selected?.code===s.code}><b>{s.name}</b><small>{s.code}</small></button>)}</div>{discoveryEnabled&&<StockLookup date={date} choose={choose}/>}<span className={live?styles.livePill:styles.liveOff}>{live?"장중 조회 가능":publishedReadOnly?"공유 저장 캐시 · 추가 공급자 호출 없음":"저장 자료 · 실시간 비활성"}</span></div>
    <div className={styles.chartGrid}>
      <section className={styles.chartPanel} data-v2-chart="true" aria-label="가격 차트">
        <div className={styles.chartHeading}><div><div className={styles.eyebrow}>PRICE / {selected?.code??"—"}</div><h2 data-v2-chart-symbol>{selected?.name??"선택 종목 없음"}</h2><div className={styles.chartPrice}>{showStoredMinute?amount(currentMinute.bars.at(-1)?.close,"원"):showMinute?amount(minute.auction.close,"원"):showReplay?amount(replay.bars.at(-1)?.close,"원"):qp?amount(qp.price,"원"):amount(last?.close,"원")}</div><p>{showStoredMinute?"Toss 저장 분봉 · "+currentMinute.observedAt.slice(11,19)+" KST · 모의체결 근거 아님":showMinute?"네이버 KRX 15:30 단일가 관측 · "+minute.basis+" · 사후 복기":showReplay?(replay.source==="NAVER public daily OHLCV"?"네이버 일봉 관측 종가":"KRX 과거 분석 종가")+" · "+replay.basis+(replay.basis===date?" · 선택일":" · 선택일 아님")+" · 모의체결 근거 아님":qp?(quoteOld?"이전 장중 관측 · 잠정":"장중 가격 참고")+" · "+stamp(qp.providerAsOf??qp.fetchedAt):last?"최근 저장 종가 · "+last.date+(last.date!==date?" · 선택일 아님":""):"저장 가격 미확인"}</p></div>
          <div className={styles.chartModes}>{!showReplay&&!showMinute&&!showStoredMinute&&<><button type="button" aria-pressed={showCount===3} onClick={()=>setShowCount(3)}>최근 3점</button><button type="button" aria-pressed={showCount===5} onClick={()=>setShowCount(5)}>전체 관측</button></>}{chartHref?<a href={chartHref+"?symbol="+encodeURIComponent(selected?.code??"")}>분봉 탐색 ↗</a>:<span title="승인된 로컬 주소에서만 사용">실시간 분봉 비활성</span>}</div></div>
        <div className={styles.chartModeBar}><button type="button" disabled={!replay} aria-pressed={showReplay} onClick={()=>setChartMode("replay")}>패턴 분석</button><button type="button" aria-pressed={!showReplay&&!showMinute&&!showStoredMinute} onClick={()=>setChartMode("points")}>최근 저장 관측</button><button type="button" data-v2-minute-available={String(!!minute)} disabled={!minute} aria-pressed={showMinute} onClick={()=>setChartMode("minute")}>분봉 복기</button>{publishedReadOnly&&<button type="button" disabled={!currentMinute} aria-pressed={showStoredMinute} onClick={()=>setChartMode("storedMinute")}>장중 저장 분봉</button>}</div>{collectionEnabled&&selected&&<V2Collect key={selected.code} date={date} code={selected.code} current={replay?.source==="NAVER public daily OHLCV"&&replay.basis===date} incremental={replay?.dateEvidence?.includes("증분")===true}/>}
        {showStoredMinute?<V2StoredMinute key={selected?.code} value={currentMinute}/>:showMinute?<V2MinuteReplayView key={selected?.code} minute={minute}/>:showReplay?<V2PatternReplayView key={selected?.code} replay={replay}/>:<>
        <div className={styles.plotLabel}>{candles.length?"Toss 수정 일봉 · 검증된 캔들":(selected?.priceSource==="toss_openapi"?"Toss":"저장 자료")+" 과거 저장 종가 · 점 사이 미관측 구간"}<span>{candles.length?candles.length:Math.min(stored.length,showCount)}개</span></div>
        <PriceChart points={stored.slice(-showCount)} candles={candles} unit="원"/>
        <div className={styles.chartCaption}><span>{candles.length?"실제 수정 일봉 기준":"해당 날짜의 저장 종가만 표시 · 연결선은 관측 간 참고"}</span><span>선택일 {date}</span></div>
        </>}
        <details className={styles.secondaryDetails}><summary>Toss 차트·지표 조회 도구 {live?"":"(실시간 비활성)"}</summary><div className={styles.chartActions}>
          <label>일봉 <select id="top2-daily-range" value={range} onChange={e=>setRange(Number(e.target.value))}><option value={50}>50거래일</option><option value={100}>100거래일</option><option value={200}>200거래일</option></select></label>
          <label>보조지표 <select value={series} onChange={e=>setSeries(e.target.value as Series)}><option value="rsi14">RSI 14</option><option value="obv">OBV</option><option value="macd">MACD</option><option value="atr14">ATR 14</option><option value="volume">거래량</option><option value="hidden">숨김</option></select></label>
          <button disabled={!live||!!busy||!codes.length||!selectedIsTop} onClick={()=>retrieve("chart")}>차트 · 지표 확인</button>
        </div></details>
      </section>
      <div className={styles.discoveryColumn}>{discoveryEnabled&&<DiscoveryRail rank={rank} selected={selected} choose={choose}/>}
      <section className={styles.flowPanel} data-v2-stock-flow="true" data-v2-flow-source={publicFlow?"NAVER":undefined} data-v2-flow-basis={latestFlow?.date} aria-label="종목 수급">
        <div className={styles.sectionHead}><div><span className={styles.eyebrow}>FLOW / INVESTOR</span><h2>투자자 수급</h2></div><span className={styles.count}>{qf?"장중 잠정":"저장값"}</span></div>
        <div className={styles.flowSummary}><div><span>외국인</span><strong className={tone(qf?qf.foreigner:latestFlow?.foreign)}>{signed(qf?qf.foreigner:latestFlow?.foreign,qf?"주":selected?.flowUnit??"")}</strong></div><div><span>기관</span><strong className={tone(qf?qf.institution:latestFlow?.institution)}>{signed(qf?qf.institution:latestFlow?.institution,qf?"주":selected?.flowUnit??"")}</strong></div><div><span>개인 (저장)</span><strong className={tone(latestFlow?.individual)}>{signed(latestFlow?.individual,selected?.flowUnit??"")}</strong></div></div>
        <p className={styles.flowDate}>{qf?"Toss 장중 관측 · "+stamp(qf.updatedAt):latestFlow?(publicFlow?"네이버 KRX 순매수 수량 · ":"최근 저장 ")+latestFlow.date+(latestFlow.date!==date?" · 선택일 아님":""):"저장 수급 날짜 미확인"}</p>
        <div className={styles.flowControls}><span>{flows.length}일 저장</span>{flows.length>5&&<button type="button" onClick={()=>setFlowCount(flowCount===5?10:5)}>{flowCount===5?"10일 보기":"5일 보기"}</button>}</div><FlowBars rows={flows} unit={selected?.flowUnit??""} count={flowCount}/>
        <button className={styles.wideButton} disabled={!live||!!busy||!codes.length||!selectedIsTop} onClick={()=>retrieve("quote")}>Toss 현재가 · 수급</button>
        <p className={styles.muted}>{publicFlow?"공개 KRX 투자자 순매수 수량(주), 금액 아님.":"연속 시계열이 아닌 저장된 관측일만 표시."} {showReplay?"왼쪽 일봉과 수급의 공급자·기준일을 각각 확인하세요.":""}</p>
      </section></div>
    </div>
    <section className={styles.marketActions}><div><span className={styles.eyebrow}>MARKET / CONTEXT</span><h3>시장 비교 도구</h3></div><button disabled={!live||!!busy||!canOverlap} onClick={()=>retrieve("overlap")}>거래대금 겹침</button><button id="toss-market-refresh" disabled={!live||!!busy} onClick={()=>retrieve("market")}>지수 · 수급 확인</button><span>{busy?"조회 중":live?"조회 결과 별도 표시":publishedReadOnly?"운영 관측 · 기존 공급자 경로 유지":"개발 프리뷰 · 공급자 호출 금지"}</span></section>
    {selected&&indices&&<V2RelativeCompare key={selected.code} name={selected.name} code={selected.code} replay={replay} indices={indices} date={date}/>}
    {error&&<p role="status" className={styles.liveNotice}>{error}</p>}
    {quoteView&&<QuoteReference data={quoteView.data} source={quoteView.source} codes={codes}/>}
    {marketView&&<MarketContext data={marketView} outsideSession={!live}/>}
    {overlap&&<IntradayMarketTop data={overlap} codes={codes}/>}
    {indicators&&<details className={styles.ledger}><summary>전체 기술 지표 세부 결과</summary><IndicatorsView payload={indicators} range={range} series={series}/></details>}
  </div>;
}

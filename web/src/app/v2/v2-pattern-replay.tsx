"use client";
import { useEffect, useState } from "react";
import type { V2DisplayReplay } from "@/domain/v2-chart-wire";
import type { ChartLabPattern, ChartLabPoint } from "@/domain/chart-lab/patterns";
import styles from "./v2-preview.module.css";
import {ChartReadout,TechnicalControl,useChartCursor} from "./v2-chart-inspector";

const fmt=(v:number|null|undefined)=>v==null?"미확인":new Intl.NumberFormat("ko-KR",{maximumFractionDigits:1}).format(v);
const labels:Record<string,string>={"bull-flag":"상승 깃대","bear-flag":"하락 깃대","ascending-triangle":"상승 삼각형","descending-triangle":"하락 삼각형","symmetrical-triangle":"대칭 삼각형","support-breakout":"지지 이탈 관측","resistance-breakout":"저항 돌파 관측"};
const status:Record<string,string>={"forming":"형성 관측","observed-breakout":"돌파 관측","observed-crossing":"경계 통과 관측"};
function finite(x:unknown):x is number{return typeof x==="number"&&Number.isFinite(x);}
function price(p:ChartLabPattern){return p.geometry.boundary?.end.price??p.geometry.upper?.end.price??p.geometry.lower?.end.price??null;}

export default function V2PatternReplayView({replay}:{replay:V2DisplayReplay}) {
 const naver=replay.source==="NAVER public daily OHLCV";
 const [range,setRange]=useState(100);
 const [mounted,setMounted]=useState(false);
 useEffect(()=>setMounted(true),[]);
 const events=replay.analysis.patterns.filter(p=>p.kind!=="diagnostic"&&p.basis.endTime&&p.geometry&&(p.geometry.boundary||p.geometry.upper||p.geometry.lower)).sort((a,b)=>(b.basis.endTime??"").localeCompare(a.basis.endTime??""));
 const [active,setActive]=useState(0);
 const displayed=replay.bars.slice(-range),offset=replay.bars.length-displayed.length;
 const chosen=events[active]??null;
 const last=replay.analysis.indicators.at(-1);
 const levelHigh=last?.donchianHigh20??null,levelLow=last?.donchianLow10??null;
 const left=77,right=720,top=22,bottom=224;
 const cursor=useChartCursor(displayed,left,right);
 const lo=Math.min(...displayed.map(b=>b.low)),hi=Math.max(...displayed.map(b=>b.high));
 const pad=Math.max((hi-lo)*.07,hi*.008,1),min=lo-pad,max=hi+pad;
 const x=(i:number)=>left+(i-offset+.5)*(right-left)/displayed.length;
 const y=(v:number)=>bottom-(v-min)/(max-min)*(bottom-top);
 const width=Math.max(1.2,Math.min(8,(right-left)/displayed.length*.7));
 const ticks=Array.from({length:5},(_,i)=>min+(max-min)*i/4);
 const dt=[0,Math.floor(displayed.length/2),displayed.length-1];
 const maxVol=Math.max(1,...displayed.map(b=>b.volume));
 const indicatorLine=(key:"sma20"|"sma60")=>replay.analysis.indicators.slice(-range).map((v,i)=>finite(v[key])?x(i+offset)+","+y(v[key]!):"").filter(Boolean).join(" ");
 function drawLine(a:ChartLabPoint,b:ChartLabPoint,key:string){
  if(a.index<offset||b.index>=replay.bars.length||a.index>b.index)return null;
  return <line key={key} data-v2-pattern-geometry="true" x1={x(a.index)} y1={y(a.price)} x2={x(b.index)} y2={y(b.price)} stroke="#8154bc" strokeWidth="2.3" strokeDasharray={key==="pole"?"4 3":undefined}><title>{a.time} {fmt(a.price)} → {b.time} {fmt(b.price)}</title></line>;
 }
 const geo=chosen?.geometry;
 const selectedPoint=chosen?.basis.endIndex;
 const chosenBar=selectedPoint!=null&&selectedPoint>=offset?replay.bars[selectedPoint]:null;
 const nearby=events.filter(e=>e.basis.endIndex!=null&&e.basis.endIndex>=offset);
 return <section data-v2-pattern-replay="true" data-v2-replay-basis={replay.basis} data-v2-replay-count={replay.count} data-v2-replay-source={naver?"NAVER":"KRX"} data-v2-replay-eligible="false" className={styles.replayPanel}>
   <div className={styles.replayTop}><span className={styles.replayBadge}>{naver?"네이버 공개 일봉 · 체결 근거 아님":"과거 KRX 분석 · 실거래 근거 아님"}</span><span>{replay.first} → {replay.basis} · {replay.count}봉 · {replay.dateEvidence??"지수 거래일 일치"}</span></div>
   <div className={styles.replayToolbar}><div><b>패턴·지지저항</b><small>{naver?"네이버 원본 OHLCV · 수정 여부 미공개 · 봉 확정 미확인":"KRX 저장 일봉(비수정) · 봉 확정 미확인"}</small></div><div className={styles.chartModes}>{[50,100,200,240].map(r=><button type="button" key={r} aria-pressed={r===range} onClick={()=>setRange(r)}>{r}봉</button>)}</div></div>
   <ChartReadout kind="daily" rows={displayed} index={cursor.selected} indicator={replay.analysis.indicators[offset+cursor.selected]}/>
   <div className={styles.replayLegend}><span><i className={styles.sma20}/>SMA20</span><span><i className={styles.sma60}/>SMA60</span><span><i className={styles.patternLegend}/>선택 패턴</span><span>점 = 경계 관측</span><span>거래량 하단</span></div>
   {mounted ? <svg data-v2-replay-candles="true" viewBox="0 0 750 306" role="img" aria-label={naver?"네이버 실제 일봉 OHLCV 캔들, 패턴 경계, 이동평균, 거래량":"실제 KRX 과거 OHLCV 캔들, 패턴 경계, 이동평균, 거래량"} className={styles.replaySvg} tabIndex={0} onPointerMove={cursor.point} onPointerDown={cursor.point} onPointerLeave={cursor.clear} onKeyDown={cursor.key}>
     <defs><clipPath id="v2-plotclip"><rect x={left} y={top} width={right-left} height={bottom-top}/></clipPath></defs>
     {ticks.map((v,i)=><g key={i}><text x={left-8} y={y(v)+4} textAnchor="end" fontSize="12" fill="#617369">{fmt(Math.round(v))}</text><line x1={left} x2={right} y1={y(v)} y2={y(v)} stroke="#dce5df" strokeDasharray="3 5"/></g>)}
     <g clipPath="url(#v2-plotclip)">
       {displayed.map((b,i)=><g key={b.time} data-v2-replay-bar={b.time}><title>{b.time} 시 {fmt(b.open)} 고 {fmt(b.high)} 저 {fmt(b.low)} 종 {fmt(b.close)} 거래량 {fmt(b.volume)}</title><line x1={x(i+offset)} x2={x(i+offset)} y1={y(b.high)} y2={y(b.low)} stroke={b.close>=b.open?"#b94336":"#3264aa"} strokeWidth="1"/><rect x={x(i+offset)-width/2} y={Math.min(y(b.open),y(b.close))} width={width} height={Math.max(1.2,Math.abs(y(b.open)-y(b.close)))} fill={b.close>=b.open?"#b94336":"#3264aa"}/></g>)}
       <polyline points={indicatorLine("sma20")} fill="none" stroke="#078e72" strokeWidth="1.6"/><polyline points={indicatorLine("sma60")} fill="none" stroke="#be8637" strokeWidth="1.6"/>
       {finite(levelHigh)&&<line x1={left} x2={right} y1={y(levelHigh)} y2={y(levelHigh)} stroke="#9a6c30" strokeDasharray="5 5" opacity=".7"><title>직전 20봉 고가 {fmt(levelHigh)}</title></line>}
       {finite(levelLow)&&<line x1={left} x2={right} y1={y(levelLow)} y2={y(levelLow)} stroke="#356ba0" strokeDasharray="5 5" opacity=".7"><title>직전 10봉 저가 {fmt(levelLow)}</title></line>}
       {nearby.slice(0,10).map((p,i)=>{const idx=p.basis.endIndex!;const b=replay.bars[idx];return <circle key={i} data-v2-pattern-event="true" cx={x(idx)} cy={y(b.close)} r={3.2} fill={p===chosen?"#8154bc":"#a39ab3"} opacity={p===chosen?1:.7}><title>{labels[p.kind]} · {p.basis.endTime}</title></circle>;})}
       {geo?.upper&&drawLine(geo.upper.start,geo.upper.end,"upper")}
       {geo?.lower&&drawLine(geo.lower.start,geo.lower.end,"lower")}
       {geo?.boundary&&drawLine(geo.boundary.start,geo.boundary.end,"boundary")}
       {geo?.pole?.length===2&&drawLine(geo.pole[0],geo.pole[1],"pole")}
       {chosenBar&&selectedPoint!==null&&selectedPoint!==undefined&&<circle data-v2-pattern-geometry="true" cx={x(selectedPoint)} cy={y(chosenBar.close)} r="5" stroke="#8154bc" strokeWidth="2" fill="white"/>}
     </g>
     {displayed.map((b,i)=><rect key={b.time} x={x(i+offset)-width/2} y={272-b.volume/maxVol*39} height={Math.max(.5,b.volume/maxVol*39)} width={width} fill={b.close>=b.open?"#dba59d":"#a4b9d8"}/>)}
     {cursor.visible!==null&&<g pointerEvents="none"><line data-v2-crosshair="true" x1={x(cursor.visible+offset)} x2={x(cursor.visible+offset)} y1={top} y2={274} stroke="#65766c" strokeDasharray="4 4"/><line x1={left} x2={right} y1={y(displayed[cursor.visible].close)} y2={y(displayed[cursor.visible].close)} stroke="#65766c" strokeDasharray="4 4"/></g>}
     {dt.map(i=><text key={i} x={x(i+offset)} y="297" textAnchor={i===0?"start":i===displayed.length-1?"end":"middle"} fill="#617369" fontSize="12">{displayed[i].time.slice(5)}</text>)}
   </svg> : <div data-v2-replay-ready="false" className={styles.chartEmpty}>차트 렌더링 준비 중</div>}
   <TechnicalControl rows={displayed} indicators={replay.analysis.indicators} index={cursor.selected}/>
   <div className={styles.levelStrip}><div><span>직전 20봉 고가</span><b>{fmt(levelHigh)}</b></div><div><span>직전 10봉 저가</span><b>{fmt(levelLow)}</b></div><div><span>RSI 14</span><b>{fmt(last?.rsi14)}</b></div><div><span>ATR 14</span><b>{fmt(last?.atr14)}</b></div><div><span>거래량 비율</span><b>{fmt(last?.volumeRatio20)}×</b></div></div>
   <div className={styles.patternListHead}><h3>패턴 관측 이력</h3><span>{events.length}건 · 선택하면 해당 경계 표시</span></div>
   <div className={styles.patternList}>{events.slice(0,6).map((p,i)=><button data-v2-pattern-option={i} key={p.kind+":"+p.basis.endTime+":"+i} type="button" onClick={()=>{setActive(i);const start=p.basis.startIndex??0;if(replay.bars.length-start>range)setRange(240);}} aria-pressed={active===i}><b>{labels[p.kind]??"패턴"}</b><small>{p.basis.endTime} · {status[p.status]??"관측"} · {p.ruleVersion}</small><span>{price(p)===null?"—":fmt(price(p))+"원"}</span></button>)}</div>
   <details className={styles.replayDetails}><summary>실험 규칙 A/B/C/F 및 R/H 상태</summary><p>Chart Lab 기술 조건 검토이며 KR Report A/B 모의투자 원장과 별개입니다. 봉 확정 미확인으로 체결·현재 진입 판정 불가.</p><div className={styles.ruleGrid}>{replay.analysis.entry.rows.map(r=><div key={r.id}><b>{r.id} · {r.name}</b><small>{r.signal==="entry"?"과거 원신호 있음":r.signal==="exit"?"과거 이탈 신호":"원신호 없음"}</small></div>)}{replay.analysis.lowEntry.rows.map(r=><div key={r.id}><b>{r.id} · {r.name}</b><small>{r.code==="blocked"?"확정 봉 미확인 · 판단 보류":r.description.label}</small></div>)}</div><p>{replay.analysis.version} · {replay.analysis.entry.status==="unconfirmed"?"기준 봉 확정 미확인":"실험 분석"}</p></details>
 </section>;
}

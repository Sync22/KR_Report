"use client";
import {useState} from "react";
import {alignRelativeSeries,type CompareSeries} from "@/domain/v2-relative-compare";
import type {PublicIndexSeries} from "@/server/v2-public-observation";
import type {V2DisplayReplay} from "@/domain/v2-chart-wire";
import styles from "./v2-preview.module.css";
const colors=["#167653","#395fbc","#b06a2d"];
const periods=[5,22,63,126,252];
export default function V2RelativeCompare({name,code,replay,indices,date}:{name:string;code:string;replay:V2DisplayReplay|null;indices:PublicIndexSeries|null;date:string}){
 const [range,setRange]=useState(63),[open,setOpen]=useState(false);
 const input:CompareSeries[]=replay?.basis===date&&indices?.basis===date?[{name,code,bars:replay.bars.map(b=>({date:b.time,close:b.close}))},...indices.series.map(s=>({...s,name:s.code}))]:[];
 const result=alignRelativeSeries(input,range,date);
 if(!result)return null;
 const all=result.series.flatMap(s=>s.values),lo=Math.min(...all,100),hi=Math.max(...all,100),pad=Math.max(1,(hi-lo)*.08);
 const x=(i:number)=>65+i*615/Math.max(1,result.dates.length-1),y=(a:number)=>225-(a-lo+pad)/(hi-lo+pad*2)*195;
 const ticks=Array.from({length:5},(_,i)=>lo-pad+(hi-lo+2*pad)*i/4);
 return <section className={styles.ledger} data-v2-relative-compare={code}>
 <div className={styles.sectionHead}><div><span className={styles.eyebrow}>MARKET / VERIFIED LOCAL SERIES</span><h2>시장 대비 상대 수익률</h2></div><button type="button" className={styles.compareToggle} aria-expanded={open} onClick={()=>setOpen(!open)}>{open?"비교 닫기":"저장 시장 비교 열기"}</button></div>
 {open&&<div data-v2-relative-open="true"><p className={styles.secondaryBasis}>네이버 저장 종가 기준 · {date} · 동일 관측일만 교집합 · 최초 기준가 100 · 가격 수정 정책 미공개</p>
 <div className={styles.chartModeBar}>{periods.map(p=><button key={p} type="button" aria-pressed={range===p} onClick={()=>setRange(p)}>{p}관측 수익률</button>)}</div>
 <div className={styles.riskMetrics}>{result.series.map((s,i)=><div key={s.code} data-relative-series={s.code}><small style={{color:colors[i]}}>{s.name}</small><strong className={s.returnPct>0?styles.gain:s.returnPct<0?styles.loss:""}>{s.returnPct.toFixed(2)}%</strong><span>{s.currentClose.toLocaleString()} {i===0?"원":"pt"}</span></div>)}<div><small>코스피 대비 수익률 차이</small><strong>{(result.series[0].returnPct-result.series[1].returnPct).toFixed(2)}%p</strong><span>동일 {result.dates.length}개 종가</span></div></div>
 <svg viewBox="0 0 700 255" className={styles.priceSvg} role="img" aria-label="동일 날짜 종가 기준 상대 수익률" data-v2-relative-chart>
 {ticks.map((tick,i)=><g key={i}><line x1={65} x2={680} y1={y(tick)} y2={y(tick)} stroke="#dce5df" strokeDasharray="3 5"/><text x={57} y={y(tick)+4} textAnchor="end" fontSize="11" fill="#65766c">{tick.toFixed(0)}</text></g>)}
 <line x1={65} x2={680} y1={y(100)} y2={y(100)} stroke="#9aa99f" strokeDasharray="5 4"/>
 {result.series.map((s,i)=><polyline key={s.code} fill="none" stroke={colors[i]} strokeWidth="2" points={s.values.map((v,j)=>x(j)+","+y(v)).join(" ")}/>)}
 {[0,Math.floor((result.dates.length-1)/2),result.dates.length-1].map((i,j)=><text key={j} x={x(i)} y="249" fontSize="11" textAnchor={j===0?"start":j===2?"end":"middle"}>{result.dates[i].slice(5)}</text>)}
 </svg><p className={styles.muted}>{result.first} ~ {result.basis} · {result.dates.length-1}개 관측 간격, 교집합 제외 {result.series.map(s=>s.name+" "+s.unmatched+"일").join(" / ")}. 휴장이나 지수·종목 누락은 보간하지 않으며, 실시간/체결 참고 가격이 아닙니다.</p></div>}
 </section>;
}
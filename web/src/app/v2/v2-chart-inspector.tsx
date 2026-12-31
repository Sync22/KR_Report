"use client";
import {useState} from "react";
import type {PointerEvent,KeyboardEvent} from "react";
import type {V2DisplayIndicator} from "@/domain/v2-chart-wire";
import styles from "./v2-preview.module.css";

type Bar={time:string;open:number;high:number;low:number;close:number;volume:number|null};
type Series="none"|"rsi14"|"atr14"|"volumeRatio20";
const labels={none:"숨김",rsi14:"RSI 14",atr14:"ATR 14",volumeRatio20:"거래량 비율 20봉"};
const fmt=(x:number|null|undefined)=>x==null?"미확인":x.toLocaleString("ko-KR",{maximumFractionDigits:2});
export function useChartCursor(rows:readonly Bar[],left:number,right:number){
 const [cursor,setCursor]=useState<number|null>(null);
 const visible=cursor===null?null:Math.max(0,Math.min(rows.length-1,cursor));
 const selected=visible??Math.max(0,rows.length-1);
 function point(e:PointerEvent<SVGSVGElement>){
  const width=e.currentTarget.getBoundingClientRect().width,rect=e.currentTarget.getBoundingClientRect();
  if(!width||!rows.length)return;
  const val=(e.clientX-rect.left)*750/width;
  setCursor(Math.max(0,Math.min(rows.length-1,Math.floor((val-left)/(right-left)*rows.length))));
 }
 function key(e:KeyboardEvent<SVGSVGElement>){
  if(!["ArrowLeft","ArrowRight","Home","End"].includes(e.key))return;
  e.preventDefault();setCursor(e.key==="Home"?0:e.key==="End"?rows.length-1:Math.max(0,Math.min(rows.length-1,selected+(e.key==="ArrowLeft"?-1:1))));
 }
 return {visible,selected,point,key,clear:()=>setCursor(null)};
}
export function ChartReadout({kind,rows,index,indicator}:{kind:"daily"|"minute";rows:readonly Bar[];index:number;indicator?:V2DisplayIndicator}){
 const b=rows[index],prev=index>0?rows[index-1]:null;
 if(!b)return null;
 const diff=prev?(b.close/prev.close-1)*100:null;
 return <div className={styles.chartReadout} data-v2-inspector={kind} data-v2-inspector-time={b.time} aria-live="off"><b>{kind==="daily"?b.time:b.time.slice(0,10)+" "+b.time.slice(11,16)}</b><span>시 <strong>{fmt(b.open)}</strong></span><span>고 <strong>{fmt(b.high)}</strong></span><span>저 <strong>{fmt(b.low)}</strong></span><span>종 <strong>{fmt(b.close)}</strong></span><span className={diff==null?"":diff>=0?styles.gain:styles.loss}>{diff==null?"—":(diff>0?"+":"")+diff.toFixed(2)+"%"}</span><span>량 <strong>{fmt(b.volume)}</strong></span><span>RSI <strong>{fmt(indicator?.rsi14)}</strong></span></div>;
}
export function TechnicalControl({rows,indicators,index}:{rows:readonly Bar[];indicators:readonly V2DisplayIndicator[];index:number}){
 const [series,setSeries]=useState<Series>("none");
 const actual=new Map(indicators.map(r=>[r.time,r]));
 const points=rows.map(b=>series==="none"?null:actual.get(b.time)?.[series]??null);
 const finite=points.filter((n):n is number=>typeof n==="number"&&Number.isFinite(n));
 const lo=series==="rsi14"?0:0,hi=series==="rsi14"?100:Math.max(series==="volumeRatio20"?1:0,...finite,1);
 const left=72,right=715,top=8,bottom=66,x=(i:number)=>left+(i+.5)*(right-left)/rows.length,y=(v:number)=>bottom-(v-lo)/(hi-lo)*(bottom-top);
 const segments:string[]=[];let line="";
 points.forEach((v,i)=>{if(v==null||!Number.isFinite(v)){if(line)segments.push(line);line="";return;}line+=(line?" ":"")+x(i)+","+y(v);});if(line)segments.push(line);
 const selected=points[index];
 return <section className={styles.indicatorControl} data-v2-technical-control="true" data-v2-indicator-series={series}><div className={styles.indicatorToolbar}><label>보조지표 <select aria-label="저장 자료 보조지표" value={series} onChange={e=>setSeries(e.target.value as Series)}>{Object.entries(labels).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label><span>{series==="none"?"확인할 보조지표 선택":labels[series]+" · 선택 봉 "+fmt(selected)}</span></div>
 {series!=="none"&&(finite.length?<svg data-v2-indicator-points={finite.length} viewBox="0 0 750 78" role="img" aria-label={labels[series]+" 실제 값"} className={styles.indicatorSvg}>
  {(series==="rsi14"?[30,70]:series==="volumeRatio20"?[1]:[hi/2]).map(v=><g key={v}><line x1={left} x2={right} y1={y(v)} y2={y(v)} stroke="#abbdb0" strokeDasharray="4 4"/><text x={left-7} y={y(v)+3} textAnchor="end" fontSize="10" fill="#617369">{fmt(v)}</text></g>)}
  {segments.map((pts,i)=><polyline key={i} points={pts} fill="none" stroke="#257c60" strokeWidth="1.4"/>)}
  {selected!=null&&<><line x1={x(index)} x2={x(index)} y1={top} y2={bottom} stroke="#748d7e" strokeDasharray="3 3"/><circle cx={x(index)} cy={y(selected)} r="3.2" fill="#257c60"/></>}
 </svg>:<p className={styles.muted}>해당 범위 지표 계산값 미확인</p>)}
 </section>;
}

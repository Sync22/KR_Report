"use client";
import {useState,useEffect} from "react";
import type {StoredMinuteObservation} from "@/server/v2-stored-minute";
import styles from "./v2-preview.module.css";
const fmt=(v:number)=>v.toLocaleString("ko-KR");
export default function V2StoredMinute({value}:{value:StoredMinuteObservation}){
 const [range,setRange]=useState(120),[mounted,setMounted]=useState(false);
 useEffect(()=>setMounted(true),[]);
 const rows=value.bars.slice(-range),lo=Math.min(...rows.map(x=>x.low)),hi=Math.max(...rows.map(x=>x.high)),pad=Math.max(1,(hi-lo)*.08),min=lo-pad,max=hi+pad;
 const start=Date.parse(rows[0].time),end=Date.parse(rows.at(-1)!.time),span=Math.max(60000,end-start+60000);
 const left=72,right=680,top=18,bottom=200,x=(time:string)=>left+(Date.parse(time)-start+30000)/span*(right-left),y=(n:number)=>bottom-(n-min)/(max-min)*(bottom-top),w=Math.max(.8,Math.min(9,((right-left)*60000/span)*.68)),vmax=Math.max(1,...rows.map(b=>b.volume??0));
 return <section className={styles.replayPanel} data-v2-stored-minute={value.session}><div className={styles.replayTop}><b className={styles.replayBadge}>Toss 저장 관측 · 체결 근거 아님</b><span>{value.observedAt.slice(11,19)} KST 수신 저장 · {value.bars.length}봉 · 내부 누락 {value.gaps}분 · 관심종목 세대 {value.manifestSession}{value.manifestSession!==value.session?" (이전 세대)":""}</span></div><div className={styles.chartModes}>{[60,120,1000].map(n=><button key={n} aria-pressed={range===n} onClick={()=>setRange(n)}>{n===1000?"전체":n+"봉"}</button>)}</div>
 {mounted?<svg className={styles.replaySvg} viewBox="0 0 700 275" role="img" aria-label="Toss 저장 실제 분봉, 미관측 시간은 빈칸" data-v2-stored-minute-chart="true">
 {[0,1,2,3,4].map(i=>{const v=min+(max-min)*i/4;return <g key={i}><line x1={left} x2={right} y1={y(v)} y2={y(v)} stroke="#dce5df" strokeDasharray="3 5"/><text x={left-7} y={y(v)+4} textAnchor="end" fontSize="12" fill="#65766c">{fmt(Math.round(v))}</text></g>})}
 {rows.map(b=><g key={b.time} data-v2-stored-minute-bar={b.time}><title>{b.time.slice(11,16)} 시 {fmt(b.open)} 고 {fmt(b.high)} 저 {fmt(b.low)} 종 {fmt(b.close)} 거래량 {b.volume===null?"미확인":fmt(b.volume)}</title><line x1={x(b.time)} x2={x(b.time)} y1={y(b.high)} y2={y(b.low)} stroke={b.close>=b.open?"#bd4137":"#346ab2"}/><rect x={x(b.time)-w/2} y={Math.min(y(b.open),y(b.close))} width={w} height={Math.max(1,Math.abs(y(b.open)-y(b.close)))} fill={b.close>=b.open?"#bd4137":"#346ab2"}/>{b.volume!==null&&<rect x={x(b.time)-w/2} y={248-b.volume/vmax*34} width={w} height={Math.max(.5,b.volume/vmax*34)} fill="#91b4a7"/>}</g>)}
 {[...new Set([0,Math.floor((rows.length-1)/2),rows.length-1])].map(i=><text key={i} x={x(rows[i].time)} y="270" fontSize="12" textAnchor={i===0?"start":i===rows.length-1?"end":"middle"} fill="#65766c">{rows[i].time.slice(11,16)}</text>)}
 </svg>:<div className={styles.chartEmpty}>차트 렌더링 준비 중</div>}
 <p className={styles.muted}>실제 저장값만 표시 · 누락 구간은 빈칸 · 정식 확정·E45·A/B·WS 수신·모의체결 판단과 별개 · 숨은 거래량 0 보정 없음.</p></section>;
}

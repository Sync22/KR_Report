"use client";
import {useState} from "react";
import Link from "next/link";
import type {ObservedRiskRow,RiskMetricKey} from "@/server/v2-public-observation";
import styles from "./v2-preview.module.css";
const labels:Record<RiskMetricKey,string>={return_5d_pct:"5일 수익률",return_22d_pct:"22일 수익률",return_63d_pct:"63일 수익률",volatility_22d_ann_pct:"22일 연율 변동성",volatility_63d_ann_pct:"63일 연율 변동성",max_drawdown_22obs_pct:"22봉 최대낙폭",max_drawdown_63obs_pct:"63봉 최대낙폭",max_drawdown_252obs_pct:"252봉 최대낙폭"};
const order=Object.keys(labels) as RiskMetricKey[];
export default function V2RiskTable({rows,formalCodes,basis}:{rows:ObservedRiskRow[];formalCodes:string[];basis:string}){
 const [group,setGroup]=useState<"all"|"formal"|"other">("all"),[sort,setSort]=useState<RiskMetricKey|"source">("source"),[direction,setDirection]=useState<"desc"|"asc">("desc");
 const formal=new Set(formalCodes),n=rows.filter(v=>formal.has(v.code)).length,selected=rows.filter(v=>group==="all"||(group==="formal"?formal.has(v.code):!formal.has(v.code)));
 const displayed=sort==="source"?selected:[...selected].sort((a,b)=>(a.metrics[sort].value-b.metrics[sort].value)*(direction==="asc"?1:-1)||a.code.localeCompare(b.code));
 return <>
  <div className={styles.chartModeBar} aria-label="분석 종목 범위">{(["all","formal","other"] as const).map(v=><button key={v} type="button" onClick={()=>setGroup(v)} aria-pressed={group===v} data-v2-risk-filter={v}>{v==="all"?"전체 "+rows.length:v==="formal"?"리포트 "+n:"기타 관측 "+(rows.length-n)}</button>)}</div>
  <div className={styles.indicatorToolbar}><label>관측 지표 정렬 <select value={sort} onChange={e=>setSort(e.target.value as typeof sort)} aria-label="리스크 정렬 지표"><option value="source">기존 순서</option>{order.map(k=><option key={k} value={k}>{labels[k]}</option>)}</select></label><button type="button" className={styles.compareToggle} disabled={sort==="source"} onClick={()=>setDirection(direction==="desc"?"asc":"desc")}>{direction==="desc"?"큰 값부터":"작은 값부터"}</button><span>{displayed.length}종목 · 동일 기준일</span></div>
  <div className={styles.secondaryTable}><table><thead><tr><th>종목</th>{order.map(k=><th key={k}>{labels[k]}</th>)}</tr></thead><tbody>{displayed.map(r=><tr key={r.code} data-v2-quant-row="true" data-v2-risk-group={formal.has(r.code)?"formal":"other"}><td><Link href={"/v2?"+new URLSearchParams({date:basis,view:"stock",stock:r.code})} prefetch={false}><b>{r.name}</b><small>{r.code} · {formal.has(r.code)?"리포트":"기타 관측"}</small></Link></td>{order.map(k=><td key={k} className={k.startsWith("return")?(r.metrics[k].value>0?styles.gain:r.metrics[k].value<0?styles.loss:""):k.startsWith("max_drawdown")?styles.loss:""} title={r.metrics[k].basisStart+" ~ "+r.metrics[k].basisEnd}>{r.metrics[k].value.toFixed(2)}%</td>)}</tr>)}</tbody></table></div>
 </>;
}
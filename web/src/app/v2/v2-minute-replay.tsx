"use client";
import {useEffect,useState} from "react";
import type {V2DisplayMinute} from "@/domain/v2-chart-wire";
import type {ChartLabPoint} from "@/domain/chart-lab/patterns";
import styles from "./v2-preview.module.css";
import {ChartReadout,TechnicalControl,useChartCursor} from "./v2-chart-inspector";
const fmt=(n:number|null|undefined)=>n==null?"미확인":n.toLocaleString("ko-KR",{maximumFractionDigits:1});
const kinds:Record<string,string>={"bull-flag":"상승 깃대","bear-flag":"하락 깃대","ascending-triangle":"상승 삼각형","descending-triangle":"하락 삼각형","symmetrical-triangle":"대칭 삼각형","support-breakout":"지지 이탈","resistance-breakout":"저항 돌파"};
export default function V2MinuteReplayView({minute}:{minute:V2DisplayMinute}){
 const [size,setSize]=useState(120),[mounted,setMounted]=useState(false),[active,setActive]=useState(0);
 useEffect(()=>setMounted(true),[]);
 const events=minute.patterns.filter(p=>p.kind!=="diagnostic"&&p.basis.endTime&&p.geometry&&(p.geometry.boundary||p.geometry.upper||p.geometry.lower)).sort((a,b)=>(b.basis.endTime??"").localeCompare(a.basis.endTime??""));
 const selected=events[active],rows=minute.regular.slice(-size),min0=Math.min(...rows.map(x=>x.low)),max0=Math.max(...rows.map(x=>x.high)),pad=Math.max((max0-min0)*.10,1),lo=min0-pad,hi=max0+pad;
 const left=72,right=715,top=19,bottom=225;
 const cursor=useChartCursor(rows,left,right);
 const x=(i:number)=>left+(i+.5)*(right-left)/rows.length,y=(v:number)=>bottom-(v-lo)/(hi-lo)*(bottom-top),barWidth=Math.max(1.2,Math.min(8,(right-left)/rows.length*.67)),maxV=Math.max(1,...rows.map(x=>x.volume??0));
 const index=new Map(rows.map((b,i)=>[b.time,i])),ind=new Map(minute.indicators.map(v=>[v.time,v]));
 const ticks=Array.from({length:5},(_,i)=>lo+(hi-lo)*i/4);
 function line(a:ChartLabPoint,b:ChartLabPoint,key:string){const i=index.get(a.time),j=index.get(b.time);return i===undefined||j===undefined?null:<line key={key} data-v2-minute-geometry="true" x1={x(i)} y1={y(a.price)} x2={x(j)} y2={y(b.price)} stroke="#8154bc" strokeWidth="2.2"/>;}
 function curve(key:"sma20"|"sma60"){return rows.map((b,i)=>{const v=ind.get(b.time)?.[key];return typeof v==="number"&&Number.isFinite(v)?x(i)+","+y(v):"";}).filter(Boolean).join(" ");}
 const geo=selected?.geometry;
 return <section className={styles.replayPanel} data-v2-minute-basis={minute.basis} data-v2-minute-count={minute.regular.length} data-v2-minute-live-verified="false">
  <div className={styles.replayTop}><span className={styles.replayBadge}>다음 날 재수집한 네이버 KRX 분봉 · 실시간 검증 아님</span><span>{minute.basis} · 09:00–15:19 · 380/380 관측</span></div>
  <div className={styles.replayToolbar}><div><b>분봉 복기 · 패턴·지지저항</b><small>첫 봉 거래량 미확인 · 분석 {minute.analysisCount}봉 · 확정/실수신 경로 별개</small></div><div className={styles.chartModes}>{[60,120,380].map(n=><button key={n} aria-pressed={size===n} onClick={()=>setSize(n)}>{n}봉</button>)}</div></div>
  <ChartReadout kind="minute" rows={rows} index={cursor.selected} indicator={ind.get(rows[cursor.selected]?.time)}/>
  <div className={styles.replayLegend}><span><i className={styles.sma20}/>SMA20</span><span><i className={styles.sma60}/>SMA60</span><span><i className={styles.patternLegend}/>선택 경계</span><span>연속 누적거래량 차분</span></div>
  {mounted?<svg className={styles.replaySvg} viewBox="0 0 750 306" role="img" aria-label="실제 다음 날 관측 KRX 1분봉, 거래량, 패턴 경계" data-v2-minute-chart="true" tabIndex={0} onPointerMove={cursor.point} onPointerDown={cursor.point} onPointerLeave={cursor.clear} onKeyDown={cursor.key}>
  {ticks.map((v,i)=><g key={i}><line x1={left} x2={right} y1={y(v)} y2={y(v)} stroke="#dae3dd" strokeDasharray="3 4"/><text x={left-7} y={y(v)+4} textAnchor="end" fontSize="12" fill="#65766c">{fmt(Math.round(v))}</text></g>)}
  {rows.map((r,i)=><g key={r.time} data-v2-minute-row={r.time}><title>{r.time.slice(11,16)} 시 {fmt(r.open)} 고 {fmt(r.high)} 저 {fmt(r.low)} 종 {fmt(r.close)} · 거래량 {fmt(r.volume)}</title><line x1={x(i)} x2={x(i)} y1={y(r.high)} y2={y(r.low)} stroke={r.close>=r.open?"#bd4137":"#346ab2"}/><rect x={x(i)-barWidth/2} y={Math.min(y(r.open),y(r.close))} width={barWidth} height={Math.max(1.2,Math.abs(y(r.open)-y(r.close)))} fill={r.close>=r.open?"#bd4137":"#346ab2"}/>{r.volume!==null&&<rect x={x(i)-barWidth/2} y={274-r.volume/maxV*40} width={barWidth} height={Math.max(.5,r.volume/maxV*40)} fill={r.close>=r.open?"#dba59d":"#a4b9d8"}/>}</g>)}
  <polyline fill="none" points={curve("sma20")} stroke="#078e72" strokeWidth="1.4"/><polyline fill="none" points={curve("sma60")} stroke="#be8637" strokeWidth="1.4"/>
  {geo?.boundary&&line(geo.boundary.start,geo.boundary.end,"boundary")}{geo?.upper&&line(geo.upper.start,geo.upper.end,"upper")}{geo?.lower&&line(geo.lower.start,geo.lower.end,"lower")}
  {events.slice(0,12).map((p,i)=>{const j=index.get(p.basis.endTime??"");return j===undefined?null:<circle key={i} cx={x(j)} cy={y(rows[j].close)} r={p===selected?5:3} fill={p===selected?"white":"#b4a0d0"} stroke="#8154bc"><title>{kinds[p.kind]??p.kind}</title></circle>})}
  {cursor.visible!==null&&<g pointerEvents="none"><line data-v2-crosshair="true" x1={x(cursor.visible)} x2={x(cursor.visible)} y1={top} y2={275} stroke="#65766c" strokeDasharray="4 4"/><line x1={left} x2={right} y1={y(rows[cursor.visible].close)} y2={y(rows[cursor.visible].close)} stroke="#65766c" strokeDasharray="4 4"/></g>}
  {[0,Math.floor((rows.length-1)/2),rows.length-1].map(i=><text key={i} x={x(i)} y="295" textAnchor={i===0?"start":i===rows.length-1?"end":"middle"} fontSize="12" fill="#65766c">{rows[i].time.slice(11,16)}</text>)}
  </svg>:<div className={styles.chartEmpty}>차트 렌더링 준비 중</div>}
  <TechnicalControl rows={rows} indicators={minute.indicators} index={cursor.selected}/>
  <div className={styles.minuteFacts}><div><span>15:19 마지막 연속봉</span><b>{fmt(minute.regular.at(-1)?.close)}원</b></div><div><span>15:30 단일가 종가 관측</span><b>{fmt(minute.auction.close)}원</b></div><div><span>{minute.latest.time.slice(11,16)} 장후 관측</span><b>{fmt(minute.latest.close)}원</b></div></div>
  <p className={styles.muted}>15:20–15:29 단일가 구간을 임의 생성하지 않음. 장후 {minute.afterCount}개 추가 관측은 분리, 전체 {minute.allCount}행. 45초 내 실수신·체결 근거는 미검증.</p>
  <div className={styles.patternListHead}><h3>분봉 패턴 관측</h3><span>{events.length}건 · 실제 복기</span></div>
  {events.length?<div className={styles.patternList}>{events.slice(0,6).map((p,i)=><button key={i} aria-pressed={active===i} onClick={()=>{setActive(i);setSize(380);}}><b>{kinds[p.kind]??p.kind}</b><small>{p.basis.endTime?.slice(11,16)} · {p.ruleVersion}</small><span>{fmt(p.geometry.boundary?.end.price??p.geometry.upper?.end.price??p.geometry.lower?.end.price)}원</span></button>)}</div>:<p className={styles.muted}>검출된 패턴 없음</p>}
 </section>;
}

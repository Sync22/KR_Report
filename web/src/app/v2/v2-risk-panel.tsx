import "server-only";
import V2RiskTable from "./v2-risk-table";
import type {ObservedRisk,ObservedRiskRow,RiskMetricKey} from "@/server/v2-public-observation";
import styles from "./v2-preview.module.css";
const fmt=(v:number)=>v.toFixed(2)+"%";
const labels:Record<RiskMetricKey,string>={return_5d_pct:"5일 단순 수익률",return_22d_pct:"22일 단순 수익률",return_63d_pct:"63일 단순 수익률",volatility_22d_ann_pct:"22일 연율 변동성",volatility_63d_ann_pct:"63일 연율 변동성",max_drawdown_22obs_pct:"22봉 최대낙폭",max_drawdown_63obs_pct:"63봉 최대낙폭",max_drawdown_252obs_pct:"252봉 최대낙폭"};
const order=Object.keys(labels) as RiskMetricKey[];
function valueTone(key:RiskMetricKey,value:number){return key.startsWith("return")?(value>0?styles.gain:value<0?styles.loss:""):key.startsWith("max_drawdown")?styles.loss:"";}
export function RiskPanel({row,source}:{row:ObservedRiskRow;source:ObservedRisk}){
 return <section className={styles.ledger} data-v2-quant-risk={row.code}><div className={styles.sectionHead}><div><span className={styles.eyebrow}>GS QUANT / LOCAL ANALYTICS</span><h2>과거 가격 변동·리스크 통계</h2></div><span className={styles.count}>{source.engine}</span></div><p className={styles.secondaryBasis}>네이버 공개 일봉 300개 · {source.basis} 기준 · 원본 가격 수정 정책 미공개 · 포트폴리오 위험/미래 예측 아님</p>
 <div className={styles.riskMetrics}>{order.map(k=><div key={k}><small>{labels[k]}</small><strong className={valueTone(k,row.metrics[k].value)}>{fmt(row.metrics[k].value)}</strong><span>{row.metrics[k].basisStart.slice(5)} → {row.metrics[k].basisEnd.slice(5)} · {row.metrics[k].observations} 관측</span></div>)}</div><p className={styles.muted}>변동성은 일별 단순수익률 표본 표준편차 × √252로 연율화. 최대낙폭은 해당 관찰봉 구간의 최고점 대비 최저 낙폭(음수)입니다. 실제 native 계산/독립 수식 {row.validationCount.toLocaleString()}값 × {row.runs}회 대조.</p>
 </section>;
}
export function RiskComparison({source,formalCodes}:{source:ObservedRisk;formalCodes:string[]}){
 return <section className={styles.ledger} data-v2-quant-comparison={source.basis}><div className={styles.sectionHead}><div><span className={styles.eyebrow}>GS QUANT / RESEARCH UNIVERSE</span><h2>실제 과거 가격·리스크 비교</h2></div><span className={styles.count}>{source.rows.length}종목</span></div><p className={styles.secondaryBasis}>{source.basis} · 공개 가격 원본 관측값 · 미래 수익/위험 점수 아님 · 조정가격 정책 미공개</p><V2RiskTable rows={source.rows} formalCodes={formalCodes} basis={source.basis}/><p className={styles.muted}>전체 종목의 자료 시점은 동일, 리포트 분류는 당일 저장 집계 기준. 수치 정렬은 관측값 탐색일 뿐 투자 추천이나 정식 A/B 결과가 아닙니다.</p></section>;
}

import "server-only";
import Link from "next/link";
import type {LatencyEvidence} from "@/server/v2-latency-evidence";
import styles from "./v2-preview.module.css";
const sec=(ms:number|undefined)=>ms===undefined?"미확인":(ms/1000).toFixed(3)+"초";
const n=(x:number|undefined)=>x===undefined?"미확인":x.toLocaleString();
export default function V2LatencyPanel({evidence:e}:{evidence:LatencyEvidence}){
 const d=e.selected,r=d.naver_raw,c=d.naver_confirmed,t=d.toss_observation,w=e.ws,a=e.audit;
 return <section className={styles.ledger} data-v2-latency-evidence={d.date}>
 <div className={styles.sectionHead}><div><span className={styles.eyebrow}>ACTUAL RECEIPTS / LATENCY &amp; FINALITY</span><h2>분봉 수집·모의체결 검증</h2></div><span className={styles.count}>운영 기록 재분석</span></div>
 <p className={styles.secondaryBasis}>{d.date} 운영 실제 저장 기록 · E=분봉 종료 시각 · 신규 공급자 호출/DB 수정/정식 체결 승격 없음</p>
 <div className={styles.riskMetrics}>
  <div><small>45초 이내 첫 수신</small><strong>{r.timely_expected_pct.toFixed(2)}%</strong><span>{n(r.timely_e45)} / {n(r.expected_keys)} 예정 키</span></div>
  <div><small>정식 확정 소요 P95</small><strong>{sec(c.lag_ms.p95)}</strong><span>{n(c.timely_e45)} / {n(c.expected_keys)} 45초 이내</span></div>
  <div><small>첫 파싱 응답의 요청 시점 P95</small><strong>{sec(r.first_delivery_request_after_bar_end_ms?.p95)}</strong><span>해당 요청 처리 {sec(r.request_duration_ms?.p95)}</span></div>
  <div><small>첫 관측 OHLCV = 최종</small><strong>{d.naver_revision.first_raw_ohlcv_equal_confirmed_pct.toFixed(2)}%</strong><span>{n(d.naver_revision.first_raw_ohlcv_equal_confirmed)} / {n(d.naver_revision.confirmed_rows)} 확정 연결</span></div>
 </div>
 <div className={styles.secondaryTable}><table><thead><tr><th>레인</th><th>관측 / 예정</th><th>E+45 이내</th><th>지연 P50</th><th>지연 P95</th><th>최대</th></tr></thead><tbody>
 {[["네이버 첫 수신",r],["네이버 정식 확정",c],["토스 저장 관측",t]].map(([label,v])=>{const l=v as typeof r;return <tr key={String(label)}><td>{String(label)}</td><td>{n(l.observed_keys)} / {n(l.expected_keys)}</td><td>{n(l.timely_e45)} ({l.timely_expected_pct.toFixed(2)}%)</td><td>{sec(l.lag_ms.p50)}</td><td>{sec(l.lag_ms.p95)}</td><td>{sec(l.lag_ms.max)}</td></tr>})}
 </tbody></table></div>
 <p className={styles.muted}>네이버 확정 범위 09:01–15:16 (6종목×376분), 토스 관측 범위 09:00–15:14 (6종목×375분). 서로 다른 분모. 수신 기록이지 DB 저장·소비자가 사용 가능해진 시각은 미확인입니다.</p>
 {a&&<><div className={styles.sectionHead}><div><span className={styles.eyebrow}>EXACT REQUEST / ROOT CAUSE</span><h2>실제 최초 요청과 파싱 차이</h2></div><span className={styles.count}>원본 요청 대사</span></div>
 <div className={styles.riskMetrics}><div><small>실제 요청 발행 P95</small><strong>{sec(a.dispatchP95)}</strong><span>최대 {sec(a.dispatchMax)}</span></div><div><small>늦은 파싱인데 E+45 HTTP200</small><strong>{n(a.lateAlreadyHttp200)}건</strong><span>늦은 파싱 키 전체</span></div><div><small>미수신 / 이미 HTTP200</small><strong>{n(a.missingAlreadyHttp200)}건</strong><span>정확한 분봉 요청 기록 없음 {n(a.missingNoRequest)}건</span></div><div><small>순위 선행 / 미선행 P95</small><strong>{sec(a.rankP95)} / {sec(a.noRankP95)}</strong><span>연관 측정, 지연 단독 원인 아님</span></div></div>
 <p className={styles.muted}>늦은 분봉은 모두 종료+45초 이내 같은 분의 HTTP200 응답이 있었습니다. 해당 응답 본문/파서 결정 영수증이 보존되지 않아 제공자 분봉 공개 지연인지 파서 거부인지 아직 구별할 수 없습니다. 최초 요청 지연이나 단순 HTTP 지연으로 단정하지 않습니다.</p></>}
 <p className={styles.secondaryBasis}>정식 확정 규칙: 정식 확정은 종료+60초 이후 두 동일 관측(+40초 간격)을 요구하여 명목상 {e.formalEarliestMs/1000}초, 허용 시계오차 포함 최소 {e.formalAbsoluteEarliestMs/1000}초입니다. 45초 목표는 최초 관측/연구 신호와 정식 확정을 분리해야 하며, 체결 인증 조건은 완화하지 않습니다.</p>
 <div className={styles.sectionHead}><div><span className={styles.eyebrow}>WS / PAPER / A-B</span><h2>호가·체결·A/B 증거</h2></div><span className={styles.count}>{d.observation_receipts.last_state}</span></div>
 <div className={styles.riskMetrics}>
 <div><small>저장 호가</small><strong>{n(w.stored_quote_ticks)}</strong><span>{w.phase_counts?.unknown!==undefined?"거래 단계 미확정 "+n(w.phase_counts.unknown):"동일일 WS 타이밍 아카이브 없음"}</span></div>
 <div><small>수신 / 내부 전달 P95</small><strong>{sec(w.source_to_receive_p95_ms)} / {sec(w.mailbox_to_observed_p95_ms)}</strong><span>{w.rolling_timing_sample_count!==undefined?"롤링 표본 "+n(w.rolling_timing_sample_count):"미확인"}</span></div>
 <div><small>연구용 가상 체결 / 정식</small><strong>{e.research?n(e.research.stored_hypothetical_fills)+" / "+n(e.research.formal_fills_recorded):"미확인"}</strong><span>{e.research?"호가 일치 "+n(e.research.exact_quote_tick_matches)+"건 · 서명 재검증 0건":"동일일 원장 증거 없음"}</span></div>
 <div><small>공식 A/B / 체결 자격</small><strong>{n(d.observation_receipts.formal_ab_eligible_true)} / {n(d.observation_receipts.fill_eligible_true)}</strong><span>{d.observation_receipts.n}개 관측 영수증</span></div>
 </div>
 <details className={styles.other}><summary>장전·장후 실제 영수증 / 원인 <span>{d.ab_receipts.length}건</span></summary><div className={styles.secondaryTable}><table><thead><tr><th>단계</th><th>시간 KST</th><th>판정</th></tr></thead><tbody>{d.ab_receipts.map(a=><tr key={a.phase}><td>{a.phase}</td><td>{a.checked_at.slice(11,19)}</td><td>{a.state}</td></tr>)}</tbody></table></div><p className={styles.muted}>{d.supervisor.state} · {d.supervisor.reason}. {t.manifest_sessions?.join(", ")} 토스 manifest session. {w.mailbox_writes!==undefined?"내부 저장 시도 "+n(w.mailbox_writes)+", 실패 "+n(w.mailbox_failures):"WS 동시간대 원본 로그 미확인"}. 공급자 장애나 무신호로 단정하지 않습니다.</p></details>
 <div className={styles.links}>{e.dates.map(v=><Link key={v.date} prefetch={false} href={"/v2?date="+v.date+"&view=intraday"}>{v.date.slice(5)} 실측 비교 ↗</Link>)}</div>
 </section>;
}
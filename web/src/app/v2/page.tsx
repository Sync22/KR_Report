import "server-only";
import Link from "next/link";
import {headers} from "next/headers";
import {isV2PublishedObservation} from "@/server/v2-chart-replay";
import { mainCandidateReasonLabels } from "@/domain/main-top2";
import { isArchiveSnapshot } from "@/domain/archive";
import { isBusinessDate, isDailySnapshot } from "@/domain/daily";
import { isCandidateEvidenceSnapshot, type CandidateEvidenceRow } from "@/domain/candidate-evidence";
import { isStockDetailSnapshot } from "@/domain/stocks";
import { getArchiveSnapshot } from "@/server/archive";
import { getDailySnapshot } from "@/server/daily-snapshot";
import { getCandidateEvidenceSnapshot } from "@/server/candidate-evidence";
import { getStockDetailSnapshot } from "@/server/stock-detail";
import styles from "./v2-preview.module.css";
import V2IntradayPanel from "./v2-intraday-panel";
import V2MarketBand from "./v2-market-band";
import V2Secondary,{secondaryTitles,type SecondaryView} from "./v2-secondary";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const metadata = { title: "KR Report · Research Desk" };
type PageProps = Readonly<{searchParams: Promise<Record<string,string|string[]|undefined>>}>;
const num = (value: number | null | undefined) => value == null ? "—" : new Intl.NumberFormat("ko-KR").format(value);
const money = (value: number | null | undefined) => value == null ? "미확인" : num(value) + "원";
const priceRange = (a: number | null, b: number | null) => a == null && b == null ? "미확인" : a === b || a == null || b == null ? money(a ?? b) : num(a) + "–" + money(b);
const safe = async (fn: () => unknown) => Promise.resolve().then(fn).catch(() => null);
function target(row: CandidateEvidenceRow) {
  const {target_price_min: min, target_price_max: max} = row.report_summary;
  return priceRange(min,max);
}
function newsLabel(row: CandidateEvidenceRow) {
  const n = row.news_observation_badge;
  return n.available ? n.connection_label || n.display_label : "뉴스 근거 미수집";
}
function EvidenceList({items, empty}: {items: string[]; empty: string}) {
  return items.length ? <ul className={styles.list}>{items.map((v,i)=><li key={i}>{v}</li>)}</ul> : <p className={styles.muted}>{empty}</p>;
}

export default async function PublicV2Page({searchParams}: PageProps) {
  const query = await searchParams;
  const h=await headers(),published=isV2PublishedObservation(h.get("host"),h.get("x-forwarded-host"));
  const intraday = query.view === "intraday";
  const secondary=typeof query.view==="string"&&Object.hasOwn(secondaryTitles,query.view)?query.view as SecondaryView:null;
  const selectedView=intraday?"intraday":secondary??"research";
  const ar = await safe(() => getArchiveSnapshot(80));
  const archive = isArchiveSnapshot(ar) ? ar : null;
  const date = typeof query.date === "string" && isBusinessDate(query.date) ? query.date : archive?.dates[0]?.business_date ?? "";
  const [d,c] = date ? await Promise.all([safe(()=>getDailySnapshot(date)),safe(()=>getCandidateEvidenceSnapshot(date,8))]) : [null,null];
  const daily = date && isDailySnapshot(d,date) ? d : null;
  const evidence = date && isCandidateEvidenceSnapshot(c,date) ? c : null;
  const rows = evidence?.rows ?? [];
  const top = rows.filter(row=>row.selected);
  const others = rows.filter(row=>!row.selected);
  const selected = rows.find(row=>row.stock_code === query.stock) ?? top[0] ?? rows[0] ?? null;
  const raw = selected ? await safe(()=>getStockDetailSnapshot(date,selected.stock_code)) : null;
  const detail = selected && isStockDetailSnapshot(raw,date,selected.stock_code) ? raw : null;
  const reference = daily?.market_briefing?.index_summary?.reference_date;
  const historical = reference && reference !== date;
  const historicalLines = historical ? [...(daily?.market_briefing?.market_reference_lines ?? []),...(daily?.market_briefing?.check_points ?? [])] : [];
  const prefix = "/daily/" + date;
  const dateHref = (day:string) => "/v2?"+new URLSearchParams({date:day,...(selectedView!=="research"?{view:selectedView}:{}),...(secondary==="stock"&&typeof query.stock==="string"&&/^\d{6}$/.test(query.stock)?{stock:query.stock}:{}),...(secondary==="rotation"?Object.fromEntries(["market","period","sort"].flatMap(k=>typeof query[k]==="string"?[[k,query[k]]]:[])): {})});
  const stockHref = (code:string) => "/v2?"+new URLSearchParams({date,stock:code})+"#stock-detail";
  const recentDates = archive?.dates.slice(0,5) ?? [];
  const sameDatePrice = detail?.market_reference?.business_date === date ? detail.market_reference : null;
  const reportTitles = detail?.reports ?? [];
  const revision = selected?.target_price_revision;
  const pastPrice = detail?.recent_volume_days.items.find(item=>item.business_date < date && item.close_price != null);
  const titles = [...new Set([...(detail?.news_observation_detail.top_titles ?? []),detail?.news_observation_detail.top_title ?? ""].filter(Boolean))].slice(0,4);
  return <div className={styles.page}>
    <main className={styles.shell} id="surface-v2-app">
      <header className={styles.masthead}>
        <div className={styles.brand}><span className={styles.mark}>KR</span><span>KR REPORT <small>RESEARCH DESK</small></span></div>
        <nav aria-label="주요 메뉴" className={styles.nav}>
          <Link href="/" prefetch={false}>기존 메인</Link><Link href={"/v2?date="+date+"&view=archive"} prefetch={false}>아카이브</Link>
          {date && <><Link href={"/v2?date="+date+"&view=rotation"} prefetch={false}>산업</Link><Link href={"/v2?date="+date+"&view=etf"} prefetch={false}>ETF</Link><Link href={"/v2?date="+date+"&view=observations"} prefetch={false}>관찰</Link></>}
        </nav>
        <span className={styles.preview}>{published?"운영 관측":"DEV PREVIEW"}</span>
      </header>
      <div className={styles.heading}>
        <div><div className={styles.eyebrow}>DAILY BRIEF / {date || "날짜 없음"}</div><h1>{secondary?secondaryTitles[secondary]:intraday?"장중·실시간":"오늘의 리서치"}</h1><p>{secondary?"저장 근거의 기준일·범위를 확인하고 다음 분석으로 이어갑니다.":intraday?"시장 흐름·후보 가격과 수급·장중 리포트 관측":"시장 상태를 확인하고, 선정된 종목의 근거를 비교합니다."}</p></div>
        <nav className={styles.dates} aria-label="리포트 날짜">
          {!recentDates.some(item=>item.business_date===date) && date && <span className={styles.activeDate}>{date}</span>}
          {recentDates.map(item=><Link key={item.business_date} href={dateHref(item.business_date)} aria-current={item.business_date===date?"date":undefined} className={item.business_date===date?styles.activeDate:""} prefetch={false}>{item.business_date.slice(5).replace("-",".")}</Link>)}
          <details className={styles.dateMore}><summary>더보기</summary><div>{archive?.dates.slice(5).map(item=><Link key={item.business_date} href={dateHref(item.business_date)} prefetch={false} aria-current={item.business_date===date?"date":undefined}>{item.business_date}</Link>)}</div></details>
        </nav>
      </div>
      <V2MarketBand date={date} daily={daily} latestDate={archive?.dates[0]?.business_date??null}/>
      {historical && <details data-v2-history="true" className={styles.history}><summary>과거 시장 참고 · {reference} <span>당일 자료 아님</span></summary><EvidenceList items={historicalLines} empty="과거 참고값 없음"/></details>}
      <nav className={styles.workspaceTabs} aria-label="V2 작업 공간"><Link href={"/v2?date="+date} prefetch={false} aria-current={selectedView==="research"?"page":undefined}>리서치 <small>선정·근거</small></Link><Link data-v2-intraday-tab="true" href={"/v2?date="+date+"&view=intraday"} prefetch={false} aria-current={intraday?"page":undefined}>장중·실시간 <small>시세·수급·차트</small></Link>{Object.entries(secondaryTitles).map(([view,label])=><Link key={view} href={"/v2?date="+date+"&view="+view} prefetch={false} aria-current={secondary===view?"page":undefined}>{label}</Link>)}</nav>
      {secondary&&date?<V2Secondary view={secondary} date={date} query={query} archive={archive} daily={daily}/>:intraday&&date?<V2IntradayPanel date={date} latestDate={archive?.dates[0]?.business_date??null} requestedStock={typeof query.stock==="string"?query.stock:null} requestedChart={query.chart==="minute"?"minute":null}/>:<>
      <div className={styles.workspace}>
        <section data-v2-top2="true" aria-labelledby="candidate-heading" className={styles.ledger}>
          <div className={styles.sectionHead}><div><span className={styles.eyebrow}>01 / COMPARE</span><h2 id="candidate-heading">우선 관찰 종목</h2></div><span className={styles.count}>{top.length} / 2</span></div>
          <p className={styles.subline}>저장된 선정 순서 · 목표가 집계 비교 / 뉴스 연결 근거</p>
          {top.length ? <div className={styles.compareGrid}>{top.map((row,i)=><Link key={row.stock_code} data-stock={row.stock_code} aria-current={selected?.stock_code===row.stock_code?"true":undefined} href={stockHref(row.stock_code)} prefetch={false} className={styles.compare}>
            <div className={styles.rowHeading}><span className={styles.rank}>0{i+1}</span><div><h3>{row.stock_name}</h3><span className={styles.ticker}>{row.stock_code}</span></div><span className={styles.arrow}>↗</span></div>
            <p className={styles.thesis}>{mainCandidateReasonLabels(row)[0]||"리포트 저장 근거"}</p>{row.target_price_revision?.available&&row.target_price_revision.previous_date&&<div className={styles.previous}><span>이전 집계 · {row.target_price_revision.previous_date}</span><b>{priceRange(row.target_price_revision.previous_min,row.target_price_revision.previous_max)}</b></div>}
            <dl className={styles.facts}><div><dt>리포트 목표가</dt><dd>{target(row)}</dd></div><div><dt>리포트 수</dt><dd>{num(row.report_summary.report_count)}건</dd></div><div><dt>뉴스 연결</dt><dd>{newsLabel(row)}</dd></div><div><dt>직접 / 주의</dt><dd>{row.news_observation_badge.available?num(row.news_observation_badge.direct_count)+" / "+num(row.news_observation_badge.caution_count):"미확인"}</dd></div></dl>
            {row.missing_information.length>0 && <p className={styles.gap}>{row.missing_information.join(" · ")}</p>}
          </Link>)}</div>:<div className={styles.empty}>선택 날짜에 확정된 우선 관찰 종목이 없습니다.</div>}
          <details className={styles.other}><summary>그 외 관찰 후보 <span>{others.length}개</span></summary>{others.length?<div className={styles.otherList}>{others.map(row=><Link href={stockHref(row.stock_code)} prefetch={false} key={row.stock_code} data-stock={row.stock_code} aria-current={selected?.stock_code===row.stock_code?"true":undefined}><b>{row.stock_name}</b><span>{mainCandidateReasonLabels(row)[0]||"리포트 근거"}</span><span>{target(row)}</span></Link>)}</div>:<p className={styles.muted}>추가 후보 없음</p>}</details>
          {date&&<div className={styles.links}><Link href={prefix+"/candidates"} prefetch={false}>전체 후보 ↗</Link><Link href={"/v2?date="+date+"&view=stocks"} prefetch={false}>전체 리포트 ↗</Link><Link href={"/v2?date="+date+"&view=rotation"} prefetch={false}>산업 순환매 ↗</Link><Link href={"/v2?date="+date+"&view=intraday"} prefetch={false}>장중 관측 ↗</Link></div>}
        </section>
        <section data-v2-detail="true" id="stock-detail" aria-labelledby="detail-heading" className={styles.detail}>
          <div className={styles.sectionHead}><div><span className={styles.eyebrow}>02 / EVIDENCE</span><h2 id="detail-heading">종목 근거</h2></div>{selected&&<Link className={styles.detailLink} href={"/v2?"+new URLSearchParams({date,view:"stock",stock:selected.stock_code})} prefetch={false}>종목 상세 ↗</Link>}</div>
          {selected?<><div className={styles.detailTitle}><h3>{selected.stock_name}</h3><span className={styles.ticker}>{selected.stock_code}</span></div>
          <div className={styles.pricePair}><div><span>당일 저장 종가</span><strong>{money(sameDatePrice?.close_price)}</strong></div><div><span>리포트 목표가</span><strong>{target(selected)}</strong></div></div>
          {revision?.available&&revision.previous_date&&<div data-v2-revision="true" className={styles.revision}><span>이전 일자별 목표가 집계</span><b>{revision.previous_date} · {priceRange(revision.previous_min,revision.previous_max)}</b><small>증권사별 목표가 변경 방향과 일자별 집계 방향은 다를 수 있습니다.</small></div>}
          <div className={styles.detailBlock}><h4>선정·관찰 근거</h4><EvidenceList items={[...new Set([...mainCandidateReasonLabels(selected),...mainCandidateReasonLabels(selected,selected.evidence_layers.primary)])].slice(0,4)} empty="근거 미확인"/></div>
          <div className={styles.detailBlock}><h4>리포트 <small>{reportTitles.length}건</small></h4>{reportTitles.length?<ul className={styles.list}>{reportTitles.slice(0,4).map((r,i)=><li key={i}><b>{r.title_display||r.title||r.report_title}</b><small>{r.broker_name} · {r.target_price_display}</small></li>)}</ul>:<p className={styles.muted}>{detail?"당일 리포트 상세 없음":"저장 상세 미확인"}</p>}</div>
          <div className={styles.detailBlock}><h4>뉴스 <small>{newsLabel(selected)}</small></h4><EvidenceList items={titles} empty={selected.news_observation_badge.reason||"저장 뉴스 없음"}/></div>
          <details className={styles.more}><summary>수급·연관 산업 및 데이터 공백</summary>{pastPrice&&<p data-v2-past-price="true" className={styles.pastPrice}>과거 종가 참고 · {pastPrice.business_date} <b>{money(pastPrice.close_price)}</b> (당일 가격 아님)</p>}<h4>연관 산업</h4><EvidenceList items={detail?.related_context.categories.map(x=>x.display)||[]} empty="저장 연관 산업 없음"/><h4>확인 필요</h4><EvidenceList items={[...new Set([...selected.missing_information,])]} empty="추가 공백 없음"/></details>
          </>:<div className={styles.empty}>표시할 종목이 없습니다.</div>}
        </section>
      </div>
      </>}
      <footer className={styles.footer}><span>선택일 {date||"—"} · 저장된 자료만 표시</span><span>관찰용 리서치 · 투자 추천 아님</span></footer>
    </main>
  </div>;
}

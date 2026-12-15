import Link from "next/link";
import { readMainSectorBrief } from "@/domain/main-sector-brief";

export default function MainSectorBrief({ date, daily }: { date: string; daily: unknown }) {
  const brief = readMainSectorBrief(daily, date);
  return (
    <section className="market-glance-block main-sector-brief" aria-labelledby="main-sector-heading">
      <h3 id="main-sector-heading">리포트 집중 업종</h3>
      {brief?.status === "ranked" ? (
        <ul className="main-sector-list">
          {brief.rows.map((row) => (
            <li key={row.name}>
              <Link href={"/daily/" + date + "/category?type=sector&display_name=" + encodeURIComponent(row.name)} prefetch={false}><strong>{row.name}</strong></Link>
              <span>리포트 {row.reports}건 · {row.stocks}종목</span>
              <small>{row.snapshotDate ? <>분류 <time dateTime={row.snapshotDate}>{row.snapshotDate}</time></> : "최근 저장 분류 참고"}</small>
            </li>
          ))}
        </ul>
      ) : <p className="market-glance-evidence">{!brief ? "선택일 업종 집계 확인 불가"
        : brief.status === "no-reports" ? "선택일 저장 리포트 없음" : "집계할 업종 분류 없음"}</p>}
      {brief?.status === "ranked" || brief?.unknown ? <p className="market-glance-evidence">
        선택일 저장 리포트 {brief.totalReports}건 · 분류 확인분만 집계 · 시장 거래대금 순위 아님
        {brief.unknown ? <> · 업종 미확인 {brief.unknown.reports}건 / {brief.unknown.stocks}종목</> : null}
      </p> : null}
      <Link href={`/daily/${date}/rotation#toss-sectors`} prefetch={false}>토스 산업별 순위와 기간별 흐름 →</Link>
    </section>
  );
}

import { periods, readSectorBoard, sectorFilters, type SectorQuery } from "@/server/toss-sectors";
import { headers } from "next/headers";
import { isChartLabLocalHost } from "@/server/chart-lab-local";
import { refreshSectorMarket } from "@/server/toss-sector-refresh";
import { sectorOperatorWindow } from "@/server/toss-sector-operator";
import styles from "./toss-sectors.module.css";

const messages = {
  updated: "현재 5분 구간의 산업 순위 12개를 새로 저장했습니다.",
  partial: "일부 순위 또는 상세 자료를 갱신하지 못했습니다. 각 자료의 저장 시각을 확인하세요.",
  cached: "저장된 순위를 사용합니다. 수동 조회는 같은 세션에서 최대 15분간 재사용하며 예약 수집은 5분 단위입니다.",
  no_session: "유효한 기존 토스 인증 세션이 없어 갱신하지 못했습니다.",
  closed: "토스 거래 일정상 현재 이 시장의 운영시간이 아닙니다.",
  unauthorized: "토스가 기존 세션 또는 접근 권한을 거부했습니다. 재발급이나 재시도 없이 중단했습니다.",
  limited: "토스 호출 한도에 도달해 갱신을 중단했습니다.",
  calendar_error: "토스 거래 일정을 확인하지 못해 갱신을 보류했습니다.",
  failed: "산업 데이터 갱신을 완료하지 못했습니다. 저장 시각을 확인하세요.",
};

function won(value: number | null) {
  if (value === null) return "—";
  const trillion = value >= 1e12;
  return (value / (trillion ? 1e12 : 1e8)).toLocaleString("ko-KR", { maximumFractionDigits: 2 }) + (trillion ? "조" : "억");
}

export default async function TossSectors({ query, stocks }: {
  query: SectorQuery;
  stocks?: Record<string, unknown>[];
}) {
  const filters = sectorFilters(stocks ? { ...query, market: "KR" } : query);
  const h = await headers();
  const local = !stocks && isChartLabLocalHost(h.get("host"), h.get("x-forwarded-host")) &&
    ["127.0.0.1", "::1", null].includes(h.get("x-forwarded-for")) && !h.has("cf-connecting-ip") && !h.has("forwarded");
  const requested = local && query.refresh === filters.market && query.market === filters.market &&
    !h.has("next-router-prefetch") && !h.has("purpose") && h.get("sec-fetch-site") !== "cross-site";
  const status = requested ? await refreshSectorMarket(filters.market, sectorOperatorWindow(h, filters.market)) : null;
  let board: ReturnType<typeof readSectorBoard> | undefined;
  try {
    board = readSectorBoard(filters);
  } catch {
    board = undefined;
  }
  const { market, period, sort } = filters;
  const codes = new Set(stocks?.map(s => s.stock_code));
  const matches = new Map([...(board?.members ?? [])].map(([id, list]) => [id, list.filter(s => codes.has(s.symbol))]));
  const shown = board?.rows.filter(r => !stocks || matches.get(r.sectorId)?.length) ?? [];
  function tabs(key: string, choices: Record<string, string>, active: string) {
    return <div>{Object.entries(choices).map(([value, label]) => {
      const params = new URLSearchParams({ market, period, sort, [key]: value });
      for (const name of ["type", "display_name", "public_category_id"]) {
        const v = query[name];
        if (typeof v === "string") params.set(name, v);
      }
      return <a key={value} aria-current={active === value ? "true" : undefined} href={`?${params}#toss-sectors`}>{label}</a>;
    })}</div>;
  }
  return <section id="toss-sectors" className={`data-section ${styles.board}`}>
    <p className="eyebrow">TOSS OPENAPI · 산업</p>
    <h2>{stocks ? "리포트 종목과 겹치는 토스 국내 산업" : "토스 산업별 시장 흐름"}</h2>
    {board && <p className="data-note">{board.tradingDate && <>현지 거래일 {board.tradingDate} · </>}수집 {new Date(board.fetchedAt).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })} KST · 위 선택일과 독립된 저장본 · 기존 업종·테마와 별도 분류</p>}
    <nav aria-label="토스 산업 순위 조회">
      {!stocks && tabs("market", { KR: "국내", US: "미국" }, market)}
      {tabs("period", periods, period)}
      {tabs("sort", { TOP_GAINERS: "등락률순", MARKET_TRADING_AMOUNT: "거래대금순" }, sort)}
      {local && <form method="get" action="#toss-sectors">
        <input type="hidden" name="market" value={market} />
        <input type="hidden" name="period" value={period} />
        <input type="hidden" name="sort" value={sort} />
        <button name="refresh" value={market}>{market === "KR" ? "국내" : "미국"} 산업 갱신</button>
      </form>}
    </nav>
    {status && <p className="data-note" role="status">{market === "KR" ? "국내" : "미국"} · {messages[status]}</p>}
    {!board ? <p className="data-note">이 조건의 산업 순위 저장본이 없습니다.</p> : <>
    {stocks && <p>구성 종목을 저장한 국내 산업 {board.members.size}개 중 순위에 포함된 산업을 종목코드로 대조했습니다.</p>}
    {shown.length ? <div className={`table-wrap ${styles.scroll}`} tabIndex={0}>
      <table><thead><tr>{["순위", "산업", "등락률", "기간 거래대금", "시가총액", "기간별 순위", stocks ? "일치 종목" : "구성 종목 · ETF"].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{shown.map(r => {
          const list = board.members.get(r.sectorId);
          const funds = board.etfs.get(r.sectorId);
          return <tr key={r.sectorId}>
            <td>{r.rank}</td><th scope="row">{r.name}</th>
            <td style={{ color: r.changeRate && r.changeRate > 0 ? "#a62329" : r.changeRate && r.changeRate < 0 ? "#1857a4" : undefined }}>{r.changeRate === null ? "—" : (r.changeRate * 100).toFixed(2) + "%"}</td>
            <td>{won(r.tradingAmount)}</td><td>{won(r.marketCapitalization)}</td>
            <td><details><summary>{Object.keys(periods).map(key => board.comparisons.get(key)?.get(r.sectorId)?.rank ?? "—").join(" · ")}</summary>
              {board.summaries.get(r.sectorId) && <p>{board.summaries.get(r.sectorId)}</p>}
              {Object.entries(periods).map(([key, label]) => {
                const item = board.comparisons.get(key)?.get(r.sectorId);
                return <div key={key}>{label} · {item ? `${item.rank}위 · ${item.changeRate === null ? "—" : (item.changeRate * 100).toFixed(2) + "%"} · ${won(item.tradingAmount)}` : "순위 자료 없음"}</div>;
              })}
            </details></td>
            <td>{stocks ? matches.get(r.sectorId)?.map(s => s.name).join(", ") : list ? <details>
              <summary>종목 {list.length}개 · ETF {funds?.length ?? "미수집"}</summary>
              <p>{list.map(s => s.name + " (" + s.symbol + ")").join(" · ")}</p>
              {funds?.length ? <p>ETF · {funds.map(s => s.name).join(" · ")}</p> : null}
            </details> : "미수집"}</td>
          </tr>;
        })}</tbody>
      </table>
    </div> : <p>{stocks ? "저장 표본에서 일치하는 산업이 없습니다." : "공급자가 해당 기간에 빈 순위 목록을 반환했습니다."}</p>}
    <p className="data-note">기간별 순위는 1일 · 1주 · 1개월 · 3개월 · 6개월 · 1년 순입니다. 펼치면 등락률과 누적 거래대금(원)을 볼 수 있습니다.</p>
    <p className="data-note">대·중분류 최대 100개 · 미국도 원화 환산 · 산업 간 중복 소속 가능 · — 값 없음 또는 순위 미포함</p>
    {!stocks && board.categories.length > 0 && <details>
      <summary>토스 전체 산업 분류 {board.categories.length}개 · 시장 공통</summary>
      <div className={`table-wrap ${styles.scroll}`} tabIndex={0}><table>
        <thead><tr><th scope="col">분류</th><th scope="col">산업</th><th scope="col">상위 산업</th></tr></thead>
        <tbody>{board.categories.map(c => <tr key={c.id}><td>{["대", "중", "소"][c.depth]}</td><td>{c.name}</td><td>{c.parent ?? "—"}</td></tr>)}</tbody>
      </table></div>
    </details>}
    </>}
  </section>;
}

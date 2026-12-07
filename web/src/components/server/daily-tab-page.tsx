import "server-only";

import { notFound } from "next/navigation";

import { DailyTabPanels } from "@/components/client/daily-tabs";
import MainPanel from "@/components/server/daily-main-panel";
import CandidatePanel from "@/components/server/daily-candidates-panel";
import StockPanel from "@/components/server/daily-stocks-panel";
import ChartExplorerPanel from "@/components/server/chart-explorer-panel";
import { isBusinessDate } from "@/domain/daily";
import { isArchiveSnapshot } from "@/domain/archive";
import { getArchiveSnapshot } from "@/server/archive";
import { isChartExplorerTimeframe } from "@/domain/chart-explorer";
import { getDailyTabWorkspace, type DailyTabWorkspace } from "@/server/daily-tab-workspace";
import { headers } from "next/headers";
import { isChartLabLocalHost } from "@/server/chart-lab-local";
import { getPreviousCandidateTrackingPreview, isPreviousCandidateTrackingPreviewEnabled } from "@/server/previous-candidate-tracking";

import { adjacentTradingDay, localDateTime } from "@/server/market-at-a-glance";
import { buildOvernightIssues } from "@/server/overnight-issues";
import { readSessionBriefing } from "@/server/session-briefing";

export type DailyTabPageProps = Readonly<{
  params: Promise<{ date: string }>;
  currentWatch?: boolean;
  searchParams: Promise<{
    stock?: string | string[];
    q?: string | string[];
    include_single?: string | string[];
    limit?: string | string[];
    symbol?: string | string[];
    timeframe?: string | string[];
    observation?: string | string[];
  }>;
}>;

export default async function DailyTabPage({ params, searchParams, currentWatch = false }: DailyTabPageProps) {
  const [{ date }, query] = await Promise.all([params, searchParams]);
  if (!isBusinessDate(date)) notFound();
  const requestHeaders = await headers();
  const chartLabEnabled = isChartLabLocalHost(requestHeaders.get("host"), requestHeaders.get("x-forwarded-host"));
  const candidateTrackingEnabled = isPreviousCandidateTrackingPreviewEnabled(requestHeaders.get("host"), requestHeaders.get("x-forwarded-host"));
  const selectedStockCode = typeof query.stock === "string" ? query.stock : null;
  const now = new Date();
  const briefing = readSessionBriefing(date, now, currentWatch);
  const today = localDateTime(now, "Asia/Seoul");
  let allowMarketObservation = currentWatch;
  if (!currentWatch && date === today.date) {
    try {
      const archive = getArchiveSnapshot(1);
      allowMarketObservation = isArchiveSnapshot(archive) && archive.latest_business_date === date;
    } catch { /* Keep dated Main on its stored values when latest selection cannot be verified. */ }
  }
  const roundupDate = currentWatch ? (today.time < "15:30:00" ? adjacentTradingDay(today.date, -1) ?? today.date : today.date) : date;
  const roundup = buildOvernightIssues(roundupDate, now, undefined, undefined, briefing);
  let workspace: DailyTabWorkspace;
  try {
    workspace = getDailyTabWorkspace(date, selectedStockCode, now, currentWatch);
  } catch {
    workspace = { daily: null, candidates: null, stocks: null, selectedStockDetail: null, marketAtGlance: null };
  }
  const panelParams = Promise.resolve({ date });
  const panelQuery = Promise.resolve(query);
  const previousCandidateTracking = candidateTrackingEnabled ? getPreviousCandidateTrackingPreview(date) : null;
  const selectedObservationId = typeof query.observation === "string" ? query.observation : null;
  const chartSymbol = typeof query.symbol === "string" ? query.symbol : Array.isArray(query.symbol) ? query.symbol[0] ?? "" : "";
  const initialSymbol = chartSymbol || selectedStockCode || workspace.candidates?.rows[0]?.stock_code || "";
  const chartTimeframe = isChartExplorerTimeframe(query.timeframe) ? query.timeframe : "1d";

  return <DailyTabPanels
    main={<MainPanel params={panelParams} workspace={workspace} tracking={previousCandidateTracking} now={now} currentWatch={currentWatch} allowMarketObservation={allowMarketObservation} briefing={briefing} />}
    watch={<CandidatePanel params={panelParams} searchParams={panelQuery} workspace={workspace} tracking={previousCandidateTracking} selectedObservationId={selectedObservationId} currentWatch={currentWatch} roundup={roundup} />}
    stock={<StockPanel params={panelParams} searchParams={panelQuery} workspace={workspace} />}
    chart={chartLabEnabled ? <ChartExplorerPanel businessDate={date} initialSymbol={initialSymbol} initialTimeframe={chartTimeframe} /> : null}
  />;
}

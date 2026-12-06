import { adjacentTradingDay, localDateTime } from "@/server/market-at-a-glance";
import { isArchiveSnapshot } from "@/domain/archive";
import { getArchiveSnapshot } from "@/server/archive";
import DailyPageShell from "@/components/server/daily-page-shell";
import DailyTabPage from "@/components/server/daily-tab-page";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export default function HomePage() {
  let payload: unknown;
  try { payload = getArchiveSnapshot(1); } catch { payload = null; }
  const today = localDateTime(new Date(), "Asia/Seoul").date;
  const date = (isArchiveSnapshot(payload) && payload.latest_business_date) || adjacentTradingDay(today, -1) || today;
  return <DailyPageShell businessDate={date}><DailyTabPage params={Promise.resolve({ date })} searchParams={Promise.resolve({})} currentWatch /></DailyPageShell>;
}

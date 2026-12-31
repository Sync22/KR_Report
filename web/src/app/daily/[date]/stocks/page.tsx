import DailyTabPage, { type DailyTabPageProps } from "@/components/server/daily-tab-page";

export default function StockSearchPage(props: Omit<DailyTabPageProps, "currentWatch">) {
  return <DailyTabPage {...props} />;
}

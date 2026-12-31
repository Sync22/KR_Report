import DailyTabPage, { type DailyTabPageProps } from "@/components/server/daily-tab-page";

export default function MainTop2Page(props: Omit<DailyTabPageProps, "currentWatch">) {
  return <DailyTabPage {...props} />;
}

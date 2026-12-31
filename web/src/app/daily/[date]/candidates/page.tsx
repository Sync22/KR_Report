import DailyTabPage, { type DailyTabPageProps } from "@/components/server/daily-tab-page";

export default function CandidateEvidencePage(props: Omit<DailyTabPageProps, "currentWatch">) {
  return <DailyTabPage {...props} />;
}

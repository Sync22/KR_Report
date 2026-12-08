"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { closeRefreshTimes } from "@/domain/preliminary-market-close";
import { useDailyTabs } from "./daily-tabs";

export default function PreliminaryCloseRefresh({ date, renderedAt }: Readonly<{ date: string; renderedAt: number }>) {
  const router = useRouter();
  const { activeTab } = useDailyTabs();
  const served = useRef(renderedAt);
  useEffect(() => {
    if (activeTab !== "main") return;
    const remaining = closeRefreshTimes(date, Math.max(renderedAt, served.current));
    let timer: ReturnType<typeof setTimeout> | undefined;
    function wake() {
      clearTimeout(timer);
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      let due = false;
      while (remaining[0] !== undefined && remaining[0] <= now) {
        served.current = remaining.shift()!;
        due = true;
      }
      if (due && ["/", `/daily/${date}/main`].includes(window.location.pathname)) router.refresh();
      if (remaining[0] !== undefined) timer = setTimeout(wake, Math.max(0, remaining[0] - now));
    }
    wake();
    document.addEventListener("visibilitychange", wake);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [activeTab, date, renderedAt, router]);
  return null;
}

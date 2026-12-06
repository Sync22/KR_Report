import "server-only";

import { isTradingBusinessDay, isTradingCalendarDateSupported } from "./observation-summary.ts";
import { adjacentTradingDay, isUsRegularClose, localDateTime, parseInstant, verifiedJobsRelease } from "./market-at-a-glance.ts";

import type { BriefingArticle, SessionBriefing } from "./session-briefing.ts";

const SEOUL = "Asia/Seoul";
const NEW_YORK = "America/New_York";
const SEC_INDEX = /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/[1-9]\d{0,9}\/(\d{18})\/(\d{10}-\d{2}-\d{6})-index\.htm$/;
const STOCK_LIST = /^[\p{L}\p{N} .·-]{1,60}$/u;

type Window = Readonly<{ closeAt: string; openAt: string; asOf: string }>;

type JobsIssue = Readonly<{
  kind: "jobs";
  sourceUrl: string;
  publishedAt: string;
  referenceMonth: string;
  payrollChange: number;
  unemploymentRate: number;
}>;

type FilingIssue = Readonly<{
  kind: "filing";
  sourceUrl: string;
  documentUrl: string;
  publishedAt: string;
  company: string;
  watchStocks: string | null;
}>;

export type OvernightIssues = Readonly<{
  window: Window | null;
  items: readonly (JobsIssue | FilingIssue | (BriefingArticle & { kind: "article" }))[];
  briefingAt?: string;
}>;

function readFilings(raw: string | undefined, close: Date, open: Date, asOf: Date): FilingIssue[] {
  if (!raw) return [];
  let inputs: unknown;
  try { inputs = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(inputs) || inputs.length > 8) return [];

  const byAccession = new Map<string, FilingIssue | null>();
  for (const value of inputs) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const { sourceUrl, documentUrl, company, watchStocks, form, materialWeaknessDisclosed } = value;
    if (typeof sourceUrl !== "string") continue;
    const match = SEC_INDEX.exec(sourceUrl);
    if (!match || match[2]!.replaceAll("-", "") !== match[1]) continue;

    const accession = match[1]!;
    if (byAccession.has(accession)) {
      byAccession.set(accession, null);
      continue;
    }

    byAccession.set(accession, null);
    const directory = sourceUrl.slice(0, sourceUrl.lastIndexOf("/") + 1);
    if (typeof documentUrl !== "string" || !documentUrl.startsWith(directory) ||
      !/^[a-z0-9][a-z0-9_.-]*\.htm$/i.test(documentUrl.slice(directory.length)) || documentUrl === sourceUrl ||
      typeof company !== "string" || !STOCK_LIST.test(company) || company.trim() !== company ||
      form !== "NT 10-Q" || materialWeaknessDisclosed !== true) continue;

    const acceptedAt = parseInstant(value.acceptedAt);
    const verifiedAt = parseInstant(value.verifiedAt);
    const regularCloseAt = parseInstant(value.regularCloseAt);
    if (!acceptedAt || !verifiedAt || !regularCloseAt || acceptedAt <= close || acceptedAt >= open ||
      verifiedAt < acceptedAt || verifiedAt > asOf || verifiedAt >= open || regularCloseAt >= acceptedAt) continue;

    const localClose = localDateTime(regularCloseAt, NEW_YORK);
    const localAccepted = localDateTime(acceptedAt, NEW_YORK);
    if (!isUsRegularClose(localClose) || localClose.date !== localAccepted.date ||
      localAccepted.date.slice(2, 4) !== match[2]!.slice(11, 13)) continue;

    byAccession.set(accession, {
      kind: "filing", sourceUrl, documentUrl, company,
      publishedAt: acceptedAt.toISOString(),
      watchStocks: typeof watchStocks === "string" && STOCK_LIST.test(watchStocks) ? watchStocks : null,
    });
  }
  return [...byAccession.values()].filter((item): item is FilingIssue => item !== null);
}

export function buildOvernightIssues(
  date: string, now: Date,
  rawJobs = process.env.STOCK_MONITOR_VERIFIED_US_JOBS_RELEASE,
  rawFilings = process.env.STOCK_MONITOR_VERIFIED_SEC_NT10Q,
  briefing: SessionBriefing | null = null,
): OvernightIssues {
  if (!briefing && (!isTradingCalendarDateSupported(date) || date > localDateTime(now, SEOUL).date)) {
    return { window: null, items: [] };
  }

  const anchor = briefing ? adjacentTradingDay(briefing.targetDate, -1)
    : isTradingBusinessDay(date) ? date : adjacentTradingDay(date, -1);
  const next = briefing?.targetDate ?? (anchor && adjacentTradingDay(anchor, 1));
  if (!anchor || !next) return { window: null, items: [] };

  const close = new Date(anchor + "T15:30:00+09:00");
  const open = new Date(next + "T09:00:00+09:00");
  const asOf = now < open ? now : open;
  const window = { closeAt: close.toISOString(), openAt: open.toISOString(), asOf: (briefing ? now : asOf).toISOString() };
  const items: OvernightIssues["items"][number][] = readFilings(rawFilings, close, open, asOf);
  const jobs = verifiedJobsRelease(rawJobs, asOf, anchor, open);
  if (jobs) items.push({
    kind: "jobs", sourceUrl: jobs.sourceUrl, publishedAt: jobs.publishedAt,
    referenceMonth: jobs.referenceMonth, payrollChange: jobs.payrollChange, unemploymentRate: jobs.unemploymentRate,
  });
  if (briefing) items.push(...briefing.items.map(item => ({ ...item, kind: "article" as const })));
  items.sort((a, b) => a.publishedAt.localeCompare(b.publishedAt));
  return { window, items, ...(briefing ? { briefingAt: briefing.completedAt } : {}) };
}

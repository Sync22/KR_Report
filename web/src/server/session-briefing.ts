import "server-only";

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import { isBusinessDate } from "../domain/daily.ts";
import { adjacentTradingDay, localDateTime, parseInstant } from "./market-at-a-glance.ts";
import { isTradingBusinessDay, isTradingCalendarDateSupported } from "./observation-summary.ts";

const SEOUL = "Asia/Seoul";
const MAX_BYTES = 16_384;

export type BriefingArticle = Readonly<{
  title: string;
  summary: string;
  check: string;
  sourceUrl: string;
  publishedAt: string;
}>;

export type SessionBriefing = Readonly<{
  version: 1;
  runId: string;
  targetDate: string;
  sourcePublishedAt: string;
  completedAt: string;
  watch: Readonly<{ question: string; check: string }>;
  items: readonly BriefingArticle[];
}>;

function shape(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function editorialText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && value.trim() === value &&
    !/[\x00-\x1f\x7f<>]|https?:|www\.|chatgpt\.com/i.test(value);
}

function publicArticleUrl(value: unknown): value is string {
  return typeof value === "string" && value.length < 400 &&
    (/^https:\/\/www\.marketscreener\.com\/news\/[a-z0-9-]+$/i.test(value) ||
      /^https:\/\/www\.fidelity\.com\/news\/article\/company-news\/[a-z0-9_-]+$/i.test(value));
}

export function parseSessionBriefing(raw: string): SessionBriefing | null {
  if (!raw || Buffer.byteLength(raw) > MAX_BYTES) return null;
  let input: unknown;
  try { input = JSON.parse(raw); } catch { return null; }
  if (!shape(input, ["version", "runId", "targetDate", "sourcePublishedAt", "completedAt", "watch", "items"])) return null;
  const { runId, targetDate, watch, items } = input;
  if (input.version !== 1 || typeof runId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,79}$/i.test(runId) ||
      !isBusinessDate(targetDate) || !isTradingCalendarDateSupported(targetDate) || !isTradingBusinessDay(targetDate) ||
      !shape(watch, ["question", "check"]) || !editorialText(watch.question, 100) || !editorialText(watch.check, 140) ||
      !Array.isArray(items) || items.length < 1 || items.length > 3) return null;
  const anchor = adjacentTradingDay(targetDate, -1);
  const source = parseInstant(input.sourcePublishedAt);
  const completion = parseInstant(input.completedAt);
  if (!anchor || !source || !completion || source <= new Date(anchor + "T15:30:00+09:00") ||
      completion < source || localDateTime(completion, SEOUL).date > targetDate) return null;

  const articles: BriefingArticle[] = [];
  const urls = new Set<string>();
  for (const item of items) {
    if (!shape(item, ["title", "summary", "check", "sourceUrl", "publishedAt"]) ||
        !editorialText(item.title, 75) || !editorialText(item.summary, 175) || !editorialText(item.check, 150) ||
        !publicArticleUrl(item.sourceUrl) || urls.has(item.sourceUrl)) return null;
    const date = parseInstant(item.publishedAt);
    if (!date || date <= new Date(anchor + "T15:30:00+09:00") || date > source) return null;
    urls.add(item.sourceUrl);
    articles.push({ title: item.title, summary: item.summary, check: item.check, sourceUrl: item.sourceUrl, publishedAt: date.toISOString() });
  }
  return {
    version: 1, runId, targetDate, sourcePublishedAt: source.toISOString(), completedAt: completion.toISOString(),
    watch: { question: watch.question, check: watch.check }, items: articles,
  };
}

export function readBriefingFile(path: string): SessionBriefing | null {
  if (!isAbsolute(path)) return null;
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) return null;
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    const size = readSync(fd, buffer, 0, buffer.length, null);
    return size <= MAX_BYTES ? parseSessionBriefing(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size))) : null;
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function isActiveSessionBriefing(briefing: SessionBriefing, now: Date): boolean {
  return new Date(briefing.completedAt) <= now && localDateTime(now, SEOUL).date <= briefing.targetDate;
}

export function readSessionBriefing(date: string, now: Date, current: boolean): SessionBriefing | null {
  const path = process.env.STOCK_MONITOR_PUBLIC_BRIEFING_PATH?.trim();
  if (!path) return null;
  const briefing = readBriefingFile(path);
  return briefing && isActiveSessionBriefing(briefing, now) &&
    (current || (date === briefing.targetDate && localDateTime(now, SEOUL).date === date)) ? briefing : null;
}

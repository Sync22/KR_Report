import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSessionBriefing, readSessionBriefing } from "../src/server/session-briefing.ts";
import { buildOvernightIssues } from "../src/server/overnight-issues.ts";
import { publishSessionBriefing } from "../scripts/publish-session-briefing.mjs";

const original = {
  version: 1, runId: "run-a", targetDate: "2026-12-07",
  sourcePublishedAt: "2026-12-06T08:36:00+09:00", completedAt: "2026-12-06T08:38:00+09:00",
  watch: { question: "삼성전자·SK하이닉스 시초가 확인", check: "외국인 현물은 별도로 확인." },
  items: [{
    title: "공개 기사", summary: "짧은 요약.", check: "계획 변경이 있는지 확인.",
    sourceUrl: "https://www.marketscreener.com/news/example",
    publishedAt: "2026-12-04T08:03:00-05:00",
  }],
};

test("validates target KRX session, dates, text, public URLs and schema", () => {
  const parse = (input) => parseSessionBriefing(JSON.stringify({ ...original, ...input }));
  assert.equal(parse({})?.targetDate, "2026-12-07");
  for (const bad of [
    { targetDate: "2026-12-06" }, { targetDate: "2026-12-08" },
    { sourcePublishedAt: "2026-12-04T15:30:00+09:00" },
    { completedAt: "2026-12-06T08:35:00+09:00" },
    { privateConversation: "private" },
    { items: [original.items[0], original.items[0]] },
    { items: [{ ...original.items[0], sourceUrl: "https://example.invalid/private" }] },
    { items: [{ ...original.items[0], sourceUrl: "https://www.fidelity.com/news/article/company-news/article?q=private" }] },
    { watch: { ...original.watch, check: "https://example.invalid/private" } },
    { items: [{ ...original.items[0], publishedAt: "2026-12-07T10:00:00+09:00" }] },
  ]) assert.equal(parse(bad), null);
});

test("publisher orders atomic handoffs and reader rechecks on refresh including after 09:00", () => {
  const dir = mkdtempSync(join(tmpdir(), "session-briefing-"));
  const input = join(dir, "input.json");
  const destination = join(dir, "published.json");
  const key = "STOCK_MONITOR_PUBLIC_BRIEFING_PATH";
  const priorEnv = process.env[key];
  process.env[key] = destination;
  const sunday = new Date("2026-12-06T11:00:00+09:00");
  const monday = new Date("2026-12-07T10:40:00+09:00");
  const stage = (data) => writeFileSync(input, JSON.stringify(data));
  const latest = () => readSessionBriefing("2026-12-04", monday, true);
  try {
    assert.equal(latest(), null);
    stage(original);
    assert.equal(publishSessionBriefing(input, destination, sunday), "published");
    const written = readFileSync(destination, "utf8");
    assert.equal(publishSessionBriefing(input, destination, sunday), "duplicate");
    assert.equal(readFileSync(destination, "utf8"), written);
    assert.equal(readSessionBriefing("2026-12-04", sunday, false), null);
    assert.equal(readSessionBriefing("2026-12-04", new Date("2026-12-06T08:37:00+09:00"), true), null);
    assert.equal(latest()?.runId, "run-a");
    assert.equal(readSessionBriefing("2026-12-07", monday, false)?.runId, "run-a");

    const late = { ...original, runId: "run-b", sourcePublishedAt: "2026-12-07T09:55:00+09:00", completedAt: "2026-12-07T10:02:00+09:00" };
    stage(late);
    assert.equal(publishSessionBriefing(input, destination, monday), "published");
    const active = latest();
    assert.equal(active?.runId, "run-b");
    const overnight = buildOvernightIssues("2026-12-04", monday, "", "", active);
    assert.equal(overnight.briefingAt, "2026-12-07T01:02:00.000Z");
    assert.equal(overnight.items[0]?.kind, "article");
    assert.equal(overnight.window?.asOf, monday.toISOString());
    assert.equal(overnight.window?.openAt, "2026-12-07T00:00:00.000Z");
    stage(original);
    assert.throws(() => publishSessionBriefing(input, destination, monday), /Older or incomparable/);
    stage({ ...late, runId: "reordered", completedAt: "2026-12-07T10:15:00+09:00", sourcePublishedAt: original.sourcePublishedAt });
    assert.throws(() => publishSessionBriefing(input, destination, monday), /Older or incomparable/);
    stage({ ...late, watch: { ...late.watch, check: "Conflicting" } });
    assert.throws(() => publishSessionBriefing(input, destination, monday), /Conflicting/);
    stage({ ...late, items: [] });
    assert.throws(() => publishSessionBriefing(input, destination, monday), /Invalid/);
    assert.equal(latest()?.runId, "run-b");
    assert.equal(readSessionBriefing("2026-12-04", new Date("2026-12-08T00:00:00+09:00"), true), null);
    writeFileSync(destination, "{");
    assert.equal(latest(), null);
  } finally {
    if (priorEnv === undefined) delete process.env[key];
    else process.env[key] = priorEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

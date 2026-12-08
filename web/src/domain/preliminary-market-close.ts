import { marketSummaryKeys } from "./intraday-market-summary.ts";

export type PreliminaryMetric = { value: number; capturedAt: string; sourceAt?: string };
type Metric = typeof marketSummaryKeys[number];
export type PreliminaryClose = Record<Metric, PreliminaryMetric | null>;

const object = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const instant = (value: unknown) =>
  typeof value === "string" && /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;

export function parsePreliminaryClose(input: unknown, date: string, now: number): PreliminaryClose | null {
  const payload = object(input);
  if (payload?.version !== 1 || payload.date !== date) return null;
  const provisional: PreliminaryClose = { kospi: null, kosdaq: null, foreignFlow: null };
  const earliest = Date.parse(date + "T16:05:00+09:00");
  const latest = Date.parse(date + "T19:10:00+09:00");
  for (const key of marketSummaryKeys) {
    const row = object(payload[key]);
    if (!row || typeof row.value !== "number" || !Number.isFinite(row.value) || typeof row.capturedAt !== "string") continue;
    const captured = instant(row.capturedAt);
    if (!(captured >= earliest && captured < latest && captured <= now)) continue;
    if (key === "foreignFlow") {
      if (typeof row.sourceAt !== "string") continue;
      const source = instant(row.sourceAt);
      if (!(source >= Date.parse(date + "T15:30:00+09:00") && source < Date.parse(date + "T20:00:00+09:00") && source <= now)) continue;
      provisional[key] = { value: row.value, capturedAt: row.capturedAt, sourceAt: row.sourceAt };
    } else {
      provisional[key] = { value: row.value, capturedAt: row.capturedAt };
    }
  }
  return provisional;
}

export function closeMetric(saved: number | null, provisional?: PreliminaryMetric | null) {
  if (saved !== null) return { kind: "saved" as const, value: saved };
  return provisional ? { kind: "preliminary" as const, ...provisional } : null;
}

export function closeWrap(kospi: number | null, kosdaq: number | null, flow: number | null): string | null {
  const direction = (value: number) => value > 0 ? "상승" : value < 0 ? "하락" : "보합";
  const indices = [[kospi, "코스피"], [kosdaq, "코스닥"]].flatMap(([value, name]) =>
    typeof value === "number" ? [`${name} ${direction(value)}`] : []).join("·");
  const foreign = flow === null ? "" : "코스피 외국인 " + (flow > 0 ? "순매수" : flow < 0 ? "순매도" : "순매매 0원");
  return [indices, foreign].filter(Boolean).join(" · ") || null;
}

export function closeRefreshTimes(date: string, now: number): number[] {
  return ["16:06", "16:11", "17:06", "18:06", "19:06", "20:06", "20:15", "20:35"]
    .map((slot) => Date.parse(`${date}T${slot}:00+09:00`)).filter((time) => time > now);
}

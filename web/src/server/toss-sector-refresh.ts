import "server-only";
import { mainTossClient } from "./toss-openapi.ts";
import { captureTossSectorSnapshot, loadSectorCalendar, type Market, type SectorSession } from "./toss-sector-capture.ts";

const dates = {
  KR: new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }),
  US: new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }),
};

type Client = Parameters<typeof captureTossSectorSnapshot>[0] & {
  hasExistingToken(): Promise<boolean>;
  getSectorCalendar(market: Market, date: string): Promise<{ result: unknown; rateLimit: Record<string, string> }>;
};
type Outcome = "updated" | "cached" | "no_session" | "closed" | "unauthorized" | "limited" | "calendar_error" | "failed";

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function instant(raw: unknown) {
  if (typeof raw !== "string" || !/(Z|[+-]\d{2}:\d{2})$/.test(raw) || !Number.isFinite(Date.parse(raw))) {
    throw new Error("Invalid market calendar time");
  }
  return Date.parse(raw);
}

export function sectorSessions(market: Market, date: string, result: unknown): SectorSession[] {
  if (!record(result) || !record(result.today) || result.today.date !== date) throw new Error("Unexpected calendar date");
  const sessions: SectorSession[] = [];
  for (const day of [result.previousBusinessDay, result.today, result.nextBusinessDay]) {
    if (!record(day) || typeof day.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day.date)) throw new Error("Invalid market day");
    const hours = market === "KR" ? day.integrated : day;
    if (hours === null) continue;
    if (!record(hours)) throw new Error("Invalid market calendar");
    const keys = market === "KR" ? ["preMarket", "regularMarket", "afterMarket"] : ["dayMarket", "preMarket", "regularMarket", "afterMarket"];
    if (!keys.some(key => Object.hasOwn(hours, key))) throw new Error("Missing session fields");
    for (const key of keys) {
      const interval = hours[key];
      if (interval == null) continue;
      if (!record(interval)) throw new Error("Invalid market session");
      const start = instant(interval.startTime);
      const end = instant(interval.endTime);
      if (start >= end) throw new Error("Invalid market interval");
      sessions.push({ tradingDate: day.date, start, end });
    }
  }
  return sessions;
}

export function createSectorRefresh(client: Client, dir?: string) {
  const calendars = new Map<Market, { date: string; sessions: SectorSession[] }>();
  const pending = new Map<Market, Promise<Outcome>>();
  const cooldown = new Map<Market, { until: number; reason: Outcome }>();

  async function run(market: Market): Promise<Outcome> {
    const date = dates[market].format(new Date());
    let calendar = calendars.get(market);
    const blocked = cooldown.get(market);
    if (blocked && blocked.until > Date.now()) return blocked.reason;
    let phase: Outcome = "calendar_error";
    let session: SectorSession | undefined;
    try {
      if (calendar?.date !== date) {
        if (!await client.hasExistingToken()) return "no_session";
        const result = await loadSectorCalendar(() => client.getSectorCalendar(market, date));
        calendar = { date, sessions: sectorSessions(market, date, result) };
        calendars.set(market, calendar);
      }
      const now = Date.now();
      session = calendar.sessions.find(s => s.start <= now && now < s.end);
      if (!session) return "closed";
      if (!await client.hasExistingToken()) return "no_session";
      phase = "failed";
      let updated = false;
      for (const duration of ["1d", "1w", "1mo", "3mo", "1y"] as const) {
        // The one-day capture already includes both rankings and the leaders' constituents.
        for (const type of ["TOP_GAINERS", "MARKET_TRADING_AMOUNT"] as const) {
          if (Date.now() >= session.end) return "closed";
          const result = await captureTossSectorSnapshot(client, { marketCountry: market, duration, type }, dir, session);
          updated ||= result.updated.length > 0;
          if (duration === "1d") break;
        }
      }
      return updated ? "updated" : "cached";
    } catch (error) {
      const status = record(error) ? error.statusCode : undefined;
      if (status !== 401 && status !== 429) {
        if (session && Date.now() >= session.end) return "closed";
        if (!await client.hasExistingToken()) return "no_session";
      }
      const reason = status === 401 ? "unauthorized" : status === 429 ? "limited" : phase;
      const retry = record(error) ? Number(error.retryAfter) : 0;
      const seconds = Math.max(status === 401 ? 900 : 60, Number.isFinite(retry) ? retry : 0);
      cooldown.set(market, { until: Date.now() + seconds * 1000, reason });
      return reason;
    }
  }

  return (market: Market): Promise<Outcome> => {
    const existing = pending.get(market);
    if (existing) return existing;
    const task = run(market).finally(() => pending.delete(market));
    pending.set(market, task);
    return task;
  };
}

let refresh: ReturnType<typeof createSectorRefresh> | undefined;
export async function refreshSectorMarket(market: Market, assertWindow?: () => void) {
  const client = mainTossClient();
  if (assertWindow && !await client.ensureSectorOperatorSession(assertWindow)) return "no_session" as const;
  refresh ??= createSectorRefresh(client);
  return refresh(market);
}

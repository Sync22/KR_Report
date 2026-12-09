export const TURNOVER_OVERLAP_INTERVAL_MS = 5 * 60_000;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function sameMarketDayAt(value: unknown, date: string, fromHour: number, latest = Infinity): value is string {
  if (typeof value !== "string" || !/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  const at = Date.parse(value);
  return at >= Date.parse(date + "T" + String(fromHour).padStart(2, "0") + ":00:00+09:00") &&
    at < Date.parse(date + "T00:00:00+09:00") + 86_400_000 && at <= latest;
}

export function readTurnoverOverlap(raw: unknown, date: string, top2: readonly string[]) {
  const data = record(raw);
  if (data.date !== date || !sameMarketDayAt(data.checkedAt, date, 9) || !Array.isArray(data.items)) return null;
  const checkedAt = data.checkedAt;
  const seen = new Set<string>();
  const items = data.items.flatMap((source) => {
    const row = record(source);
    const code = row.stock_code, name = row.stock_name, rank = row.rank, market = row.market;
    const mentions = row.mention_count, turnover = row.trade_amount;
    const rawTime = row.trade_time;
    // Naver supplies Seoul wall time without an offset; a missing time stays missing.
    const tradedAt = typeof rawTime === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(rawTime) ? rawTime + "+09:00" : rawTime;
    const knownTime = sameMarketDayAt(tradedAt, date, 9, Date.parse(checkedAt) + 120_000) ? tradedAt : null;
    const untimedOpen = rawTime == null && typeof row.market_status === "string" && row.market_status.toUpperCase() === "OPEN";
    if (typeof code !== "string" || !/^\d{6}$/.test(code) || seen.has(code) ||
      typeof name !== "string" || !name.trim() || (market !== "KOSPI" && market !== "KOSDAQ") ||
      typeof rank !== "number" || !Number.isInteger(rank) || rank < 1 || rank > 100 ||
      typeof mentions !== "number" || !Number.isInteger(mentions) || mentions < 1 ||
      typeof turnover !== "number" || !Number.isFinite(turnover) || turnover <= 0 ||
      (!knownTime && !untimedOpen)) return [];
    seen.add(code);
    return [{ code, name, rank, market, mentions, turnover, tradedAt: knownTime, top2: top2.includes(code) }];
  });
  return { checkedAt, partial: data.partial === true || data.items.length !== items.length, items };
}

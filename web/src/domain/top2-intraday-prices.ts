export const TOP2_PRICE_INTERVAL_MS = 5 * 60 * 1000;
export const TOP2_PRICE_MODE_HEADER = "x-kr-report-top2-mode";

export type Top2PriceSession = { start: number; end: number };

export type Top2Price = {
  symbol: string;
  price: number;
  fetchedAt: string;
  providerAsOf: string | null;
  stale: boolean;
  source?: "Toss" | "Naver";
};

export type Top2InvestorFlow = {
  symbol: string;
  updatedAt: string;
  foreigner: number | null;
  institution: number | null;
};

export type Top2PriceSnapshot = {
  date: string;
  prices: Top2Price[];
  status: "ok" | "unavailable" | "ineligible" | "closed";
  investorFlow?: Top2InvestorFlow[];
};

export function isTop2PriceSessionOpen(session: Top2PriceSession, now: number): boolean {
  return now >= session.start && now < session.end;
}

export function isTop2PriceOld(quote: Top2Price, now: number): boolean {
  const basis = Date.parse(quote.providerAsOf ?? quote.fetchedAt);
  return quote.stale || now - basis >= TOP2_PRICE_INTERVAL_MS;
}

export function isTop2PriceSnapshot(raw: unknown, date: string, symbols: readonly string[]): raw is Top2PriceSnapshot {
  if (!raw || typeof raw !== "object") return false;
  const snapshot = raw as Top2PriceSnapshot;
  if (snapshot.date !== date || !["ok", "unavailable", "ineligible", "closed"].includes(snapshot.status) ||
      !Array.isArray(snapshot.prices) || snapshot.prices.length > symbols.length) return false;
  const seen = new Set<string>();
  const pricesValid = snapshot.prices.every((item) => {
    if (!item || !symbols.includes(item.symbol) || seen.has(item.symbol) || !Number.isSafeInteger(item.price) ||
        item.price <= 0 || !Number.isFinite(Date.parse(item.fetchedAt)) ||
        (item.providerAsOf !== null && !Number.isFinite(Date.parse(item.providerAsOf))) ||
        typeof item.stale !== "boolean" ||
        (item.source !== undefined && item.source !== "Toss" && item.source !== "Naver")) return false;
    seen.add(item.symbol);
    return true;
  });
  const flows = snapshot.investorFlow;
  if (flows === undefined) return pricesValid;
  return pricesValid && Array.isArray(flows) && flows.length <= symbols.length &&
    new Set(flows.map((flow) => flow?.symbol)).size === flows.length &&
    flows.every((flow) => flow && symbols.includes(flow.symbol) && Number.isFinite(Date.parse(flow.updatedAt)) &&
      (flow.foreigner !== null || flow.institution !== null) &&
      [flow.foreigner, flow.institution].every((value) => value === null || Number.isSafeInteger(value)));
}

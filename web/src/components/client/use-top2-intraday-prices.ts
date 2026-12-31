"use client";

import { useEffect, useRef, useState } from "react";

import {
  isTop2PriceSessionOpen,
  isTop2PriceSnapshot,
  TOP2_PRICE_INTERVAL_MS,
  TOP2_PRICE_MODE_HEADER,
  type Top2PriceSession,
  type Top2PriceSnapshot,
} from "../../domain/top2-intraday-prices.ts";

type View = {
  scope: string;
  now: number;
  snapshot: Top2PriceSnapshot;
};

export function useTop2IntradayPrices(
  date: string, codes: string[], session: Top2PriceSession | null, active: boolean, visiblePath?: string, forceReadOnly = false,
): View | null {
  const symbolKey = codes.join(",");
  const scope = date + ":" + symbolKey;
  const start = session?.start;
  const end = session?.end;
  const attempt = useRef({ scope, nextAt: 0, closedRead: false });
  const [view, setView] = useState<View | null>(null);

  useEffect(() => {
    if (start === undefined || end === undefined || !active) return;
    if (attempt.current.scope !== scope) attempt.current = { scope, nextAt: 0, closedRead: false };
    const throttle = attempt.current;
    const symbols = symbolKey.split(",");
    const cancellation = new AbortController();
    const session = { start, end };
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let requesting = false;
    let nextExpiry = Infinity;

    const visible = () => document.visibilityState === "visible" &&
      ["/", `/daily/${date}/main`, ...(visiblePath ? [visiblePath] : [])].includes(window.location.pathname);
    const wake = () => {
      clearTimeout(timeout);
      if (!visible() || cancellation.signal.aborted) return;
      const now = Date.now();
      setView((previous) => previous?.scope === scope ? { ...previous, now } : previous);
      if (requesting) {
        if (now < end) timeout = setTimeout(wake, end - now);
        return;
      }
      if (now >= end) {
        if (!throttle.closedRead) {
          throttle.closedRead = true;
          void refresh(now, true);
        }
        return;
      }
      const nextRequest = Math.max(start, throttle.nextAt);
      if (now >= nextRequest) {
        void refresh(now);
        return;
      }
      if (nextExpiry <= now) nextExpiry = Infinity;
      timeout = setTimeout(wake, Math.min(end, nextRequest, nextExpiry) - now);
    };

    const refresh = async (startedAt: number, cacheOnly = false) => {
      if (!cacheOnly) throttle.nextAt = startedAt + TOP2_PRICE_INTERVAL_MS;
      requesting = true;
      if (!cacheOnly) timeout = setTimeout(wake, end - startedAt);
      try {
        const response = await fetch("/api/toss-top2-intraday-prices?date=" + encodeURIComponent(date), {
          cache: "no-store",
          ...(cacheOnly || forceReadOnly ? { headers: { [TOP2_PRICE_MODE_HEADER]: "cache-only" } } : {}),
          signal: AbortSignal.any([cancellation.signal, AbortSignal.timeout(65_000)]),
        });
        const payload: unknown = await response.json();
        if (!response.ok || !isTop2PriceSnapshot(payload, date, symbols)) throw new Error("Toss price unavailable");
        const now = Date.now();
        if (cancellation.signal.aborted) return;
        if (payload.status === "closed") throttle.closedRead = true;
        else if (!isTop2PriceSessionOpen(session, now) && !cacheOnly) return;
        nextExpiry = Math.min(Infinity, ...payload.prices
          .filter((price) => !price.stale)
          .map((price) => Date.parse(price.providerAsOf ?? price.fetchedAt) + TOP2_PRICE_INTERVAL_MS)
          .filter((expiresAt) => expiresAt > now));
        setView({ scope, now, snapshot: payload });
      } catch {
        if (cancellation.signal.aborted) return;
        const now = Date.now();
        setView((previous) => ({
          scope, now,
          snapshot: {
            ...(previous?.scope === scope ? previous.snapshot : {}),
            date, status: cacheOnly ? "closed" : "unavailable",
            prices: previous?.scope === scope ? previous.snapshot.prices.map((price) => ({ ...price, stale: true })) : [],
          },
        }));
      } finally {
        requesting = false;
        wake();
      }
    };

    timeout = setTimeout(wake, 0);
    document.addEventListener("visibilitychange", wake);
    return () => {
      cancellation.abort();
      clearTimeout(timeout);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [active, date, end, scope, start, symbolKey, visiblePath, forceReadOnly]);

  return view?.scope === scope && session ? view : null;
}

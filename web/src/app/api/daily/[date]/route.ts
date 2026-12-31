import { isBusinessDate } from "@/domain/daily";
import { getDailySnapshot } from "@/server/daily-snapshot";
import { overlayDailyIntradayMarketTop, readDailyTurnoverOverlap } from "@/server/daily-market-commentary";
import { fetchNaverQuoteSnapshot } from "@/server/priority-current-quotes";
import { freshStoredJsonResponse } from "../../../../server/stored-response-cache.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ date: string }> };

function methodNotAllowed(): Response {
  return new Response("method not allowed", {
    status: 405,
    headers: { allow: "GET", "content-type": "text/plain; charset=utf-8" },
  });
}

function invalidDate(): Response {
  return new Response("invalid date", {
    status: 400,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

function invalidQuery(): Response {
  return new Response("invalid query", {
    status: 400,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

export async function GET(request: Request, { params }: RouteContext): Promise<Response> {
  const date = (await params).date;
  if (request.method !== "GET") return methodNotAllowed();
  if (!isBusinessDate(date)) return invalidDate();

  const query = new URL(request.url).searchParams;
  if (query.size === 0) {
    try {
      return freshStoredJsonResponse(request, () => getDailySnapshot(date));
    } catch {
      return new Response("daily snapshot unavailable", {
        status: 502,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    }
  }

  if (
    query.size === 3 &&
    query.getAll("intraday_market_top").length === 1 && query.get("intraday_market_top") === "1" &&
    query.getAll("market_top_limit").length === 1 && query.get("market_top_limit") === "100" &&
    query.getAll("market_top_page_size").length === 1 && query.get("market_top_page_size") === "20"
  ) {
    let snapshot: Record<string, unknown>;
    try {
      snapshot = getDailySnapshot(date);
    } catch {
      return new Response("stored daily snapshot unavailable", {
        status: 500,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    }
    try {
      const overlay = await overlayDailyIntradayMarketTop(snapshot, date, { fetchQuote: fetchNaverQuoteSnapshot });
      return Response.json(overlay, { headers: { "cache-control": "no-store" } });
    } catch {
      const error = [{ scope: "overlay", reason: "unexpected_overlay_failure" }];
      const commentary = snapshot.market_commentary;
      if (!commentary || typeof commentary !== "object" || Array.isArray(commentary)) {
        return Response.json({ ...snapshot, intraday_overlay_status: "unavailable" }, {
          headers: { "cache-control": "no-store" },
        });
      }
      const savedCommentary = commentary as Record<string, unknown>;
      return Response.json({
        ...snapshot,
        market_commentary: {
          ...savedCommentary,
          live_fetch: false,
          intraday_market_top_reference: {
            source: "naver_price_top",
            live_fetch: false,
            writes_snapshot_tables: false,
            markets: ["KOSPI", "KOSDAQ"],
            limit: 100,
            page_size: 20,
            delay_seconds: null,
            checked_at: null,
            calls: "미확인",
            items: [],
            errors: error,
            empty_reason: "intraday_overlay_unavailable",
          },
          intraday_quote_reference: {
            source: "naver_quote",
            live_fetch: false,
            writes_snapshot_tables: false,
            limit: 0,
            delay_seconds: null,
            items: [],
            errors: error,
          },
        },
      }, { headers: { "cache-control": "no-store" } });
    }
  }
  if (query.size === 1 && query.get("turnover_overlap") === "1") {
    try {
      return Response.json(await readDailyTurnoverOverlap(getDailySnapshot(date), date), {
        headers: { "cache-control": "no-store" },
      });
    } catch {
      return new Response("daily turnover overlap unavailable", { status: 502, headers: { "cache-control": "no-store" } });
    }
  }
  return invalidQuery();
}

export function OPTIONS(): Response {
  return methodNotAllowed();
}

export function HEAD(): Response {
  return methodNotAllowed();
}

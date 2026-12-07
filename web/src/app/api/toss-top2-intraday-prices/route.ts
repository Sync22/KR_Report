import { TOP2_PRICE_MODE_HEADER } from "../../../domain/top2-intraday-prices.ts";
import { parseTossPriorityQuotesDate } from "../../../server/toss-priority-quotes.ts";
import { tossTop2IntradayPricesService } from "../../../server/toss-top2-intraday-prices.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "cache-control": "no-store" };

export async function GET(request: Request): Promise<Response> {
  const date = parseTossPriorityQuotesDate(request);
  if (!date) return new Response("invalid date or query", { status: 400, headers });
  try {
    const cacheOnly = request.headers.get(TOP2_PRICE_MODE_HEADER) === "cache-only";
    return Response.json(await tossTop2IntradayPricesService.getPrices(date, cacheOnly), { headers });
  } catch {
    return Response.json({ date, prices: [], status: "unavailable" }, { status: 503, headers });
  }
}

function methodNotAllowed(): Response {
  return new Response(null, { status: 405, headers: { ...headers, allow: "GET" } });
}

export function HEAD(): Response {
  return methodNotAllowed();
}

export function OPTIONS(): Response {
  return methodNotAllowed();
}

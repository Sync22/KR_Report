import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import type { Market } from "./toss-sector-capture.ts";
import type { TossOperatorApproval } from "./toss-openapi.ts";

const hex = /^[0-9a-f]{64}$/;
const exactTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

export function sectorOperatorWindow(headers: Pick<Headers, "get" | "has">, market: Market, now = Date.now(),
  env: NodeJS.ProcessEnv = process.env): TossOperatorApproval | undefined {
  const key = env.STOCK_MONITOR_SECTOR_OPERATOR_NONCE ?? "";
  const presented = headers.get("x-kr-sector-operator") ?? "";
  const from = env.STOCK_MONITOR_SECTOR_OPERATOR_FROM ?? "";
  const until = env.STOCK_MONITOR_SECTOR_OPERATOR_UNTIL ?? "";
  if (!hex.test(key) || !hex.test(presented) || !timingSafeEqual(Buffer.from(key, "hex"), Buffer.from(presented, "hex")) ||
    env.STOCK_MONITOR_SECTOR_OPERATOR_MARKET !== market || !exactTime.test(from) || !exactTime.test(until) ||
    !["127.0.0.1:8780", "localhost:8780"].includes(headers.get("host") ?? "") ||
    !["127.0.0.1", "::1", null].includes(headers.get("x-forwarded-for")) ||
    headers.has("cf-connecting-ip") || headers.has("forwarded") || headers.has("origin") ||
    headers.has("next-router-prefetch") || headers.has("purpose") || headers.has("sec-purpose") ||
    headers.has("sec-fetch-site")) return;
  const start = Date.parse(from), end = Date.parse(until);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 30 * 60_000 || now < start || now >= end) return;
  return {
    approvalId: createHash("sha256").update([key, market, from, until].join("\n")).digest("hex"),
    assertOpen: () => {
      const current = Date.now();
      if (current < start || current >= end) throw new Error("Local operator grant window closed");
    },
  };
}

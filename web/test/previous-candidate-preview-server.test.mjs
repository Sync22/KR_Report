import assert from "node:assert/strict";
import test from "node:test";

import { isStoredPreviewRequest } from "../scripts/preview-candidate-tracking.mjs";

test("candidate tracking preview serves loopback stored screens and refuses external or live paths", () => {
  const headers = { host: "127.0.0.1:3010" };
  const check = (url, method = "GET", extra = {}) => isStoredPreviewRequest({ url, method, headers: { ...headers, ...extra } });
  assert.equal(check("/daily/2026-11-24/main"), true);
  assert.equal(check("/daily/2026-11-23/stocks/005930"), true);
  assert.equal(check("/api/daily/2026-11-24"), true);
  assert.equal(check("/api/candidate-evidence?date=2026-11-24"), true);
  assert.equal(check("/api/daily/2026-11-24?intraday_market_top=1"), false);
  assert.equal(check("/api/toss-priority-quotes?date=2026-11-24"), false);
  assert.equal(check("/api/chart-lab/monitor", "POST"), false);
  assert.equal(check("/api/observation-summary", "POST"), false);
  assert.equal(check("/api/unknown"), false);
  assert.equal(check("/_next/image?url=https://example.test/picture.png&w=80&q=75"), false);
  assert.equal(check("/daily/2026-11-24/main", "GET", { "x-forwarded-host": "public.example" }), false);
});

test("a second preview can listen on its own loopback port", () => {
  const request = { url: "/daily/2026-11-24/candidates", method: "GET", headers: { host: "127.0.0.1:3011" } };
  assert.equal(isStoredPreviewRequest(request, 3011), true);
  assert.equal(isStoredPreviewRequest(request), false);
  assert.equal(isStoredPreviewRequest({ ...request, headers: { host: "public.example:3011" } }, 3011), false);
  assert.equal(isStoredPreviewRequest({ ...request, headers: { ...request.headers, "x-forwarded-host": "localhost:3010" } }, 3011), false);
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { TOSS_OPENAPI_BASE_URL, TossOpenApiClient, TossOpenApiError, readTossOpenApiConfig } from "../src/server/toss-openapi.ts";
import { projectCachedMarketSummary, TossMarketContextService } from "../src/server/toss-market-context.ts";
import { isTossMarketContextSnapshot } from "../src/domain/main-top2.ts";
import { keepMarketObservations, marketIndexRetryAt, missingCloseMarketLabel, readIntradayMarketSummary, selectDomesticIndex } from "../src/domain/intraday-market-summary.ts";
import * as route from "../src/app/api/toss-market-context/route.ts";

import {approvedFixture,testGrantJournal,approvedTestClient} from "./approved-toss-fixture.mjs";

const businessDate = "2026-07-10";
const clientId = "private-client-id-sentinel";
const clientSecret = "synthetic-fixture-client-secret";
const accessToken = "synthetic-fixture-access-token";

function configured() {
  return readTossOpenApiConfig({
    STOCK_MONITOR_TOSS_OPENAPI_CLIENT_ID: clientId,
    STOCK_MONITOR_TOSS_OPENAPI_CLIENT_SECRET: clientSecret,
    STOCK_MONITOR_TOSS_OPENAPI_LIVE_ENABLED: "true",
    STOCK_MONITOR_TOSS_OPENAPI_BASE_URL: TOSS_OPENAPI_BASE_URL,
    STOCK_MONITOR_TOSS_OPENAPI_TIMEOUT_SECONDS: "5",
  });
}

function token(value = accessToken) {
  return new Response(JSON.stringify({ access_token: value, token_type: "Bearer", expires_in: 3600 }));
}

function endpointResult(key) {
  if (key === "ranking") return {
    result: { rankedAt: "2026-07-10T09:15:00+09:00", rankings: [
      { rank: 1, symbol: "005930", currency: "KRW", price: { lastPrice: "70000", basePrice: "69000", changeRate: "0.0145" }, tradingVolume: "300", tradingAmount: "1000" },
      { rank: 2, symbol: "069500", currency: "KRW", price: { lastPrice: "42000" }, tradingVolume: "200", tradingAmount: "900" },
      { rank: 3, symbol: "000660", currency: "KRW", price: { lastPrice: "200000" }, tradingVolume: "100", tradingAmount: "800" },
    ] },
  };
  if (key === "prices") return { result: [
    { symbol: "KOSPI", timestamp: "2026-07-10T09:15:00+09:00", lastPrice: "3120.45" },
    { symbol: "KOSDAQ", timestamp: "2026-07-10T09:15:00+09:00", lastPrice: "812.34" },
  ] };
  if (key === "KOSPI/candles") return { result: { candles: [
    { timestamp: "2026-07-09T09:00:00+09:00", openPrice: "3090", highPrice: "3110", lowPrice: "3080", closePrice: "3100", volume: "1" },
  ] } };
  if (key === "KOSDAQ/candles") return { result: { candles: [
    { timestamp: "2026-07-09T09:00:00+09:00", openPrice: "790", highPrice: "810", lowPrice: "780", closePrice: "800", volume: "1" },
  ] } };
  if (key === "KOSPI/investor-trading" || key === "KOSDAQ/investor-trading") return { result: { records: [
    { date: businessDate, updatedAt: "2026-07-10T18:00:00+09:00", individual: { buyAmount: 100, sellAmount: 90 }, foreigner: { buyAmount: 200, sellAmount: 210 }, institution: { buyAmount: 80, sellAmount: 120, breakdown: { financialInvestment: { buyAmount: 60, sellAmount: 70 } } }, otherCorporation: { buyAmount: 20, sellAmount: 10 } },
  ] } };
  if (key === "stocks") return { result: [
    { symbol: "005930", name: "Samsung Electronics", market: "KOSPI", securityType: "STOCK" },
    { symbol: "069500", name: "KODEX 200", market: "KOSPI", securityType: "ETF" },
    { symbol: "000660", name: "SK hynix", market: "KOSPI", securityType: "STOCK" },
  ] };
  throw new Error(`unexpected endpoint ${key}`);
}

function mockFetch(requests, options = {}) {
  return async (input, init) => {
    const url = new URL(String(input));
    requests.push({ url, init });
    if (url.pathname === "/oauth2/token") return token();
    if (options.failEndpoint === url.pathname) return new Response("private provider response", { status: 503 });
    let key;
    if (url.pathname === "/api/v1/rankings") key = "ranking";
    else if (url.pathname === "/api/v1/market-indicators/prices") key = "prices";
    else if (/^\/api\/v1\/market-indicators\/(KOSPI|KOSDAQ)\/candles$/.test(url.pathname)) key = url.pathname.split("/").at(-2) + "/candles";
    else if (/^\/api\/v1\/market-indicators\/(KOSPI|KOSDAQ)\/investor-trading$/.test(url.pathname)) key = url.pathname.split("/").at(-2) + "/investor-trading";
    else if (url.pathname === "/api/v1/stocks") key = "stocks";
    else throw new Error(`unexpected Toss request ${url.pathname}`);
    const payload = endpointResult(key);
    const rateLimit = key === "ranking" ? "5" : "10";
    return new Response(JSON.stringify(payload), {
      headers: { "content-type": "application/json", "x-ratelimit-limit": rateLimit, "x-ratelimit-remaining": "9" },
    });
  };
}

function pythonRouteFixture(projectRoot, tempRoot, databasePath, scenario = "success", requestedDate = businessDate) {
  const script = [
    "import json, sys, threading, urllib.request, urllib.error",
    "from datetime import date, datetime",
    "from pathlib import Path",
    "from types import SimpleNamespace",
    "from stock_monitor.cli import RuntimeConfig, create_web_view_server",
    "from stock_monitor.db.repository import StockMonitorRepository",
    "from stock_monitor.models import Report",
    "from stock_monitor.fetch.toss_openapi import TOSS_OPENAPI_BASE_URL",
    "from stock_monitor.toss_openapi_web_view import TossPriorityQuoteProvider",
    "root, database_path, scenario, requested_date = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3], sys.argv[4]",
    "config = RuntimeConfig.from_env(root_dir=root)",
    "repository = StockMonitorRepository(database_path, timezone=config.timezone); repository.initialize()",
    "selected = date.fromisoformat('2026-07-10')",
    "reports = [Report(stock_name=name, stock_code=code, title=f'{name} report {suffix}', broker_name=broker, published_at=datetime(2026,7,10,9,minute), business_date=selected, collected_at=datetime(2026,7,10,9,minute+1), source_id=f'market-context-{code}-{suffix}', identity_key=f'market-context-{code}-{suffix}') for name,code,broker,minute,suffix in [('삼성전자','005930','NH투자증권',0,1),('SK하이닉스','000660','KB증권',2,1),('삼성전자','005930','KB증권',4,2),('SK하이닉스','000660','NH투자증권',6,2)]]",
    "repository.insert_reports(reports); repository.rebuild_daily_summaries(selected)",
    "seen = []",
    "def fetch(**kwargs):",
    "    endpoint, params = kwargs['endpoint'], kwargs['params']; seen.append([endpoint.key, params])",
    "    key = endpoint.key",
    "    if scenario == 'metadata-failure' and key == 'market-ranking-stocks': raise RuntimeError('private metadata provider failure')",
    "    if key == 'ranking-kr-top20': result = {'rankedAt':'2026-07-10T09:15:00+09:00','rankings':[{'rank':1,'symbol':'005930','currency':'KRW','price':{'lastPrice':'70000','basePrice':'69000','changeRate':'0.0145'},'tradingVolume':'300','tradingAmount':'1000'},{'rank':2,'symbol':'069500','currency':'KRW','price':{'lastPrice':'42000'},'tradingVolume':'200','tradingAmount':'900'},{'rank':3,'symbol':'000660','currency':'KRW','price':{'lastPrice':'200000'},'tradingVolume':'100','tradingAmount':'800'}]} ",
    "    elif key == 'market-indicator-prices': result = [{'symbol':'KOSPI','timestamp':'2026-07-10T09:15:00+09:00','lastPrice':'3120.45'},{'symbol':'KOSDAQ','timestamp':'2026-07-10T09:15:00+09:00','lastPrice':'812.34'}]",
    "    elif key.endswith('/daily-candles') or key in ('market-indicator-kospi-daily-candles','market-indicator-kosdaq-daily-candles'):",
    "        market = 'KOSPI' if 'kospi' in key.lower() else 'KOSDAQ'; close = '3100' if market == 'KOSPI' else '800'; base = '3090' if market == 'KOSPI' else '790'; high = '3110' if market == 'KOSPI' else '810'; low = '3080' if market == 'KOSPI' else '780'; result = {'candles':[{'timestamp':'2026-07-09T09:00:00+09:00','openPrice':base,'highPrice':high,'lowPrice':low,'closePrice':close,'volume':'1'}]}",
    "    elif key.startswith('market-investor-'):",
    "        result = {'records':[{'date':params['until'],'updatedAt':params['until']+'T18:00:00+09:00','individual':{'buyAmount':100,'sellAmount':90},'foreigner':{'buyAmount':200,'sellAmount':210},'institution':{'buyAmount':80,'sellAmount':120,'breakdown':{'financialInvestment':{'buyAmount':60,'sellAmount':70}}},'otherCorporation':{'buyAmount':20,'sellAmount':10}}]} ",
    "    elif key == 'market-ranking-stocks': result = [{'symbol':'005930','name':'Samsung Electronics','market':'KOSPI','securityType':'STOCK'},{'symbol':'069500','name':'KODEX 200','market':'KOSPI','securityType':'ETF'},{'symbol':'000660','name':'SK hynix','market':'KOSPI','securityType':'STOCK'}]",
    "    else: raise AssertionError(key)",
    "    return SimpleNamespace(result=result, rate_limit={'limit':'5' if key == 'ranking-kr-top20' else '10','remaining':'9'})",
    "provider_config = SimpleNamespace(client_id='test-id', client_secret='test-secret', live_enabled=scenario != 'disabled', base_url=TOSS_OPENAPI_BASE_URL, timeout_seconds=5)",
    "provider = TossPriorityQuoteProvider(config=provider_config, issue_token=lambda **_kwargs: SimpleNamespace(access_token='test-token'), fetch_quotes=fetch)",
    "class Wrapper:",
    "    configured = provider.configured",
    "    def get_market_context(self, **kwargs):",
    "        self.priority_symbols = kwargs['priority_symbols']",
    "        return provider.get_market_context(**kwargs)",
    "wrapper = Wrapper()",
    "server = create_web_view_server(config, repository, host='127.0.0.1', port=0, limit=5, toss_quote_provider=wrapper)",
    "thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()",
    "try:",
    "    try:",
    "        with urllib.request.urlopen(f'http://127.0.0.1:{server.server_port}/api/toss-market-context?date={requested_date}', timeout=5) as response: status, payload = response.status, json.loads(response.read().decode('utf-8'))",
    "    except urllib.error.HTTPError as error: status, payload = error.code, json.loads(error.read().decode('utf-8'))",
    "finally:",
    "    server.shutdown(); server.server_close(); thread.join(timeout=5)",
    "print(json.dumps({'status':status,'payload':payload,'priority_symbols':list(getattr(wrapper,'priority_symbols',())),'requests':seen}))",
  ].join("\n");
  const result = spawnSync("python", ["-c", script, tempRoot, databasePath, scenario, requestedDate], {
    cwd: projectRoot,
    encoding: "utf8",
    timeout: 20_000,
    env: {
      ...process.env,
      PYTHONPATH: [join(projectRoot, "src"), process.env.PYTHONPATH].filter(Boolean).join(delimiter),
      STOCK_MONITOR_DB_PATH: databasePath,
      STOCK_MONITOR_TIMEZONE: "Asia/Seoul",
      STOCK_MONITOR_HOLIDAYS: "",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("Next market-context DTO matches Python provider and route using stored Top2", async (t) => {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const tempRoot = mkdtempSync(join(tmpdir(), "stock-monitor-market-context-"));
  const databasePath = join(tempRoot, "fixture.db");
  const envNames = ["STOCK_MONITOR_DB_PATH", "STOCK_MONITOR_TIMEZONE", "STOCK_MONITOR_HOLIDAYS"];
  const previousEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  try {
    const python = pythonRouteFixture(projectRoot, tempRoot, databasePath);
    process.env.STOCK_MONITOR_DB_PATH = databasePath;
    process.env.STOCK_MONITOR_TIMEZONE = "Asia/Seoul";
    process.env.STOCK_MONITOR_HOLIDAYS = "";
    const beforeRead = statSync(databasePath);
    const requests = [];
    const service = new TossMarketContextService({ config: configured(), client:await approvedTestClient(t,configured(),mockFetch(requests)) });
    const next = await service.getMarketContext(businessDate);
    const afterRead = statSync(databasePath);

    assert.equal(next.status, python.status);
    const expected = { ...python.payload };
    const actual = { ...next.payload };
    for (const payload of [expected, actual]) {
      assert.ok(Number.isFinite(Date.parse(payload.fetched_at)));
      payload.fetched_at = Date.parse(payload.fetched_at);
    }
    assert.ok(Math.abs(expected.fetched_at - actual.fetched_at) <= 5000);
    delete expected.fetched_at;
    delete actual.fetched_at;
    delete expected.latency_ms;
    delete actual.latency_ms;
    assert.deepEqual(actual, expected);
    assert.deepEqual(python.priority_symbols, ["005930", "000660"]);
    assert.deepEqual(next.payload.priority_overlap_symbols, ["005930", "000660"]);
    assert.deepEqual(requests.slice(1).map(({ url }) => url.pathname), [
      "/api/v1/rankings",
      "/api/v1/market-indicators/prices",
      "/api/v1/market-indicators/KOSPI/candles",
      "/api/v1/market-indicators/KOSDAQ/candles",
      "/api/v1/market-indicators/KOSPI/investor-trading",
      "/api/v1/market-indicators/KOSDAQ/investor-trading",
      "/api/v1/stocks",
    ]);
    for (const { url, init } of requests) {
      assert.equal(url.origin, TOSS_OPENAPI_BASE_URL);
      assert.equal(init.redirect, "error");
      assert.ok(init.signal instanceof AbortSignal);
      assert.equal(init.method, url.pathname === "/oauth2/token" ? "POST" : "GET");
    }
    assert.deepEqual(Object.fromEntries(requests[1].url.searchParams), {
      type: "MARKET_TRADING_AMOUNT", marketCountry: "KR", duration: "realtime", count: "20",
    });
    assert.deepEqual(Object.fromEntries(requests[2].url.searchParams), { symbols: "KOSPI,KOSDAQ" });
    for (const index of [3, 4]) assert.deepEqual(Object.fromEntries(requests[index].url.searchParams), { interval: "1d", count: "2" });
    for (const index of [5, 6]) assert.deepEqual(Object.fromEntries(requests[index].url.searchParams), { interval: "1d", count: "1", until: businessDate });
    assert.equal(requests.at(-1).url.searchParams.get("symbols"), "005930,069500,000660");
    assert.deepEqual(requests.slice(5, 7).map(({ url }) => url.searchParams.get("until")), [businessDate, businessDate]);
    assert.equal(afterRead.size, beforeRead.size);
    assert.equal(afterRead.mtimeMs, beforeRead.mtimeMs);
    assert.doesNotMatch(JSON.stringify(next.payload), /test-id|test-secret|test-token|private-client|private-access/);

    const oldDate = await service.getMarketContext("2026-07-09");
    assert.equal(oldDate.status, 409);
    assert.equal(oldDate.payload.reason, "latest_business_date_only");
    assert.equal(oldDate.payload.latest_business_date, businessDate);

    const pythonDisabled = pythonRouteFixture(projectRoot, tempRoot, databasePath, "disabled");
    const disabledRequests = [];
    const disabled = await new TossMarketContextService({
      config: readTossOpenApiConfig({}),
      fetchImpl: mockFetch(disabledRequests),
    }).getMarketContext(businessDate);
    assert.equal(disabled.status, pythonDisabled.status);
    assert.deepEqual(disabled.payload, pythonDisabled.payload);
    assert.equal(disabledRequests.length, 0);

    const pythonPartial = pythonRouteFixture(projectRoot, tempRoot, databasePath, "metadata-failure");
    const failedRequests = [];
    const partial = await new TossMarketContextService({
      config: configured(),
      client:await approvedTestClient(t,configured(),mockFetch(failedRequests, { failEndpoint: "/api/v1/stocks" })),
    }).getMarketContext(businessDate);
    assert.equal(partial.status, pythonPartial.status);
    const expectedPartial = { ...pythonPartial.payload };
    const actualPartial = { ...partial.payload };
    for (const payload of [expectedPartial, actualPartial]) {
      payload.fetched_at = Date.parse(payload.fetched_at);
    }
    assert.ok(Math.abs(expectedPartial.fetched_at - actualPartial.fetched_at) <= 5000);
    delete expectedPartial.fetched_at;
    delete actualPartial.fetched_at;
    delete expectedPartial.latency_ms;
    delete actualPartial.latency_ms;
    assert.deepEqual(actualPartial, expectedPartial);
    assert.equal(partial.payload.stock_metadata_reason, "stock_metadata_unavailable");
    assert.doesNotMatch(JSON.stringify(partial.payload), /private metadata provider failure|private provider response|test-secret/);
  } finally {
    for (const name of envNames) {
      if (previousEnv[name] === undefined) delete process.env[name];
      else process.env[name] = previousEnv[name];
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("unavailable latest date and mismatched dates never call Toss", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; throw new Error("upstream must remain unused"); };
  const service = new TossMarketContextService({
    config: configured(), fetchImpl,
    loadContext: () => ({ latestBusinessDate: "2026-07-10", symbols: ["005930", "000660"] }),
  });
  const oldDate = await service.getMarketContext("2026-07-09");
  assert.equal(oldDate.status, 409);
  assert.equal(oldDate.payload.reason, "latest_business_date_only");
  assert.equal(oldDate.payload.latest_business_date, businessDate);
  assert.equal(calls, 0);

  const unavailable = new TossMarketContextService({
    config: configured(), fetchImpl,
    loadContext: () => ({ latestBusinessDate: null, symbols: [] }),
  });
  const noDate = await unavailable.getMarketContext(businessDate);
  assert.equal(noDate.status, 409);
  assert.equal(noDate.payload.reason, "latest_business_date_unavailable");
  assert.equal(calls, 0);
});

test("market-context cache matches 30-second freshness, 300-second stale fallback, and single-flight calls", async (t) => {
  let now = 0;
  let fail = false;
  const requests = [];
  const fetchImpl=async (...args) => {
      if (fail && String(args[0]).includes("/api/v1/rankings")) return new Response("private failure", { status: 503 });
      return mockFetch(requests)(...args);
  };
  const service = new TossMarketContextService({
    config: configured(),
    loadContext: () => ({ latestBusinessDate: businessDate, symbols: ["005930", "000660"] }),
    clock: () => now,
    client:await approvedTestClient(t,configured(),fetchImpl),
  });
  const first = await service.getMarketContext(businessDate);
  assert.equal(first.payload.cache, "miss");
  const cached = await service.getMarketContext(businessDate);
  assert.equal(cached.payload.cache, "hit");
  assert.equal(requests.length, 8);
  now = 31;
  fail = true;
  const stale = await service.getMarketContext(businessDate);
  assert.equal(stale.payload.cache, "stale");
  assert.equal(stale.payload.stale_reason, "upstream_unavailable");
  now = 301;
  const expired = await service.getMarketContext(businessDate);
  assert.equal(expired.status, 200);
  assert.equal(expired.payload.reason, "upstream_unavailable");
  assert.equal(expired.payload.live_fetch, false);
  assert.ok(isTossMarketContextSnapshot(expired.payload, businessDate));

  let release;
  const gate = new Promise((resolveGate) => { release = resolveGate; });
  const singleRequests = [];
  const singleFetch=async (...args)=>{
      const url=new URL(String(args[0]));if(url.pathname==="/api/v1/rankings")await gate;return mockFetch(singleRequests)(...args);
  };
  const singleFlight = new TossMarketContextService({
    config: configured(),
    loadContext: () => ({ latestBusinessDate: businessDate, symbols: ["005930", "000660"] }),
    client:await approvedTestClient(t,configured(),singleFetch),
  });
  const concurrent = [singleFlight.getMarketContext(businessDate), singleFlight.getMarketContext(businessDate)];
  await new Promise((resolveWait) => setTimeout(resolveWait, 5));
  release();
  const shared = await Promise.all(concurrent);
  assert.deepEqual(shared.map((result) => result.payload.cache).sort(), ["miss", "shared"]);
  assert.equal(singleRequests.length, 8);
});

test("market-context route requires one date parameter and permits only GET", async () => {
  const wrongMethod = await route.GET(new Request(`http://next.local/api/toss-market-context?date=${businessDate}`, { method: "POST" }));
  assert.equal(wrongMethod.status, 405);
  for (const query of ["", "date=2026-02-30", `date=${businessDate}&symbols=999999`, `date=${businessDate}&date=${businessDate}`]) {
    const invalid = await route.GET(new Request(`http://next.local/api/toss-market-context${query ? `?${query}` : ""}`));
    assert.equal(invalid.status, 400);
  }
  assert.equal(route.HEAD().status, 405);
  assert.equal(route.OPTIONS().status, 405);
});

test("only verified same-session observations reach the Main cache projection", () => {
  const date = "2026-12-07";
  const makePayload = () => ({
    reference_date: date,
    fetched_at: date + "T15:26:00+09:00",
    live_fetch: true,
    rankings: [{ secret: "private" }],
    rate_limit: { secret: "private" },
    market_prices: [
      { symbol: "KOSPI", lastPrice: "5229.62", timestamp: date + "T15:25:00+09:00" },
      { symbol: "KOSDAQ", lastPrice: "708.21", timestamp: date + "T15:25:00+09:00" },
    ],
    market_price_changes: {
      KOSPI: { base_date: "2026-12-04", change_rate: -0.0023 },
      KOSDAQ: { base_date: "2026-12-04", change_rate: -0.0045 },
    },
    investor_flow: { KOSPI: {
      date, updatedAt: date + "T15:24:00+09:00",
      foreigner: { buyAmount: 2e12, sellAmount: 3e12 }, institution: { buyAmount: 5, sellAmount: 7 },
    } },
  });
  const at = new Date(date + "T15:28:00+09:00");
  const payload = makePayload();
  assert.deepEqual(projectCachedMarketSummary(payload, date, at), {
    date, kospi: { value: -0.0023 * 100, observedAt: date + "T06:25:00.000Z" },
    kosdaq: { value: -0.0045 * 100, observedAt: date + "T06:25:00.000Z" },
    foreignFlow: { value: -1e12, observedAt: date + "T06:24:00.000Z" },
  });
  const changed = makePayload();
  changed.market_price_changes.KOSPI.base_date = "2026-12-03";
  changed.market_prices[1].timestamp = date + "T15:25:00";
  changed.investor_flow.KOSPI.foreigner.sellAmount = 2e12;
  const partial = projectCachedMarketSummary(changed, date, at);
  assert.equal(partial.kospi, null);
  assert.equal(partial.kosdaq, null);
  assert.equal(partial.foreignFlow.value, 0);
  changed.market_prices.push(payload.market_prices[0]);
  changed.market_price_changes.KOSPI.base_date = "2026-12-04";
  changed.investor_flow.KOSPI.updatedAt = date + "T15:27:00+09:00";
  assert.equal(projectCachedMarketSummary(changed, date, at).kospi, null);
  assert.equal(projectCachedMarketSummary(changed, date, at).foreignFlow, null);
  for (const time of ["08:59:59", "15:30:00", "20:05:00"]) {
    assert.equal(projectCachedMarketSummary(payload, date, new Date(date + "T" + time + "+09:00")), null);
  }
  for (const other of ["2026-12-04", "2026-12-06", "2026-12-25"]) {
    assert.equal(projectCachedMarketSummary({ ...payload, reference_date: other }, other, new Date(other + "T15:28:00+09:00")), null);
  }
});

test("the cache-only route and repeated cold reads never invoke the provider or reload Top2", async (t) => {
  let tabQueries = 0;
  let contextReads = 0;
  let seconds = 0;
  const requests = [];
  const client=new TossOpenApiClient(configured(),mockFetch(requests),Date.now,testGrantJournal(t));
  const service = new TossMarketContextService({
    config: configured(), client, clock: () => seconds,
    loadContext: () => { contextReads += 1; return { latestBusinessDate: businessDate, symbols: ["005930", "000660"] }; },
  });
  const time = new Date(businessDate + "T10:00:00+09:00");
  for (let i = 0; i < 4; i++) assert.equal(service.getCachedMarketSummary(businessDate, time), null);
  assert.equal(requests.length, 0);
  assert.equal(contextReads, 0);
  const actualDate = globalThis.Date;
  globalThis.Date = class extends actualDate {
    constructor(...args) { super(...(args.length ? args : [time.getTime()])); }
  };
  try {
    assert.equal(await client.ensureSectorOperatorSession(approvedFixture),true);
    await service.getMarketContext(businessDate);
    const count = requests.length;
    assert.ok(count > 0);
    const results = await Promise.all(Array.from({ length: 4 }, async () => {
      tabQueries += 1;
      return service.getCachedMarketSummary(businessDate, time);
    }));
    assert.ok(results.every((item) => item.kospi && item.kosdaq && !item.foreignFlow));
    assert.equal(tabQueries, 4);
    assert.equal(contextReads, 1);
    assert.equal(requests.length, count);
    seconds = 301;
    assert.equal(service.getCachedMarketSummary(businessDate, time), null);
  } finally { globalThis.Date = actualDate; }
  const request = new Request("http://localhost/api/toss-market-context?date=" + businessDate, {
    headers: { "x-kr-report-market-summary": "intraday-summary" },
  });
  const response = await route.GET(request);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(await response.json(), null);
});


test("Main retains only same-date prior observations, marks failed/partial refreshes and preserves zero", () => {
  const date = "2026-12-07";
  const session = {start: Date.parse(date + "T09:00:00+09:00"), end: Date.parse(date + "T15:30:00+09:00")};
  const earlier = date + "T06:20:00Z";
  const later = date + "T06:25:00Z";
  const prior = {date, kospi: {value: -0.23, observedAt: later}, kosdaq: null, foreignFlow: null};
  const next = readIntradayMarketSummary({
    date, kospi: {value: 3, observedAt: earlier}, kosdaq: {value: 10, observedAt: date + "T06:29:00Z"},
    foreignFlow: {value: 0, observedAt: later},
  }, date, session, Date.parse(date + "T06:28:00Z"));
  const current = keepMarketObservations(prior, next, date);
  assert.deepEqual(current.kospi, {...prior.kospi, stale: true});
  assert.equal(current.kosdaq, null);
  assert.equal(current.foreignFlow.value, 0);
  assert.equal(keepMarketObservations(current, null, date).foreignFlow.stale, true);
  assert.equal(keepMarketObservations(current, null, "2026-12-08").kospi, null);
  assert.equal(missingCloseMarketLabel(null, "market_flow", true), "Toss 20:05 저장 전");
  assert.equal(missingCloseMarketLabel(null, "market_flow", false), "당일 Toss 저장값 미확인");
  const partial = {capture_status:"partial", missing_domains:["market_indices"]};
  assert.equal(missingCloseMarketLabel(partial, "market_indices", false), "당일 Toss 저장 누락 확인");
  assert.equal(missingCloseMarketLabel(partial, "market_flow", false), "당일 Toss 저장값 미확인");
  assert.equal(missingCloseMarketLabel({capture_status:"failed",missing_domains:[]}, "market_indices", false), "당일 Toss 저장 시도 실패");
});


test("automatic market summary borrows an existing token; multitab coalesces and never requests ranking or a second grant", async (t) => {
  const requests = [];
  let tick = 0;
  let staleKosdaq = true;
  let failCandles = false;
  let failProviderAuth = false;
  let wall = new Date(businessDate + "T09:18:00+09:00");
  const fetchImpl = async (input, init) => {
    const url = new URL(String(input));
    requests.push(url.pathname);
    if (url.pathname === "/oauth2/token") return token();
    if (url.pathname === "/api/v1/prices") return Response.json({ result: [{
      symbol: "005930", currency: "KRW", lastPrice: "71000", timestamp: businessDate + "T09:15:00+09:00",
    }] });
    if (url.pathname.endsWith("/prices")) {
      return Response.json({ result: endpointResult("prices").result.map((row) => ({ ...row, timestamp: null })) });
    }
    if (url.pathname.endsWith("/investor-trading")) {
      if (failProviderAuth) return new Response("", { status: 401 });
      return Response.json({ result: { records: [
      { date: businessDate, updatedAt: businessDate + "T09:15:00+09:00", foreigner: {buyAmount: 0, sellAmount: 0} },
    ] } }); }
    if (url.pathname.endsWith("/candles")) {
      const market = url.pathname.split("/").at(-2);
      if (url.searchParams.get("interval") === "1d") {
        assert.equal(url.searchParams.get("count"), "2");
        const data = endpointResult(market + "/candles");
        data.result.candles[0].timestamp = "2026-07-08T15:00:00Z"; // July 9 in Korea
        return Response.json(data);
      }
      assert.equal(url.searchParams.get("interval"), "1m");
      assert.equal(url.searchParams.get("count"), "1");
      if (failCandles) return new Response("", { status: 503 });
      const closePrice = market === "KOSPI" ? "3120.45" : "812.34";
      const timestamp = market === "KOSDAQ" && staleKosdaq
        ? "2026-07-09T15:29:00+09:00"
        : market === "KOSDAQ" ? "2026-07-10T00:23:00Z" : "2026-07-10T09:15:00+09:00";
      return Response.json({ result: { candles: [{ closePrice, timestamp }] } });
    }
    throw new Error("unexpected endpoint " + url.pathname);
  };
  const client = new TossOpenApiClient(configured(), fetchImpl,Date.now,testGrantJournal(t));
  let latest = businessDate;
  const service = new TossMarketContextService({
    client, clock: () => tick, wallClock: () => wall,
    loadContext: () => ({ latestBusinessDate: latest, symbols: ["005930"] }),
  });
  latest = "2026-07-09";
  assert.equal(await service.getIntradaySummary(businessDate), null);
  assert.deepEqual(requests, []);
  assert.equal(await client.ensureSectorOperatorSession(approvedFixture),true);
  await client.getPrices(["005930"], () => {});
  assert.equal(requests.length, 2);
  latest = businessDate;
  tick = 61;
  const initial = await Promise.all(Array.from({ length: 5 }, () => service.getIntradaySummary(businessDate)));
  assert.ok(initial.every((summary) => summary.kospi?.observedAt === "2026-07-10T00:15:00.000Z" &&
    Math.abs(summary.kospi.value - (3120.45 - 3100) / 3100 * 100) < 1e-10 &&
    summary.kosdaq?.basis === "retrieved" && summary.kosdaq.observedAt === "2026-07-10T00:18:00.000Z" && summary.foreignFlow.value === 0));
  assert.equal(requests.filter((path) => path === "/oauth2/token").length, 1);
  assert.equal(requests.filter((path) => path.endsWith("/candles")).length, 4);
  assert.equal(requests.filter((path) => path.endsWith("/investor-trading")).length, 1);
  assert.ok(!requests.some((path) => path.includes("rankings") || path.includes("KOSDAQ/investor")));
  assert.equal((await service.getIntradaySummary(businessDate)).foreignFlow.value, 0);
  assert.equal(requests.length, 8);
  assert.equal(requests.filter((path) => path === "/api/v1/market-indicators/prices").length, 1);
  tick = 361;
  wall = new Date(businessDate + "T09:24:00+09:00");
  staleKosdaq = false;
  const recovered = await service.getIntradaySummary(businessDate);
  assert.equal(recovered.kosdaq?.observedAt, "2026-07-10T00:23:00.000Z");
  assert.equal(requests.length, 11);
  tick = 661;
  failCandles = true;
  const partial = await service.getIntradaySummary(businessDate);
  assert.equal(partial.kospi.basis, "retrieved");
  assert.equal(partial.foreignFlow.value, 0);
  assert.equal(requests.length, 15);
  assert.equal(requests.filter((path) => path.endsWith("/candles")).length, 8);
  tick = 961;
  failProviderAuth = true;
  await Promise.all([service.getIntradaySummary(businessDate), service.getIntradaySummary(businessDate)]);
  assert.equal(requests.length, 16);
  tick = 990;
  await service.getIntradaySummary(businessDate);
  assert.equal(requests.length, 16);
  tick = 1261;
  wall = new Date(businessDate + "T09:39:00+09:00");
  failProviderAuth = false;
  // A known rejected bearer must not be replaced by an ordinary Top2 cycle.
  await assert.rejects(client.getPrices(["005930"], () => {}),/session is unavailable/i);
  assert.equal(await client.ensureSectorOperatorSession(approvedFixture),false);
  await service.getIntradaySummary(businessDate);
  assert.equal(requests.filter((path) => path === "/oauth2/token").length, 1);
  assert.equal(requests.length, 16);
  wall = new Date(businessDate + "T15:30:00+09:00");
  assert.equal(await service.getIntradaySummary(businessDate), null);
  assert.equal(await service.getIntradaySummary("2026-07-09"), null);
  assert.equal(requests.length, 16);
});

test("cold Main does not grant and shares existing explicitly approved owner session", async (t) => {
  const requests = [];
  let newest = "2026-07-09";
  let tick = 0;
  const wall = new Date(businessDate + "T09:20:00+09:00");
  const client = new TossOpenApiClient(configured(), async (input) => {
    const url = new URL(String(input));
    requests.push(url.pathname);
    if (url.pathname === "/oauth2/token") return token();
    if (url.pathname.endsWith("/investor-trading")) return Response.json({ result: { records: [{
      date: businessDate, updatedAt: businessDate + "T09:19:32+09:00", foreigner: { buyAmount: 120, sellAmount: 20 },
    }] } });
    if (url.pathname.endsWith("/candles")) {
      const market = url.pathname.split("/").at(-2);
      if (url.searchParams.get("interval") === "1d") {
        const data = endpointResult(market + "/candles");
        data.result.candles[0].timestamp = "2026-07-08T15:00:00Z";
        return Response.json(data);
      }
      return Response.json({ result: { candles: [{ closePrice: market === "KOSPI" ? "3120.45" : "812.34", timestamp: businessDate + "T09:19:00+09:00" }] } });
    }
    throw new Error("unexpected endpoint " + url.pathname);
  },Date.now,testGrantJournal(t));
  const service = new TossMarketContextService({
    client, clock: () => tick, wallClock: () => wall,
    loadContext: () => ({ latestBusinessDate: newest, symbols: [] }),
  });
  assert.equal(await service.getIntradaySummary(businessDate), null);
  assert.deepEqual(requests, []);
  newest = businessDate;
  tick = 61;
  assert.deepEqual(await service.getIntradaySummary(businessDate),{date:businessDate,kospi:null,kosdaq:null,foreignFlow:null});
  assert.deepEqual(requests,[]);
  assert.equal(await client.ensureSectorOperatorSession(approvedFixture),true);
  tick=361;
  const rows = await Promise.all(Array.from({ length: 5 }, () => service.getIntradaySummary(businessDate)));
  assert.ok(rows.every((row) => row?.kospi && row?.kosdaq && row?.foreignFlow?.value === 100));
  assert.equal(requests.filter((path) => path === "/oauth2/token").length, 1);
  assert.ok(!requests.includes("/api/v1/prices"));
});

test("domestic index rows switch independently and distinguish the saved date", () => {
  const previous = { date: "2026-07-09", kospi: -0.34, kosdaq: -0.58 };
  const live = { value: 1.32, observedAt: businessDate + "T09:15:00+09:00" };
  for (const key of ["kospi", "kosdaq"]) {
    assert.deepEqual(selectDomesticIndex(null, previous.date, previous[key]), {
      kind: "stored", date: previous.date, value: previous[key],
    });
    assert.deepEqual(selectDomesticIndex(live, previous.date, previous[key]), { kind: "live", ...live });
  }
  assert.deepEqual(selectDomesticIndex(null, null, null), { kind: "missing", value: null });
});

test("a rejected borrowed Toss session is discarded and ordinary Top2 cannot grant after cooldown", async (t) => {
  let grants = 0;
  let reject = 429;
  let now = 1;
  const marketTokens = [];
  const client = new TossOpenApiClient(configured(), async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === "/oauth2/token") return token("session-" + ++grants);
    if (path === "/api/v1/prices") {
      return Response.json({ result: [{ symbol: "005930", currency: "KRW", lastPrice: "71000", timestamp: businessDate + "T09:15:00+09:00" }] });
    }
    marketTokens.push(new Headers(init.headers).get("Authorization"));
    if (reject) return new Response("", { status: reject });
    return Response.json({ result: { records: [] } });
  }, () => now,testGrantJournal(t));
  const assertOpen = () => {};
  const read = () => client.getMarketInvestorTrading("KOSPI", businessDate, assertOpen);
  assert.equal(await client.ensureSectorOperatorSession(approvedFixture),true);
  await client.getPrices(["005930"], assertOpen);
  await assert.rejects(read, { statusCode: 429 });
  assert.equal(await client.hasExistingToken(), true, "rate limiting must not discard a valid session");
  reject = 401;
  await assert.rejects(read, { statusCode: 401 });
  assert.equal(await client.hasExistingToken(), false, "the known rejected session is not reused across automatic cycles");
  await assert.rejects(read, /Existing Toss session is unavailable/);
  assert.equal(grants, 1, "borrowers never mint a token");
  reject = 0;
  await assert.rejects(client.getPrices(["005930"], assertOpen),/session is unavailable/i);
  await assert.rejects(read,/session is unavailable/i);
  assert.equal(await client.ensureSectorOperatorSession(approvedFixture),false);
  now += 15*60_000;
  await assert.rejects(read,/session is unavailable/i);
  assert.equal(await client.ensureSectorOperatorSession(approvedFixture),false);
  assert.equal(grants,1);
  assert.deepEqual(marketTokens,["Bearer session-1","Bearer session-1"]);
});

test("incomplete index refresh offers one shared 60s retry without moving the five-minute cycle", async () => {
  let tick = 0;
  let missing = true;
  let denied = 0;
  let wall = new Date(businessDate + "T09:30:00+09:00");
  const calls = [];
  const service = new TossMarketContextService({
    clock: () => tick, wallClock: () => wall,
    loadContext: () => ({ latestBusinessDate: businessDate, symbols: [] }),
    client: {
      configured: true, hasExistingToken: async () => true,
      getMarketInvestorTrading: async () => {
        calls.push("flow");
        return { result: { records: [{ date: businessDate, updatedAt: wall.toISOString(), foreigner: { buyAmount: 0, sellAmount: 0 } }] } };
      },
      getMarketIndicatorCandles: async (market, _assert, interval = "1d") => {
        calls.push(market + ":" + interval);
        if (interval === "1d") return { result: { candles: [{ timestamp: "2026-07-08T15:00:00Z", closePrice: "100" }] } };
        if (market === "KOSDAQ" && denied) return Promise.reject(new TossOpenApiError("denied", denied));
        return { result: { candles: market === "KOSDAQ" && missing ? [] : [{ timestamp: wall.toISOString(), closePrice: "101" }] } };
      },
      getMarketIndicatorPrices: async (_assert, markets) => {
        calls.push("quotes:" + markets.join(","));
        return { result: [] };
      },
    },
  });
  const advance = (next) => {
    wall = new Date(wall.getTime() + (next - tick) * 1000);
    tick = next;
  };
  const saved = await service.getIntradaySummary(businessDate);
  assert.ok(saved.kospi);
  assert.equal(saved.kosdaq, null);
  assert.equal(saved.indexRetryAt, Date.parse(businessDate + "T09:31:00+09:00"));
  const originalCalls = calls.length;
  advance(59);
  await service.getIntradaySummary(businessDate);
  assert.equal(calls.length, originalCalls);
  advance(60);
  missing = false;
  const results = await Promise.all(Array.from({length: 8}, () => service.getIntradaySummary(businessDate)));
  assert.deepEqual(calls.slice(originalCalls), ["KOSDAQ:1m"]);
  for (const r of results) {
    assert.ok(r.kosdaq);
    assert.deepEqual(r.kospi, saved.kospi);
    assert.deepEqual(r.foreignFlow, saved.foreignFlow);
    assert.equal(r.indexRetryAt, undefined);
  }
  advance(121);
  await service.getIntradaySummary(businessDate);
  assert.equal(calls.length, originalCalls + 1);
  advance(300);
  denied = 429;
  const limited = await service.getIntradaySummary(businessDate);
  assert.equal(limited.indexRetryAt, undefined);
  assert.equal(calls.filter((x) => x === "flow").length, 2);
  const beforeLimited = calls.length;
  advance(360);
  await service.getIntradaySummary(businessDate);
  assert.equal(calls.length, beforeLimited);

  // A retry which is still missing consumes the one retry for this cycle.
  advance(600);
  denied = 0;
  missing = true;
  const second = await service.getIntradaySummary(businessDate);
  assert.ok(second.indexRetryAt);
  advance(660);
  const failed = await service.getIntradaySummary(businessDate);
  assert.equal(failed.indexRetryAt, undefined);
  assert.deepEqual(calls.slice(-2), ["KOSDAQ:1m", "quotes:KOSDAQ"]);
  const afterFailed = calls.length;
  advance(720);
  await service.getIntradaySummary(businessDate);
  assert.equal(calls.length, afterFailed);
});


test("index retry hint belongs only to the same open session and can be consumed after a small delay", () => {
  const now = 180000;
  const end = 600000;
  assert.equal(marketIndexRetryAt({date: businessDate,indexRetryAt: now + 60000}, businessDate, now, end), now + 60000);
  assert.equal(marketIndexRetryAt({date: businessDate,indexRetryAt: now - 1000}, businessDate, now, end), now - 1000);
  assert.equal(marketIndexRetryAt({date: businessDate,indexRetryAt: now - 6000}, businessDate, now, end), null);
  assert.equal(marketIndexRetryAt({date: businessDate,indexRetryAt: end}, businessDate, now, end), null);
  assert.equal(marketIndexRetryAt({date: "2026-07-09",indexRetryAt: now + 60000}, businessDate, now, end), null);
});

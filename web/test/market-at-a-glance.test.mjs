import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { buildMarketAtGlanceFromDatabase, buildNextKoreaOpenWatch, readLocalSemiconductorWatch } from "../src/server/market-at-a-glance.ts";

const friday = "2026-12-04";
const thursday = "2026-12-03";
const saturday = "2026-12-05";
const monday = "2026-12-07";
const weekendNow = new Date("2026-12-05T23:00:00+09:00");
const source = "https://indexes.nasdaqomx.com/Index/History/SOX";

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE market_index_daily (
      business_date TEXT, index_series TEXT, index_name TEXT, index_class TEXT, change_percent REAL, turnover INTEGER,
      fetched_at TEXT, source TEXT
    );
    CREATE TABLE market_investor_flow_daily (
      business_date TEXT, market TEXT, investor_type TEXT, net_buy_amount INTEGER, amount_unit TEXT,
      fetched_at TEXT, source TEXT
    );
  `);
  return {
    db,
    index(date, symbol, change, options = {}) {
      db.prepare("INSERT INTO market_index_daily VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
        date, symbol, options.name ?? (symbol === "KOSPI" ? "코스피" : "코스닥"),
        options.indexClass ?? "toss", change, options.turnover ?? null, options.fetchedAt ?? `${date}T20:00:00+09:00`, options.source ?? "toss_openapi",
      );
    },
    flow(date, amount, options = {}) {
      db.prepare("INSERT INTO market_investor_flow_daily VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        date, options.market ?? "KOSPI", options.investor ?? "외국인", amount, options.unit ?? "원",
        options.fetchedAt ?? `${date}T20:00:00+09:00`, options.source ?? "toss_openapi",
      );
    },
  };
}

test("selected date uses the stored Toss returns and confirms a comparable foreign cash reversal", (t) => {
  const { db, index, flow } = fixture(t);
  index(friday, "KOSPI", -5.01, { turnover: 21_000_000_000_000 });
  index(friday, "KOSDAQ", -5.92, { turnover: 8_400_000_000_000 });
  index(thursday, "KOSPI", 0.73, { turnover: 17_000_000_000_000 });
  index(thursday, "KOSDAQ", null, { turnover: 7_000_000_000_000 });
  flow(thursday, 950_000_000_000);
  flow(friday, -1_430_000_000_000);
  flow(friday, 580_000_000_000, { investor: "기관" });
  flow(thursday, -99, { market: "KOSDAQ" });
  flow(thursday, -99, { investor: "기관" });
  assert.deepEqual(buildMarketAtGlanceFromDatabase(db, friday, weekendNow), {
    marketDate: friday, indexDate: friday, kospi: -5.01, kosdaq: -5.92,
    indexComparison: { direction: "down", gapPp: 0.91, widerMarket: "코스닥" },
    turnoverChangePercent: 22.5,
    foreignFlow: -1_430_000_000_000, foreignFlowChange: -2_380_000_000_000,
    institutionFlow: 580_000_000_000, flowStoredAt: `${friday}T20:00:00+09:00`,
    comparisonDate: thursday,
    previousFlow: { date: thursday, amount: 950_000_000_000, storedAt: `${thursday}T20:00:00+09:00` },
    olderFlow: null, reversal: true,
  });
  assert.equal(buildMarketAtGlanceFromDatabase(db, saturday, weekendNow), null);
});

test("missing previous trading day, mismatched units and post-date arrivals never backfill a past selection", (t) => {
  const { db, index, flow } = fixture(t);
  index(thursday, "KOSDAQ", 0.4);
  index(friday, "KOSPI", 0);
  index(friday, "KOSDAQ", -99, { source: "krx" });
  index(friday, "KOSDAQ", -99, { fetchedAt: "2026-12-05T00:00:00+09:00" });
  index(monday, "KOSDAQ", 99);
  flow("2026-12-02", 100);
  flow(thursday, 200, { unit: "백만원" });
  flow(thursday, 300, { source: "krx" });
  flow(thursday, 400, { fetchedAt: "2026-12-04T00:01:00+09:00" });
  flow(friday, -100);
  assert.deepEqual(buildMarketAtGlanceFromDatabase(db, friday, weekendNow), {
    marketDate: friday, indexDate: friday, kospi: 0, kosdaq: null, indexComparison: null, turnoverChangePercent: null,
    foreignFlow: -100, foreignFlowChange: null, institutionFlow: null, flowStoredAt: `${friday}T20:00:00+09:00`,
    comparisonDate: thursday, previousFlow: null, olderFlow: null, reversal: false,
  });
  assert.equal(buildMarketAtGlanceFromDatabase(db, friday, new Date("2026-12-04T19:59:00+09:00")).foreignFlow, null);
  assert.equal(buildMarketAtGlanceFromDatabase(db, thursday, weekendNow).foreignFlow, null);
});

test("current Main advances indices and flow independently while historical selections stay exact", (t) => {
  const { db, index, flow } = fixture(t);
  const morning = new Date("2026-12-07T10:00:00+09:00");
  const receipt = `${monday}T09:30:00+09:00`;
  index(friday, "KOSPI", -5.01);
  index(friday, "KOSDAQ", -5.92);
  flow(friday, -1_430_000_000_000);
  index(saturday, "KOSPI", 49);
  flow(saturday, 49);
  index(monday, "KOSDAQ", 55, { fetchedAt: `${monday}T10:30:00+09:00` });
  index(monday, "KOSPI", 55, { source: "krx", fetchedAt: receipt });
  flow(monday, 55, { market: "KOSDAQ", fetchedAt: receipt });
  flow(monday, 55, { unit: "백만원", fetchedAt: receipt });
  flow(monday, 55, { source: "krx", fetchedAt: receipt });
  flow(monday, 55, { fetchedAt: `${monday}T10:30:00+09:00` });

  const read = () => buildMarketAtGlanceFromDatabase(db, monday, morning, true);
  const initial = read();
  assert.equal(initial.marketDate, monday);
  assert.equal(initial.indexDate, friday);
  assert.deepEqual([initial.kospi, initial.kosdaq], [-5.01, -5.92]);
  assert.equal(initial.foreignFlow, null);
  assert.equal(initial.previousFlow?.amount, -1_430_000_000_000);
  assert.equal(initial.foreignFlowChange, null);
  assert.equal(initial.reversal, false);
  assert.deepEqual(buildMarketAtGlanceFromDatabase(db, friday, morning, true), initial);

  const dated = buildMarketAtGlanceFromDatabase(db, monday, morning);
  assert.equal(dated.indexDate, null);
  assert.equal(dated.foreignFlow, null);
  assert.equal(dated.previousFlow?.date, friday);

  index(monday, "KOSPI", 0, { fetchedAt: receipt });
  const partial = read();
  assert.equal(partial.indexDate, monday);
  assert.deepEqual([partial.kospi, partial.kosdaq], [0, null]);
  assert.equal(partial.indexComparison, null);
  assert.deepEqual(partial.previousFlow, initial.previousFlow);
  assert.equal(partial.foreignFlow, null);

  index(monday, "KOSDAQ", 0, { fetchedAt: receipt });
  flow(monday, 0, { fetchedAt: receipt });
  flow(monday, 300, { investor: "기관", fetchedAt: receipt });
  const complete = read();
  assert.equal(complete.indexComparison?.direction, "flat");
  assert.equal(complete.foreignFlow, 0);
  assert.equal(complete.institutionFlow, 300);
  assert.equal(complete.foreignFlowChange, 1_430_000_000_000);
  assert.equal(complete.reversal, false);
  assert.equal(complete.flowStoredAt, receipt);
  const past = buildMarketAtGlanceFromDatabase(db, friday, morning);
  assert.equal(past.indexDate, friday);
  assert.equal(past.foreignFlow, -1_430_000_000_000);
});

test("older foreign cash remains separately dated when the previous trading day is missing", (t) => {
  const { db, index, flow } = fixture(t);
  const morning = new Date("2026-12-07T10:00:00+09:00");
  index(friday, "KOSPI", -1);
  index(friday, "KOSDAQ", -2, { fetchedAt: `${friday}T20:05:00+09:00` });
  flow(thursday, -100);
  flow(friday, 30, { investor: "기관" });
  index(monday, "KOSPI", "missing", { fetchedAt: `${monday}T09:30:00+09:00` });
  flow(friday, "missing");

  const current = buildMarketAtGlanceFromDatabase(db, monday, morning, true);
  assert.equal(current.indexDate, friday);
  assert.equal(current.indexComparison, null);
  assert.equal(current.previousFlow, null);
  assert.equal(current.foreignFlow, null);
  assert.equal(current.olderFlow?.date, thursday);
  assert.equal(current.olderFlow?.amount, -100);
  assert.equal(current.institutionFlow, null);
  assert.equal(current.foreignFlowChange, null);
  assert.equal(buildMarketAtGlanceFromDatabase(db, monday, morning).olderFlow, null);

  flow(monday, 300, { fetchedAt: `${monday}T09:35:00+09:00` });
  const fresh = buildMarketAtGlanceFromDatabase(db, monday, morning, true);
  assert.equal(fresh.indexDate, friday);
  assert.equal(fresh.foreignFlow, 300);
  assert.equal(fresh.foreignFlowChange, null);
  assert.equal(fresh.reversal, false);
  assert.equal(fresh.olderFlow, null);
});

test("Toss flow at zero and two periods of net selling are not reversals", (t) => {
  const { db, flow } = fixture(t);
  flow(thursday, -200);
  flow(friday, 0);
  assert.equal(buildMarketAtGlanceFromDatabase(db, friday, weekendNow).reversal, false);
  db.exec("UPDATE market_investor_flow_daily SET net_buy_amount = -400 WHERE net_buy_amount = 0");
  assert.equal(buildMarketAtGlanceFromDatabase(db, friday, weekendNow).reversal, false);
});

test("previous and next dates use the Korean trading calendar across holidays, weekends and coverage limits", (t) => {
  const { db, flow } = fixture(t);
  // Calendar comparison before formal-final policy starts; October 9 is closed.
  flow("2026-10-08", 200);
  flow("2026-10-12", -300);
  assert.equal(buildMarketAtGlanceFromDatabase(db, "2026-10-12", new Date("2026-10-13T00:00:00+09:00")).previousFlow.date, "2026-10-08");
  // From Dec 23, stored values alone cannot be promoted without shared proof.
  flow("2026-12-24", 200);
  flow("2026-12-28", -300);
  assert.equal(buildMarketAtGlanceFromDatabase(db, "2026-12-28", new Date("2026-12-29T00:00:00+09:00")),null);
  assert.equal(buildNextKoreaOpenWatch(friday, weekendNow, false, "").nextDate, monday);
  assert.equal(buildNextKoreaOpenWatch(saturday, weekendNow, false, "").nextDate, monday);
  assert.equal(buildNextKoreaOpenWatch(friday, weekendNow, true, "").nextDate, monday);
  assert.equal(buildNextKoreaOpenWatch(friday, new Date("2026-12-07T08:00:00+09:00"), true, "").nextDate, monday);
  assert.equal(buildNextKoreaOpenWatch(friday, new Date("2026-12-07T09:00:00+09:00"), true, "").nextDate, "2026-12-08");
  assert.equal(buildNextKoreaOpenWatch("2026-12-24", new Date("2026-12-25T22:00:00+09:00"), false, "").nextDate, "2026-12-28");
  assert.equal(buildNextKoreaOpenWatch("2026-12-31", new Date("2026-12-31T22:00:00+09:00"), false, "").nextDate, null);
});

test("US watch accepts only reviewed regular closes in the selected or current outlook window", () => {
  const verified = {
    sourceUrl: source, session: "regular_close", sessionDate: friday, changePercent: 1.25,
    closedAt: "2026-12-04T16:00:00-05:00", publishedAt: "2026-12-04T16:05:00-05:00",
    verifiedAt: "2026-12-05T08:00:00+09:00", nextCloseAt: "2026-12-07T16:00:00-05:00",
  };
  const raw = JSON.stringify(verified);
  assert.equal(buildNextKoreaOpenWatch(friday, weekendNow, true, raw).sox?.changePercent, 1.25);
  assert.equal(buildNextKoreaOpenWatch(saturday, weekendNow, false, raw).sox?.sessionDate, friday);
  assert.equal(buildNextKoreaOpenWatch(friday, weekendNow, false, raw).sox, null);
  assert.equal(buildNextKoreaOpenWatch(saturday, new Date("2026-12-05T07:00:00+09:00"), true, raw).sox, null);
  for (const patch of [
    { sourceUrl: "https://www.bls.gov/news.release/empsit.nr0.htm", publishedAt: "2026-12-04T22:30:00+09:00" },
    { publishedAt: "2026-12-04T22:30:00+09:00" },
    { publishedAt: undefined }, { session: "extended_hours" }, { sessionDate: thursday },
    { nextCloseAt: "2026-12-04T13:00:00-05:00" }, { closedAt: "2026-12-04T16:00:00" },
    { closedAt: "2026-12-04T17:00:00-05:00" }, { changePercent: null },
  ]) {
    assert.equal(buildNextKoreaOpenWatch(friday, weekendNow, true, JSON.stringify({ ...verified, ...patch })).sox, null);
  }
  assert.equal(buildNextKoreaOpenWatch(friday, new Date("2026-12-08T07:00:00+09:00"), true, raw).sox, null);
  assert.equal(buildNextKoreaOpenWatch(friday, weekendNow, true, "").sox, null);
  assert.equal(buildNextKoreaOpenWatch(friday, weekendNow, true, "{").sox, null);
});

test("turnover and institution comparisons require the same stored market scope and matching receipt times", (t) => {
  const { db, index, flow } = fixture(t);
  index(friday, "KOSPI", 0.4, { turnover: 70 });
  index(friday, "KOSDAQ", -1.2, { turnover: 50 });
  index(thursday, "KOSPI", 0.3, { turnover: 40 });
  index(thursday, "KOSDAQ", 0.4, { turnover: 30, fetchedAt: `${thursday}T20:01:00+09:00` });
  index("2026-12-02", "KOSPI", 0.3, { turnover: 80 });
  index("2026-12-02", "KOSDAQ", 0.4, { turnover: 90 });
  flow(friday, -200);
  flow(friday, 400, { investor: "기관", fetchedAt: `${friday}T20:01:00+09:00` });
  flow(friday, 500, { investor: "기관", market: "KOSDAQ" });
  flow(friday, 600, { investor: "기관", unit: "백만원" });
  const market = buildMarketAtGlanceFromDatabase(db, friday, weekendNow);
  assert.deepEqual(market.indexComparison, { direction: "mixed", gapPp: 0.8, widerMarket: "코스닥" });
  assert.equal(market.turnoverChangePercent, null);
  assert.equal(market.institutionFlow, null);
});

test("BLS release is available only after an official archived release and verified in the next-open window", () => {
  const verified = {
    sourceUrl: "https://www.bls.gov/news.release/archives/empsit_12042026.pdf",
    referenceMonth: "2026-11", payrollChange: -6000, unemploymentRate: 4,
    publishedAt: "2026-12-04T08:30:00-05:00", verifiedAt: "2026-12-05T10:00:00+09:00",
  };
  const raw = JSON.stringify(verified);
  const watch = buildNextKoreaOpenWatch(friday, weekendNow, true, "", raw);
  assert.equal(watch.nextDate, monday);
  assert.deepEqual(watch.jobs?.publishedKst, { date: friday, time: "22:30:00" });
  assert.equal(watch.jobs?.payrollChange, -6000);
  assert.equal(watch.jobs?.unemploymentRate, 4);
  assert.equal(watch.sox, null);
  assert.equal(buildNextKoreaOpenWatch(friday, weekendNow, false, "", raw).jobs, null);
  assert.equal(buildNextKoreaOpenWatch(friday, new Date("2026-12-04T22:29:59+09:00"), true, "", raw).jobs, null);
  assert.equal(buildNextKoreaOpenWatch(friday, new Date("2026-12-07T09:00:00+09:00"), true, "", raw).jobs, null);
  for (const patch of [
    { sourceUrl: "https://www.bls.gov/news.release/empsit.nr0.htm" },
    { sourceUrl: "https://www.bls.gov/news.release/archives/empsit_12032026.pdf" },
    { publishedAt: "2026-12-04T15:29:59+09:00" },
    { publishedAt: "2026-12-04T08:31:00-05:00" },
    { verifiedAt: "2026-12-04T22:25:00+09:00" },
    { unemploymentRate: null }, { payrollChange: -6000.5 }, { referenceMonth: "2026-12" },
  ]) {
    assert.equal(buildNextKoreaOpenWatch(friday, weekendNow, true, "", JSON.stringify({ ...verified, ...patch })).jobs, null);
  }
  assert.equal(buildNextKoreaOpenWatch(friday, weekendNow, true, "", "").jobs, null);
});

test("named semiconductor watch is confined to the configured loopback dates", () => {
  const stocks = ["삼성전자", "SK하이닉스"];
  const config = { observedDate: friday, nextDate: monday, stocks };
  const raw = JSON.stringify(config);
  const host = new Headers({ host: "127.0.0.1:43223" });
  assert.deepEqual(readLocalSemiconductorWatch(raw, host, friday, monday), stocks);
  assert.equal(readLocalSemiconductorWatch(raw, host, thursday, monday), null);
  assert.equal(readLocalSemiconductorWatch(raw, host, friday, "2026-12-08"), null);
  assert.equal(readLocalSemiconductorWatch(raw, new Headers({ host: "public.example.invalid" }), friday, monday), null);
  assert.equal(readLocalSemiconductorWatch(raw, new Headers({
    host: "127.0.0.1:43223", "x-forwarded-host": "public.example.invalid",
  }), friday, monday), null);
  assert.equal(readLocalSemiconductorWatch("{", host, friday, monday), null);
  assert.equal(readLocalSemiconductorWatch(JSON.stringify({ ...config, stocks: ["<bad>", stocks[1]] }), host, friday, monday), null);
});

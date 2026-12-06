import assert from "node:assert/strict";
import test from "node:test";
import { buildOvernightIssues } from "../src/server/overnight-issues.ts";

const friday = "2026-12-04";
const saturday = "2026-12-05";
const jobs = {
  sourceUrl: "https://www.bls.gov/news.release/archives/empsit_12042026.pdf",
  referenceMonth: "2026-11", payrollChange: -6000, unemploymentRate: 4,
  publishedAt: "2026-12-04T08:30:00-05:00", verifiedAt: "2026-12-04T22:35:00+09:00",
};
const filing = {
  sourceUrl: "https://www.sec.gov/Archives/edgar/data/1045810/000104581026000095/0001045810-26-000095-index.htm",
  documentUrl: "https://www.sec.gov/Archives/edgar/data/1045810/000104581026000095/q3fy27nt10-q.htm",
  form: "NT 10-Q", company: "엔비디아", materialWeaknessDisclosed: true, watchStocks: "삼성전자·SK하이닉스",
  acceptedAt: "2026-12-04T16:45:13-05:00", regularCloseAt: "2026-12-04T16:00:00-05:00",
  verifiedAt: "2026-12-05T07:00:00+09:00",
};
const weekend = new Date("2026-12-05T12:00:00+09:00");

function roundup(date = friday, now = weekend, releases = [filing], releaseJobs = JSON.stringify(jobs)) {
  return buildOvernightIssues(date, now, releaseJobs, JSON.stringify(releases));
}

test("observation uses the same Friday-close to Monday-open window on Friday and Saturday", () => {
  const byFriday = roundup();
  assert.deepEqual(byFriday, roundup(saturday));
  assert.deepEqual(byFriday.window, {
    closeAt: "2026-12-04T06:30:00.000Z",
    openAt: "2026-12-07T00:00:00.000Z",
    asOf: "2026-12-05T03:00:00.000Z",
  });
  assert.deepEqual(byFriday.items.map(row => [row.kind, row.publishedAt]), [
    ["jobs", "2026-12-04T13:30:00.000Z"],
    ["filing", "2026-12-04T21:45:13.000Z"],
  ]);
  assert.equal(byFriday.items[1].documentUrl, filing.documentUrl);
});

test("earlier, unpublished, unreviewed and post-open information cannot enter the overnight window", () => {
  assert.equal(roundup("2026-12-03").items.length, 0);
  assert.equal(roundup(friday, new Date("2026-12-04T15:30:00+09:00")).items.length, 0);
  const nearFiling = roundup(friday, new Date("2026-12-05T06:45:12+09:00"));
  assert.deepEqual(nearFiling.items.map(row => row.kind), ["jobs"]);
  assert.deepEqual(roundup(friday, new Date("2026-12-05T06:49:00+09:00")).items.map(row => row.kind), ["jobs"]);
  const after = new Date("2026-12-09T11:00:00+09:00");
  const historical = roundup(friday, after);
  assert.equal(historical.window.asOf, historical.window.openAt);
  assert.equal(historical.items.length, 2);
  assert.deepEqual(historical, roundup(saturday, new Date("2026-12-08T10:30:00+09:00")));
  assert.equal(roundup(friday, after, [{ ...filing, verifiedAt: "2026-12-07T09:00:00+09:00" }], "").items.length, 0);
  assert.equal(roundup(friday, after, [{ ...filing,
    acceptedAt: "2026-12-06T19:00:00-05:00", regularCloseAt: "2026-12-06T16:00:00-05:00",
    verifiedAt: "2026-12-07T09:02:00+09:00",
  }], "").items.length, 0);
});

test("duplicate accessions, malformed links, and unconfirmed regular-close evidence are excluded", () => {
  for (const records of [
    [filing, { ...filing, company: "다른 이름" }],
    [{ ...filing, sourceUrl: filing.sourceUrl + "?unexpected=1" }],
    [{ ...filing, documentUrl: filing.documentUrl.replace("000104581026000095", "000104581026000096") }],
    [{ ...filing, documentUrl: "https://www.sec.gov.evil.example/filing.htm" }],
    [{ ...filing, sourceUrl: "https://www.sec.gov@evil.example/filing-index.htm" }],
    [{ ...filing, acceptedAt: "2026-12-04T16:45:13" }],
    [{ ...filing, regularCloseAt: "2026-12-04T16:45:13-05:00" }],
    [{ ...filing, materialWeaknessDisclosed: false }],
    [{ ...filing, form: "10-Q" }],
  ]) {
    assert.deepEqual(roundup(friday, weekend, records).items.map(row => row.kind), ["jobs"]);
  }
  assert.equal(buildOvernightIssues(friday, weekend, "{", "{").items.length, 0);
  assert.equal(buildOvernightIssues(friday, weekend, "", "[]").items.length, 0);
});

test("holidays use the existing prior session and unknown/future dates fail closed", () => {
  const holiday = buildOvernightIssues("2026-12-25", new Date("2026-12-26T10:00:00+09:00"), "", "");
  assert.equal(holiday.window.closeAt, "2026-12-24T06:30:00.000Z");
  assert.equal(holiday.window.openAt, "2026-12-28T00:00:00.000Z");
  assert.equal(holiday.items.length, 0);
  assert.equal(roundup("2026-12-07").window, null);
  assert.equal(buildOvernightIssues("2032-01-01", new Date("2032-01-02T10:00:00+09:00"), "", "").window, null);
});

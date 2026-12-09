import assert from "node:assert/strict";
import { readMainSectorBrief } from "../src/domain/main-sector-brief.ts";
import test from "node:test";

const date = "2026-12-09";
const sector = (sector_name, report_count, stock_count, extra = {}) => ({
  business_date: date, sector_name, report_count, stock_count,
  snapshot_date: "2026-12-08", mapping_source: "dated_snapshot", ...extra,
});
test("Main ranks three named industries by reports then distinct stocks; unknown stays unranked", () => {
  const view = readMainSectorBrief({ business_date: date, report_count: 30, sectors: [
    sector("전기장비", 3, 2), sector("N/A", 15, 9), sector("반도체", 5, 3),
    sector("소프트웨어", 3, 3), sector("금융", 1, 1),
  ] }, date);
  assert.deepEqual(view.rows.map(x => [x.name, x.reports, x.stocks]), [["반도체",5,3],["소프트웨어",3,3],["전기장비",3,2]]);
  assert.deepEqual(view.unknown, {reports:15,stocks:9});
  assert.equal(view.totalReports, 30);
});
test("Main rejects wrong-date and future classifications; latest fallback stays explicit", () => {
  const rows = [
    sector("미래", 9, 3, {snapshot_date:"2026-12-10"}),
    sector("다른 날짜", 9, 3, {business_date:"2026-12-08"}),
    sector("유효", 1, 1, {snapshot_date:null,mapping_source:"latest_mapping_fallback"}),
  ];
  const view = readMainSectorBrief({business_date:date,report_count:3,sectors:rows},date);
  assert.deepEqual(view.rows, [{name:"유효",reports:1,stocks:1,mapping:"latest",snapshotDate:null}]);
  assert.equal(view.unknown, null);
  assert.equal(readMainSectorBrief({business_date:"2026-12-08",report_count:3,sectors:rows},date), null);
});
test("Main distinguishes unavailable, no reports and no mapped sector", () => {
  assert.equal(readMainSectorBrief(null,date),null);
  assert.equal(readMainSectorBrief({business_date:date,report_count:0,sectors:[]},date).status,"no-reports");
  assert.equal(readMainSectorBrief({business_date:date,report_count:3,sectors:[]},date).status,"no-mapped-sector");
});

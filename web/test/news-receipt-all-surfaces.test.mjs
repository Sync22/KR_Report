
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join,resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { buildCandidateEvidenceSnapshotFromDatabase } from "../src/server/candidate-evidence.ts";
import { buildNewsObservationSummaryFromDatabase } from "../src/server/daily-news-observation.ts";
import { buildStockDetailSnapshotFromDatabase } from "../src/server/stock-detail.ts";
test("persisted dated news receipt coverage survives all three display surfaces",()=>{
 const root=mkdtempSync(join(tmpdir(),"news-synthetic-coverage-"));
 try {
  const p=spawnSync("python",["-c",String.raw`from pathlib import Path
import sys
from stock_monitor.config import RuntimeConfig
from stock_monitor.db.repository import StockMonitorRepository
c=RuntimeConfig.from_env(root_dir=Path(sys.argv[1]))
c.ensure_runtime_dirs()
StockMonitorRepository(c.db_path,timezone=c.timezone).initialize()
`,root],{encoding:"utf8",env:{...process.env,PYTHONPATH:resolve(process.cwd(),"../src"),PYTHONIOENCODING:"utf-8"}});
  assert.equal(p.status,0,p.stderr);
  const db=new DatabaseSync(join(root,"data","stock_monitor.db"));
  try {
   const raw=JSON.parse(readFileSync(new URL("./fixtures/qa-news-receipts.json",import.meta.url),"utf8"));
   const rows=raw.filter(x=>x.matched_count===0);
   rows.push({run_id:"fixture-unverified",target_date:"2026-12-24",stock_code:"005930",source_mode:"fixture",parsed_count:40,matched_count:0,created_at:"2026-12-24T10:00:00+09:00",receipt:null});
   for(const [i,x] of rows.entries()){
    db.prepare("INSERT INTO daily_stock_summaries (business_date,stock_name,stock_code,mention_count,broker_display,target_price_min,target_price_max,dominant_opinion,generated_at) VALUES (?,?,?,?,?,?,?,?,?)").run(x.target_date,x.stock_code,x.stock_code,10-i,"fixture",100,100,"BUY",x.target_date+"T09:00:00+09:00");
    db.prepare("INSERT INTO news_intelligence_runs (run_id,target_date,stock_name,stock_code,aliases_json,source_mode,page_limit,full_day_complete,live_fetch,parsed_count,deduped_count,matched_count,operator_summary_snapshot,warnings_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(x.run_id,x.target_date,x.stock_code,x.stock_code,"[]",x.source_mode,5,0,1,x.parsed_count,x.parsed_count,0,"",JSON.stringify(x.receipt?["source_receipt_v1:"+JSON.stringify(x.receipt)]:[]),x.created_at);
   }
   for(const date of [...new Set(rows.map(r=>r.target_date))]){
     const snap=buildCandidateEvidenceSnapshotFromDatabase(db,date,8,new Date("2026-12-31T01:00:00+09:00"));
     const cohort=rows.filter(x=>x.target_date===date);
     assert.deepEqual(snap.rows.map(x=>x.stock_code),cohort.map(x=>x.stock_code));
     for(const x of cohort){
       const expected=!x.receipt?"unverified":x.receipt.archived_source_count<x.receipt.expected_source_count?"partial":"no_match";
       const daily=buildNewsObservationSummaryFromDatabase(db,date,{stockCodes:[x.stock_code]}).items[0];
       const candidate=snap.rows.find(y=>y.stock_code===x.stock_code).news_observation_badge;
       const detail=buildStockDetailSnapshotFromDatabase(db,date,x.stock_code).news_observation_detail;
       assert.equal(daily.latest_collection_status,expected,x.stock_code+" daily");
       assert.equal(candidate.latest_collection_status,expected,x.stock_code+" candidate");
       assert.equal(candidate.display_label,daily.label??daily.display_label);
       assert.equal(detail.display_label,candidate.display_label,x.stock_code+" detail");
       assert.equal(candidate.direct_count,0);
       assert.equal(detail.direct_count,0);
     }
   }

   // Synthetic identity mismatch negatives using a synthetic, exact-date complete
   // receipt body; the receipt cannot establish another stock's absence.
   const complete=raw.find(x=>x.target_date==="2026-12-30"&&x.matched_count===0&&x.receipt.archived_source_count===x.receipt.expected_source_count);
   assert.ok(complete);
   for(const [symbol,receiptSymbol] of [["777777","900001"],["777778",null]]){
     db.prepare("INSERT INTO daily_stock_summaries (business_date,stock_name,stock_code,mention_count,broker_display,target_price_min,target_price_max,dominant_opinion,generated_at) VALUES (?,?,?,?,?,?,?,?,?)").run(complete.target_date,symbol,symbol,1,"fixture",100,100,"BUY",complete.target_date+"T09:00:00+09:00");
     db.prepare("INSERT INTO news_intelligence_runs (run_id,target_date,stock_name,stock_code,aliases_json,source_mode,page_limit,full_day_complete,live_fetch,parsed_count,deduped_count,matched_count,operator_summary_snapshot,warnings_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run("synthetic-identity-"+symbol,complete.target_date,symbol,receiptSymbol,"[]","fixture",5,0,0,complete.parsed_count,complete.parsed_count,0,"",JSON.stringify(["source_receipt_v1:"+JSON.stringify(complete.receipt)]),complete.created_at);
   }
   const mismatch=buildCandidateEvidenceSnapshotFromDatabase(db,"2026-12-30",8,new Date("2026-12-31T01:00:00+09:00"));
   const expected={};
   for(const symbol of ["777777","777778"]){
     const badge=mismatch.rows.find(x=>x.stock_code===symbol).news_observation_badge;
     const detail=buildStockDetailSnapshotFromDatabase(db,"2026-12-30",symbol).news_observation_detail;
     assert.equal(badge.latest_collection_status,"unverified",symbol+" candidate identity mismatch");
     assert.equal(detail.display_label,badge.display_label,symbol+" detail identity mismatch");
     assert.equal(badge.direct_count,0);
     assert.equal(detail.direct_count,0);
     expected[symbol]=[badge.latest_collection_status,badge.display_label,detail.display_label];
   }
   const parity=spawnSync("python",["-c",String.raw`
from pathlib import Path
from datetime import date
import sys,json
from stock_monitor.config import RuntimeConfig
from stock_monitor.db.repository import StockMonitorRepository
from stock_monitor.cli import _web_view_candidate_news_badges_by_code,_web_view_stock_news_observation_detail
c=RuntimeConfig.from_env(root_dir=Path(sys.argv[1]))
r=StockMonitorRepository(c.db_path,timezone=c.timezone)
d=date(2026,12,30); symbols=["777777","777778"]
with r.read_session():
 b=_web_view_candidate_news_badges_by_code(r,business_date=d,stock_codes=symbols,stock_names_by_code={s:s for s in symbols})
 print(json.dumps({s:[b[s]["latest_collection_status"],b[s]["display_label"],_web_view_stock_news_observation_detail(r,business_date=d,stock_code=s,stock_name=s)["display_label"]] for s in symbols},ensure_ascii=False))
`,root],{encoding:"utf8",env:{...process.env,PYTHONPATH:resolve(process.cwd(),"../src"),PYTHONIOENCODING:"utf-8"}});
   assert.equal(parity.status,0,parity.stderr);
   assert.deepEqual(JSON.parse(parity.stdout),expected);
  } finally {db.close();}
 } finally {rmSync(root,{recursive:true,force:true});}
});

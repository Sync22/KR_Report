import "server-only";
import {readFileSync,realpathSync} from "node:fs";
import {resolve} from "node:path";
import {createHash} from "node:crypto";
import {isBusinessDate} from "../domain/daily.ts";
import {isV2LocalReplay} from "./v2-chart-replay.ts";
type Row={target:string;as_of:string;reports:number;report_codes:number;summaries:number;summary_codes:number;news_runs:number;news_evidence:number;news_unique_stock_url:number;report_codes_without_summary:number;late_recorded:number};
type Evidence={engine:string;version:string;events:number;checkpoints:number;repetitions:number;rows:Row[];dates:string[]};
const count=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0;
export function readCspEvidence(date:string,host:string|null,forwarded:string|null):Evidence|null{
 if(!isBusinessDate(date)||!isV2LocalReplay(host,forwarded))return null;
 try{
 const root=resolve(process.cwd(),"../data/v2-evidence");
 let bytes:Buffer,manifest;
 const day=resolve(root,"daily",date);
 try{
  const mf=resolve(day,"manifest.json");
  if(realpathSync(day)!==day||realpathSync(mf)!==mf)return null;
  manifest=JSON.parse(readFileSync(mf,"utf8"));
  if(typeof manifest.summary_sha256!=="string"||!/^[a-f0-9]{64}$/.test(manifest.summary_sha256)||manifest.summary_file!=="summary."+manifest.summary_sha256+".json")return null;
  const file=resolve(day,manifest.summary_file);if(realpathSync(file)!==file)return null;
  bytes=readFileSync(file);if(bytes.length>500_000)return null;
 }catch{
  bytes=readFileSync(resolve(root,"csp-replay-summary.json"));manifest=JSON.parse(readFileSync(resolve(root,"manifest.json"),"utf8"));
 }
 const data=JSON.parse(bytes.toString("utf8"));
 if(manifest.schema!==1||manifest.summary_sha256!==createHash("sha256").update(bytes).digest("hex")||manifest.source_sha256!==data.source_sha256||data.schema!==1||data.engine!=="Point72 CSP native offline simulation"||data.version!=="0.19.1"||data.formal!==false||data.fill_eligible!==false||data.db_writes!==0||data.provider_calls!==0||!count(data.events)||!count(data.distinct_checkpoints)||!count(data.graph_repetitions)||!Array.isArray(data.rows)||data.rows.length!==data.target_checkpoint_rows||!Array.isArray(data.result_hashes)||data.result_hashes.length!==data.graph_repetitions||new Set(data.result_hashes).size!==1)return null;
 const rows:Row[]=data.rows;
 if(rows.some(r=>!isBusinessDate(r.target)||!Number.isFinite(Date.parse(r.as_of))||![r.reports,r.report_codes,r.summaries,r.summary_codes,r.news_runs,r.news_evidence,r.news_unique_stock_url,r.report_codes_without_summary,r.late_recorded].every(count)))return null;
 return {engine:data.engine,version:data.version,events:data.events,checkpoints:data.distinct_checkpoints,repetitions:data.graph_repetitions,rows:rows.filter(r=>r.target===date),dates:[...new Set(rows.map(r=>r.target))]};
 }catch{return null}
}

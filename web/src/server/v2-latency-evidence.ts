import "server-only";
import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import {createHash} from "node:crypto";
import {isBusinessDate} from "../domain/daily.ts";
import {isV2LocalReplay} from "./v2-chart-replay.ts";
function expectedPin(root:string,name:string):string|null{
 try{const m=JSON.parse(readFileSync(resolve(root,"latency-manifest.json"),"utf8"));const p=m.files?.[name];return m.schema===1&&typeof p==="string"&&/^[a-f0-9]{64}$/.test(p)?p:null;}catch{return null;}
}
type Timing={n:number;p50:number;p95:number;max:number;min:number};
type Lane={expected_keys:number;observed_keys:number;timely_e45:number;timely_expected_pct:number;timely_observed_pct:number;missing_keys:number;lag_ms:Timing;request_duration_ms?:Timing;first_delivery_request_after_bar_end_ms?:Timing;usable_for_fill?:boolean;manifest_sessions?:string[]};
type DateEvidence={date:string;naver_raw:Lane;naver_confirmed:Lane;toss_observation:Lane;naver_revision:{first_raw_ohlcv_equal_confirmed:number;confirmed_rows:number;first_raw_ohlcv_equal_confirmed_pct:number};observation_receipts:{last_state:string;n:number;fill_eligible_true:number;formal_ab_eligible_true:number};ab_receipts:{phase:string;state:string;checked_at:string}[];supervisor:{state:string;reason:string}};
type Research={stored_hypothetical_fills:number;exact_quote_tick_matches:number;causal_quote_intent_checks_pass:number;signal_bar_present:number;signal_bar_not_recorded:number;formal_fills_recorded:number;formal_qualifying_quote_signatures_reverified:number};
type Ws={stored_quote_ticks?:number;phase_counts?:{unknown:number};persisted_raw_per_symbol_quote_envelopes?:number;source_to_receive_p95_ms?:number;mailbox_to_observed_p95_ms?:number;rolling_timing_sample_count?:number;mailbox_failures?:number;mailbox_writes?:number;socket_close_code?:number;verified_new_quote_count?:number|null};
type ExactAudit={dispatchP95:number;dispatchMax:number;lateAlreadyHttp200:number;missingAlreadyHttp200:number;missingNoRequest:number;rankP95:number;noRankP95:number};
export type LatencyEvidence={audit:ExactAudit|null;selected:DateEvidence;dates:DateEvidence[];ws:Ws;research:Research|null;formalEarliestMs:number;formalAbsoluteEarliestMs:number};
const whole=(x:unknown):x is number=>typeof x==="number"&&Number.isSafeInteger(x)&&x>=0;
function timing(x:Timing,n:number){return x&&[x.n,x.min,x.p50,x.p95,x.max].every(whole)&&x.n===n&&x.min<=x.p50&&x.p50<=x.p95&&x.p95<=x.max;}
function lane(x:Lane,expected:number){return x&&[x.expected_keys,x.observed_keys,x.timely_e45,x.missing_keys].every(whole)&&x.expected_keys===expected&&x.observed_keys<=expected&&x.timely_e45<=x.observed_keys&&x.missing_keys===expected-x.observed_keys&&typeof x.timely_expected_pct==="number"&&Math.abs(x.timely_expected_pct-(x.timely_e45/expected*100))<=.006&&timing(x.lag_ms,x.observed_keys);}
function readExactAudit(root:string,selected:DateEvidence):ExactAudit|null{
 try{
  const bytes=readFileSync(resolve(root,"exact-request-audit.json"));
  if(bytes.length>100_000||createHash("sha256").update(bytes).digest("hex")!==expectedPin(root,"exact-request-audit.json"))return null;
  const j=JSON.parse(bytes.toString("utf8"));
  if(j.schema!=="kr-report-exact-request-audit-v1"||(typeof j.mode!=="string"||!j.mode.endsWith("_READ_ONLY_AGGREGATE"))||j.source_db_wal_unchanged!==true||j.provider_calls!==0||j.production_writes!==0)return null;
  const a=j.dates.find((v:{day:string})=>v.day===selected.date),o=a?.outcomes;
  if(!a||a.scope_expected!==selected.naver_raw.expected_keys||a.db_wal_unchanged!==true||!o)return null;
  const late=o.RAW_LATE_EXACT_HTTP200_RECEIVED_E45,missing=o.RAW_MISSING_EXACT_HTTP200_RECEIVED_E45,noRequest=o.RAW_MISSING_NO_EXACT_REQUEST??0;
  const timing=a.minute_dispatch_within_wall_minute_ms,rank=a.minute_first_request_ms_by_rank;
  if(o.RAW_TIMELY!==selected.naver_raw.timely_e45||late!==selected.naver_raw.observed_keys-selected.naver_raw.timely_e45||missing+noRequest!==selected.naver_raw.missing_keys||![late,missing,noRequest,timing.p95,timing.max,rank.with_rank_before_first_minute.p95,rank.without_rank_before_first_minute.p95].every(whole))return null;
  return {dispatchP95:timing.p95,dispatchMax:timing.max,lateAlreadyHttp200:late,missingAlreadyHttp200:missing,missingNoRequest:noRequest,rankP95:rank.with_rank_before_first_minute.p95,noRankP95:rank.without_rank_before_first_minute.p95};
 }catch{return null;}
}
export function readIntradayLatencyEvidence(date:string,root=resolve(process.cwd(),"../data/v2-evidence")):LatencyEvidence|null{
 try{
  if(!isBusinessDate(date))return null;
  const bytes=readFileSync(resolve(root,"intraday-latency-summary.json"));
  if(bytes.length>100_000||createHash("sha256").update(bytes).digest("hex")!==expectedPin(root,"intraday-latency-summary.json"))return null;
  const d=JSON.parse(bytes.toString("utf8")),defs=d.definitions;
  if(d.schema!=="kr-report-intraday-replay-summary-v1"||(typeof d.mode!=="string"||!d.mode.endsWith("_OFFLINE_SHADOW"))||d.formal!==false||d.fill_eligible!==false||d.provider_calls!==0||d.db_writes!==0||defs.e45_ms!==45000||!whole(defs.naver_scope.expected_keys)||defs.naver_scope.expected_keys===0||!whole(defs.toss_scope.expected_keys)||defs.toss_scope.expected_keys===0||defs.formal_settlement.nominal_earliest_ms!==100000||defs.formal_settlement.earliest_allowing_2s_clock_skew_ms!==98000)return null;
  const dates:DateEvidence[]=d.dates;
  if(!Array.isArray(dates)||dates.length<1||dates.length>31||dates.some(v=>!isBusinessDate(v.date))||dates.some(v=>!lane(v.naver_raw,defs.naver_scope.expected_keys)||!lane(v.naver_confirmed,defs.naver_scope.expected_keys)||!lane(v.toss_observation,defs.toss_scope.expected_keys)||v.naver_confirmed.timely_e45!==0||v.toss_observation.usable_for_fill!==false||v.observation_receipts.fill_eligible_true!==0||v.observation_receipts.formal_ab_eligible_true!==0||v.ab_receipts.length!==4||!timing(v.naver_raw.request_duration_ms!,v.naver_raw.observed_keys)||!timing(v.naver_raw.first_delivery_request_after_bar_end_ms!,v.naver_raw.observed_keys)))return null;
  const selected=dates.find(v=>v.date===date);if(!selected)return null;
  const suffix=String(Number(date.slice(-2)));
  const ws=d.ws_by_date?.[date]??d["ws_"+suffix];
  const research=d.research_by_date?.[date]??d["research_"+suffix]??null;
  if(!ws||research&&(research.formal_fills_recorded!==0||research.formal_qualifying_quote_signatures_reverified!==0))return null;
  return {audit:readExactAudit(root,selected),selected,dates,ws,research,formalEarliestMs:100000,formalAbsoluteEarliestMs:98000};
 }catch{return null;}
}
export function getIntradayLatencyEvidence(date:string,host:string|null,forwarded:string|null){return isV2LocalReplay(host,forwarded)?readIntradayLatencyEvidence(date):null;}
import { PUBLIC_OPERATOR_ARMED } from "./toss-recurring-kr-proof.ts";
import "server-only";
import { lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { hostname } from "node:os";
import { parseRanking } from "./toss-sectors.ts";
import { mainTossClient, type TossOperatorApproval } from "./toss-openapi.ts";
import { captureFailedSectorLane, captureSectorMarket, loadSectorCalendar, MARKET_CAPTURE_INTERVAL_MS, sectorSnapshotDirectory,
  sectorDurations, sectorRankingTypes, sectorIssue, type Market, type SectorSession, type SectorRun } from "./toss-sector-capture.ts";
import { persistKrCalendarReceipt } from "./toss-kr-calendar-receipt.ts";
export { sectorDurations, sectorRankingTypes };

const dates = {
  KR: new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }),
  US: new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }),
};

type Client = Parameters<typeof captureSectorMarket>[0] & {
  hasExistingToken(): Promise<boolean>;
  getSectorCalendar(market: Market, date: string): Promise<{ result: unknown; rateLimit: Record<string, string> }>;
};
type Outcome = "updated" | "partial" | "cached" | "no_session" | "closed" | "unauthorized" | "limited" | "calendar_error" | "failed" | "cycle_elapsed";

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function instant(raw: unknown) {
  if (typeof raw !== "string" || !/(Z|[+-]\d{2}:\d{2})$/.test(raw) || !Number.isFinite(Date.parse(raw))) {
    throw new Error("Invalid market calendar time");
  }
  return Date.parse(raw);
}

export function sectorSessions(market: Market, date: string, result: unknown): SectorSession[] {
  if (!record(result) || !record(result.today) || result.today.date !== date) throw new Error("Unexpected calendar date");
  const sessions: SectorSession[] = [];
  for (const day of [result.previousBusinessDay, result.today, result.nextBusinessDay]) {
    if (!record(day) || typeof day.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day.date)) throw new Error("Invalid market day");
    const hours = market === "KR" ? day.integrated : day;
    if (hours === null) continue;
    if (!record(hours)) throw new Error("Invalid market calendar");
    const keys = market === "KR" ? ["preMarket", "regularMarket", "afterMarket"] : ["dayMarket", "preMarket", "regularMarket", "afterMarket"];
    if (!keys.some(key => Object.hasOwn(hours, key))) throw new Error("Missing session fields");
    for (const key of keys) {
      const interval = hours[key];
      if (interval == null) continue;
      if (!record(interval)) throw new Error("Invalid market session");
      const start = instant(interval.startTime);
      const end = instant(interval.endTime);
      if (start >= end) throw new Error("Invalid market interval");
      sessions.push({ tradingDate: day.date, start, end });
    }
  }
  return sessions;
}


const expectedRankings = sectorDurations.length * sectorRankingTypes.length;
const manualCacheMs = 15 * 60_000;
type RankProof = { duration: typeof sectorDurations[number]; kind: typeof sectorRankingTypes[number];
  file: string | null; tradingDate: string | null; fetchedAt: string | null; rows: number; emptyConfirmed: boolean; newThisRun: boolean };
export type SectorReceipt = {
  market: Market; localDate: string; cycleStartedAt: string; checkedAt: string; startedAt: string;
  session: SectorSession | null; outcome: Outcome; state: string; expectedRankings: number;
  newRankings: number; emptyRankings?: number; rankings: RankProof[]; retryAfterAt: string | null;
  retryReason: string | null; rankingsState: string; issues: SectorRun["issues"];
  attempts: SectorRun["attempts"]; recoveredIssues: SectorRun["recoveredIssues"]; retryRounds: number;
  providerCalls: number;
  calendarReceiptState?: "SAVED" | "VERIFIED_EXISTING" | "CONFLICT" | "WRITE_FAILED";
  details: SectorRun["details"];
};
export type SectorRetryKey = { duration: string; kind: string };
export type SectorOwnerRetryResult = {
  outcome: "NEW_INPUT_SAVED" | "UNCHANGED" | "BLOCKED" | "FAILED";
  reason: string | null; market: Market; sourceCycleStartedAt: string; ownerCycleStartedAt: string;
  startedAt: string; finishedAt: string; providerCalls: number;
  output: Array<{ relativePath: string; sha256: string; fetchedAt: string; rows: number; duration: string; kind: string }>;
};
type Options = { dir?: string; stateDir?: string; now?: () => number; calendarReceiptDir?: string };
const iso = (at: number) => new Date(at).toISOString();
const validDay = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value+"T00:00:00Z")) && iso(Date.parse(value+"T00:00:00Z")).slice(0,10) === value;
const cycleOf = (now: number) => Math.floor(now / MARKET_CAPTURE_INTERVAL_MS) * MARKET_CAPTURE_INTERVAL_MS;

function issueFile(market: Market, issue: SectorRun["issues"][number]): string | null {
  if (issue.stage === "catalog") return "catalog.json";
  if (issue.stage === "ranking" && issue.duration && issue.rankingType) return `${market}-${issue.duration}-${issue.rankingType}.json`;
  if ((issue.stage === "detail" || issue.stage === "stocks" || issue.stage === "etfs") && issue.sectorId) {
    return `${market}-${issue.sectorId}-${issue.stage}.json`;
  }
  return null;
}

function retryable(issue: SectorRun["issues"][number]) {
  return issue.phase !== "deadline" && issue.phase !== "cooldown" &&
    (issue.httpStatus === null || issue.httpStatus === 408 || issue.httpStatus === 425 || issue.httpStatus >= 500);
}

type PersistedCooldown = { until: number; reason: "unauthorized" | "limited" | "calendar_error" | "failed"; issues: SectorRun["issues"] };
type CooldownFile = { schema: 1; markets: Partial<Record<Market, PersistedCooldown>> };
const cooldownFilename = "sector-cooldowns.json";

function readCooldowns(stateDir: string): { values: Map<Market, PersistedCooldown>; invalid: boolean } {
  const values = new Map<Market, PersistedCooldown>();
  const path = resolve(stateDir,cooldownFilename);
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 65_536) return { values, invalid:true };
    const value: unknown = JSON.parse(readFileSync(path,"utf8"));
    if (!record(value) || value.schema !== 1 || !record(value.markets)) return { values, invalid:true };
    for (const market of ["KR","US"] as const) {
      const row = value.markets[market];
      if (row === undefined) continue;
      if (!record(row) || typeof row.until !== "number" || !Number.isFinite(row.until) ||
          !(["unauthorized","limited","calendar_error","failed"].includes(String(row.reason))) || !Array.isArray(row.issues) ||
          row.issues.length > 32 || row.issues.some(issue=>!record(issue))) return { values, invalid:true };
      values.set(market,{until:row.until,reason:row.reason as PersistedCooldown["reason"],issues:row.issues as SectorRun["issues"]});
    }
    if (Object.keys(value.markets).some(key=>key!=="KR"&&key!=="US")) return { values:new Map(), invalid:true };
    return {values,invalid:false};
  } catch (error) {
    if (record(error) && error.code === "ENOENT") return {values,invalid:false};
    return {values,invalid:true};
  }
}

function writeCooldowns(stateDir: string, values: ReadonlyMap<Market, PersistedCooldown>) {
  const path = resolve(stateDir,cooldownFilename);
  const temporary = path+"."+process.pid+"."+randomUUID()+".tmp";
  mkdirSync(stateDir,{recursive:true});
  const markets: CooldownFile["markets"] = {};
  for (const [market,row] of values) markets[market]=row;
  try {
    writeFileSync(temporary,JSON.stringify({schema:1,markets} satisfies CooldownFile)+"\n",{encoding:"utf8",flag:"wx"});
    renameSync(temporary,path);
  } finally { try { unlinkSync(temporary); } catch { /* renamed */ } }
}

function proofs(dir: string, market: Market, session: SectorSession | undefined, cycle: number, started: number, checked: number,
  written: ReadonlyMap<string,number>): RankProof[] {
  return sectorDurations.flatMap(duration => sectorRankingTypes.map(kind => {
    const name = market+"-"+duration+"-"+kind+".json";
    const empty = { duration, kind, file:null, tradingDate:null, fetchedAt:null, rows:0, emptyConfirmed:false, newThisRun:false };
    if (!session || !validDay(session.tradingDate)) return empty;
    const included = join("history",market,session.tradingDate,iso(cycle).replace(/:/g,"-"),name);
    try {
      const metadata = statSync(resolve(dir,included));
      if (!metadata.isFile() || metadata.size > 1_048_576) return empty;
      const raw: unknown = JSON.parse(readFileSync(resolve(dir,included), "utf8"));
      if (!record(raw) || raw.tradingDate !== session.tradingDate || !record(raw.data) ||
          !Array.isArray(raw.data.rankings) || typeof raw.fetchedAt !== "string") return empty;
      const fetched = instant(raw.fetchedAt);
      if (fetched < session.start || fetched >= session.end || cycleOf(fetched) !== cycle || fetched > checked ||
          raw.data.rankings.length > 100) return empty;
      const ids = raw.data.rankings.map(row => parseRanking(row).sectorId);
      if (new Set(ids).size !== ids.length) return empty;
      return { duration, kind, file:included, tradingDate:session.tradingDate, fetchedAt:raw.fetchedAt,
        rows:raw.data.rankings.length, emptyConfirmed:raw.data.rankings.length===0, newThisRun:written.get(name) === fetched && fetched >= cycle && fetched < cycle + MARKET_CAPTURE_INTERVAL_MS };
    } catch { return empty; }
  }));
}

export function createSectorRefreshService(client: Client, options: Options = {}) {
  const clock = options.now ?? Date.now;
  const dir = options.dir ?? sectorSnapshotDirectory();
  const stateDir = options.stateDir ?? (process.env.STOCK_MONITOR_SECTOR_RECEIPT_DIR?.trim() ||
    resolve(dirname(dir),"."+basename(dir)+".sector-state"));
  type CalendarCache={date:string;sessions:SectorSession[];raw?:unknown;fetchedAt?:string;receiptState?:SectorReceipt["calendarReceiptState"]};
  const calendars = new Map<Market, CalendarCache>();
  const pending = new Map<Market, { cycle: number; task: Promise<SectorReceipt> }>();
  const clicks = new Map<Market, Promise<Outcome>>();
  const verified = new Map<Market, SectorReceipt>();
  const retryWrites=new Map<Market,Map<number,Map<string,number>>>();
  const retryProviderCalls=new Map<Market,Map<number,number>>();
  const savedCooldowns = readCooldowns(stateDir);
  const cooldown = savedCooldowns.values;
  let cooldownStateInvalid = savedCooldowns.invalid;
  function setCooldown(market:Market,reason:PersistedCooldown["reason"],until:number,issues:SectorRun["issues"]){
    const targets:Market[]=reason==="limited"?["KR","US"]:[market];
    for(const target of targets)cooldown.set(target,{until,reason,issues});
    writeCooldowns(stateDir,cooldown);
  }

  async function run(market: Market): Promise<SectorReceipt> {
    const started = clock(), cycle = cycleOf(started), deadline = cycle + MARKET_CAPTURE_INTERVAL_MS;
    const localDate = dates[market].format(new Date(started));
    let calendar = calendars.get(market);
    let session: SectorSession | undefined;
    let phase: "calendar" | "auth" | "worker" = "auth";
    const trace: SectorRun = { issues:[], attempts:[], recoveredIssues:[], retryRound:0, providerCalls:0, written:new Map(),
      details:{expected:0,saved:0,cached:0,emptyEtfs:0} };
    const carried=retryWrites.get(market)?.get(cycle);
    if (carried) {
      trace.written=new Map(carried);
      retryWrites.get(market)?.delete(cycle);
    }
    trace.providerCalls=retryProviderCalls.get(market)?.get(cycle)??0;
    retryProviderCalls.get(market)?.delete(cycle);

    let calendarReceiptState: SectorReceipt["calendarReceiptState"];
    function publishCalendar(){
      if(market!=="KR"||!options.calendarReceiptDir||calendar?.date!==localDate||calendar.raw===undefined||!calendar.fetchedAt)return;
      if(calendar.receiptState==="SAVED"||calendar.receiptState==="VERIFIED_EXISTING"||calendar.receiptState==="CONFLICT"){
        calendarReceiptState=calendar.receiptState;return;
      }
      try{calendar.receiptState=persistKrCalendarReceipt(options.calendarReceiptDir,localDate,calendar.fetchedAt,calendar.raw);}
      catch{calendar.receiptState="WRITE_FAILED";}
      calendarReceiptState=calendar.receiptState;
    }
    function receipt(outcome: Outcome): SectorReceipt {
      const now = clock();
      const rows = proofs(dir, market, session, cycle, started, now, trace.written);
      const count = rows.filter(item=>item.newThisRun).length;
      if (phase === "worker" && (outcome==="updated" || outcome==="cached" || outcome==="partial")) {
        for (const row of rows) {
          if (row.file || trace.issues.some(i=>i.duration===row.duration && i.rankingType===row.kind)) continue;
          trace.issues.push(sectorIssue({stage:"ranking",requestKind:"getSectorRankings",
            duration:row.duration,rankingType:row.kind},"verify",null,now));
        }
      }
      const complete = count === expectedRankings && now < deadline && !!session && now < session.end;
      const cached = count === 0 && rows.every(item => item.file !== null);
      const rankingsState = complete ? "VERIFIED_SAVED" : count ? "PARTIAL_NEW_SAVE" :
        cached ? "CACHED" : "SAVE_NOT_VERIFIED";
      if (outcome === "updated" && !complete) outcome = cached ? "cached" : count ? "partial" : "failed";
      if (outcome === "cached" && !cached) outcome = "failed";
      if (outcome === "partial" && !count && !cached) outcome = "failed";
      const mappedState = complete && outcome === "updated" ? "VERIFIED_SAVED" :
        complete ? "RANKINGS_SAVED_DETAIL_PARTIAL" : count ? "PARTIAL_NEW_SAVE" : ({
          updated:"SAVE_NOT_VERIFIED", partial:"PARTIAL_FAILURE", cached:"CACHED", no_session:"NO_SESSION", closed:"PROVIDER_CLOSED",
          unauthorized:"UNAUTHORIZED", limited:"RATE_LIMITED", calendar_error:"CALENDAR_ERROR", failed:"PROVIDER_FAILED",
          cycle_elapsed:"CYCLE_ELAPSED",
        } as const)[outcome];
      const state = cooldownStateInvalid ? "COOLDOWN_STATE_INVALID" : mappedState;
      const wait = cooldown.get(market);
      const blocked = wait && wait.until > now;
      const retryReason = cooldownStateInvalid ? "operator_repair_required" :
        blocked ? wait.reason === "unauthorized" ? "shared_owner_approval_required" :
        wait.reason === "limited" ? "provider_rate_limit" : "market_cooldown" :
        outcome === "no_session" ? "shared_session_required" :
        outcome === "cycle_elapsed" ? "cycle_elapsed" :
        trace.issues.length ? "retry_failed_steps_next_cycle" : count && !complete ? "new_cycle_required" : null;
      const receipt = { market, localDate, cycleStartedAt:iso(cycle), startedAt:iso(started), checkedAt:iso(now),
        session:session ?? null, outcome, state, expectedRankings, newRankings:count, emptyRankings:rows.filter(row=>row.file!==null&&row.emptyConfirmed).length, rankings:rows, rankingsState,
        details:trace.details, issues:trace.issues, attempts:trace.attempts, recoveredIssues:trace.recoveredIssues,
        retryRounds:trace.retryRound, providerCalls:trace.providerCalls, calendarReceiptState, retryReason,
        retryAfterAt:blocked ? iso(wait.until) : retryReason && session && session.end > deadline ? iso(deadline) : null };
      if (state === "VERIFIED_SAVED") verified.set(market,receipt);
      else if (state !== "CACHED") verified.delete(market);
      return receipt;
    }
    const choose = (at: number) => {
      if (calendar?.date !== localDate) return undefined;
      const matches = calendar.sessions.filter(item => item.start <= at && at < item.end);
      if (new Set(matches.map(item=>item.tradingDate)).size > 1) throw new Error("Ambiguous active trading date");
      return matches[0];
    };
    try {
      publishCalendar(); // Local persistence retry only, no provider request.
      if (cooldownStateInvalid) return receipt("failed");
      session = choose(started);
      const blocked = cooldown.get(market);
      if (blocked && blocked.until > started) {
        trace.issues.push(...blocked.issues);
        return receipt(blocked.reason);
      }
      if (blocked) {
        cooldown.delete(market);
        try { writeCooldowns(stateDir,cooldown); }
        catch { cooldownStateInvalid=true; return receipt("failed"); }
      }
      if (calendar?.date !== localDate) {
        if (!await client.hasExistingToken()) return receipt("no_session");
        phase="calendar";
        trace.providerCalls++;
        const result = await loadSectorCalendar(() => client.getSectorCalendar(market, localDate),client);
        calendar = { date:localDate, sessions:sectorSessions(market, localDate,result),
          ...(market==="KR"?{raw:result,fetchedAt:iso(clock())}:{}) };
        calendars.set(market,calendar);
        publishCalendar();
      }
      session = choose(clock());
      phase="auth";
      if (!await client.hasExistingToken()) return receipt("no_session");
      if (!session) return receipt("closed");
      phase="worker";
      await captureSectorMarket(client,market,dir,session,clock,deadline,trace);
      if (clock() >= session.end) return receipt("closed");
      if (clock() >= deadline) return receipt("cycle_elapsed");
      const firstFailures=[...trace.issues];
      if (firstFailures.some(retryable)) {
        phase="auth";
        if (!await client.hasExistingToken()) return receipt("no_session");
        if (clock() >= session.end) return receipt("closed");
        if (clock() >= deadline) return receipt("cycle_elapsed");
        phase="worker";
        trace.retryRound=1;
        trace.details={expected:0,saved:0,cached:0,emptyEtfs:0};
        const retried=await captureSectorMarket(client,market,dir,session,clock,deadline,trace);
        const newlyWritten=new Set(retried.updated);
        for (const issue of firstFailures) {
          const file=issueFile(market,issue);
          if (file && newlyWritten.has(file)) {
            trace.recoveredIssues.push(issue);
            const index=trace.issues.indexOf(issue);
            if (index>=0) trace.issues.splice(index,1);
          }
        }
      }
      if (clock() >= session.end) return receipt("closed");
      if (clock() >= deadline) return receipt("cycle_elapsed");
      return receipt(trace.issues.length ? "partial" : trace.written.size ? "updated" : "cached");
    } catch (error) {
      const status = record(error) ? error.statusCode : undefined;
      if (!trace.issues.length) {
        const issue=sectorIssue({ stage:phase,requestKind:
          phase === "calendar" ? "getSectorCalendar" : phase === "auth" ? "hasExistingToken" : "captureSectorMarket" },
          "request", error, clock());
        trace.issues.push(issue); trace.attempts.push({round:trace.retryRound,issue});
      }
      if (status !== 401 && status !== 403 && status !== 429) {
        if (session && clock() >= session.end) return receipt("closed");
        if (clock() >= deadline) return receipt("cycle_elapsed");
        if (phase !== "auth" && !await client.hasExistingToken()) return receipt("no_session");
      }
      const reason = status === 401 || status === 403 ? "unauthorized" : status === 429 ? "limited" :
        phase === "calendar" ? "calendar_error" : "failed";
      const seconds = Math.max(reason === "unauthorized" ? 900 : 60, trace.issues.at(-1)?.retryAfterSeconds ?? 0);
      try { setCooldown(market,reason,clock()+seconds*1000,trace.issues); }
      catch {
        cooldownStateInvalid=true;
        const issue=sectorIssue({stage:"worker",requestKind:"persistSectorCooldown"},"history",null,clock());
        trace.issues.push(issue); trace.attempts.push({round:trace.retryRound,issue});
        return receipt("failed");
      }
      return receipt(reason);
    }
  }

  async function retryFailedRankings(market: Market, source: SectorReceipt, unresolved: readonly SectorRetryKey[], ownerCycle: number): Promise<SectorOwnerRetryResult> {
    const started=clock();
    const base={market,sourceCycleStartedAt:source?.cycleStartedAt ?? "",ownerCycleStartedAt:iso(ownerCycle),startedAt:iso(started)};
    const finish=(outcome:SectorOwnerRetryResult["outcome"],reason:string|null,output:SectorOwnerRetryResult["output"],providerCalls:number):SectorOwnerRetryResult=>
      ({...base,outcome,reason,output,providerCalls,finishedAt:iso(clock())});
    const sourceCycle=typeof source?.cycleStartedAt==="string"?Date.parse(source.cycleStartedAt):NaN;
    if (!Number.isFinite(sourceCycle) || cycleOf(started)!==ownerCycle || ownerCycle!==sourceCycle+MARKET_CAPTURE_INTERVAL_MS ||
        started<ownerCycle || started>=ownerCycle+MARKET_CAPTURE_INTERVAL_MS) return finish("BLOCKED","OWNER_WINDOW_INVALID",[],0);
    const sourceChecked=typeof source?.checkedAt==="string"?Date.parse(source.checkedAt):NaN;
    if (source.market!==market || !source.session || source.expectedRankings!==expectedRankings ||
        source.localDate!==dates[market].format(new Date(sourceCycle)) ||
        !Number.isFinite(source.session.start) || !Number.isFinite(source.session.end) || !Number.isFinite(sourceChecked) || sourceChecked>started ||
        started<source.session.start || started>=source.session.end) return finish("BLOCKED","SOURCE_SCOPE_OR_SESSION_INVALID",[],0);
    if (cooldownStateInvalid) return finish("BLOCKED","COOLDOWN_STATE_INVALID",[],0);
    const blocked=cooldown.get(market);
    if (blocked && blocked.until>started) return finish("BLOCKED",blocked.reason==="unauthorized"?"SHARED_OWNER_APPROVAL_REQUIRED":"PROVIDER_RATE_LIMIT",[],0);
    if (source.outcome==="unauthorized" || source.outcome==="limited" || source.outcome==="no_session" ||
        source.issues.some(issue=>[401,403,429].includes(issue.httpStatus ?? 0))) return finish("BLOCKED","SOURCE_AUTH_OR_LIMIT_COOLDOWN",[],0);
    if (pending.has(market) || clicks.has(market)) return finish("BLOCKED","MARKET_LANE_BUSY",[],0);
    if (!Array.isArray(unresolved) || unresolved.length<1 || unresolved.length>expectedRankings) return finish("BLOCKED","UNRESOLVED_RANKING_SET_INVALID",[],0);
    const unique=new Set<string>();
    for (const item of unresolved) {
      if (!item || !sectorDurations.includes(item.duration as typeof sectorDurations[number]) ||
          !sectorRankingTypes.includes(item.kind as typeof sectorRankingTypes[number])) return finish("BLOCKED","UNRESOLVED_RANKING_KEY_INVALID",[],0);
      const key=item.duration+"/"+item.kind;
      if (unique.has(key)) return finish("BLOCKED","UNRESOLVED_RANKING_DUPLICATE",[],0);
      unique.add(key);
    }
    if (!await client.hasExistingToken()) return finish("BLOCKED","SHARED_SESSION_UNAVAILABLE",[],0);

    const trace:SectorRun={issues:[],attempts:[],recoveredIssues:[],retryRound:1,providerCalls:0,written:new Map(),
      details:{expected:0,saved:0,cached:0,emptyEtfs:0}};
    const output:SectorOwnerRetryResult["output"]=[];
    let blockedReason:string|null=null;
    for (const item of unresolved) {
      if (clock()>=ownerCycle+MARKET_CAPTURE_INTERVAL_MS || clock()>=source.session.end) { blockedReason="OWNER_WINDOW_CLOSED"; break; }
      const existing=proofs(dir,market,source.session,sourceCycle,sourceCycle,clock(),new Map())
        .find(row=>row.duration===item.duration && row.kind===item.kind);
      if (existing?.file) { blockedReason=blockedReason ?? "SOURCE_ALREADY_SAVED_NOT_NEW"; continue; }
      try {
        const result=await captureFailedSectorLane(client,market,{stage:"ranking",duration:item.duration as typeof sectorDurations[number],
          rankingType:item.kind as typeof sectorRankingTypes[number]},dir,source.session,clock,ownerCycle+MARKET_CAPTURE_INTERVAL_MS,trace);
        const name=`${market}-${item.duration}-${item.kind}.json`;
        if (!result.updated.includes(name)) { blockedReason=blockedReason ?? "NEW_SOURCE_NOT_SAVED"; continue; }
        const row=proofs(dir,market,source.session,ownerCycle,ownerCycle,clock(),trace.written)
          .find(proof=>proof.duration===item.duration && proof.kind===item.kind);
        if (!row?.file || !row.newThisRun || !row.fetchedAt) { blockedReason=blockedReason ?? "NEW_SOURCE_READBACK_FAILED"; continue; }
        const bytes=readFileSync(resolve(dir,row.file));
        output.push({relativePath:row.file,sha256:createHash("sha256").update(bytes).digest("hex"),fetchedAt:row.fetchedAt,
          rows:row.rows,duration:item.duration,kind:item.kind});
      } catch (error) {
        const status=record(error)?error.statusCode:undefined;
        const reason=status===401||status===403?"unauthorized":status===429?"limited":null;
        if (reason) {
          const issue=sectorIssue({stage:"ranking",requestKind:"getSectorRankings",duration:item.duration as typeof sectorDurations[number],
            rankingType:item.kind as typeof sectorRankingTypes[number]},"request",error,clock());
          const until=clock()+Math.max(reason==="unauthorized"?900:60,issue.retryAfterSeconds??0)*1000;
          try { setCooldown(market,reason,until,[issue]); } catch { cooldownStateInvalid=true; }
          blockedReason=reason==="unauthorized"?"SHARED_OWNER_APPROVAL_REQUIRED":"PROVIDER_RATE_LIMIT";
        } else blockedReason=blockedReason ?? "OWNER_LANE_FAILED";
        break;
      }
    }
    const savedByCycle=retryWrites.get(market) ?? new Map<number,Map<string,number>>();
    const written=savedByCycle.get(ownerCycle) ?? new Map<string,number>();
    for (const [file,at] of trace.written) written.set(file,at);
    if (written.size) { savedByCycle.set(ownerCycle,written); retryWrites.set(market,savedByCycle); }
    if(trace.providerCalls){
      const callsByCycle=retryProviderCalls.get(market)??new Map<number,number>();
      callsByCycle.set(ownerCycle,(callsByCycle.get(ownerCycle)??0)+trace.providerCalls);
      retryProviderCalls.set(market,callsByCycle);
    }
    if (output.length===unresolved.length) return finish("NEW_INPUT_SAVED",null,output,trace.providerCalls);
    if (!trace.providerCalls && !output.length) return finish("UNCHANGED",blockedReason ?? "SOURCE_ALREADY_SAVED_NOT_NEW",output,0);
    return finish(blockedReason?"FAILED":"NEW_INPUT_SAVED",blockedReason,output,trace.providerCalls);
  }

  function withReceipt(market: Market): Promise<SectorReceipt> {
    const cycle = cycleOf(clock());
    const existing = pending.get(market);
    if (existing?.cycle === cycle) return existing.task;
    const task = (existing ? existing.task.then(()=>run(market)) : run(market)).finally(()=>{
      if (pending.get(market)?.task === task) pending.delete(market);
    });
    pending.set(market,{cycle,task});
    return task;
  }
  function refresh(market: Market): Promise<Outcome> {
    const existing = clicks.get(market);
    if (existing) return existing;
    const prior = verified.get(market), now = clock();
    const reuse = prior?.session && !pending.has(market) && prior.session.start <= now && now < prior.session.end &&
      now >= Date.parse(prior.checkedAt) && now-Date.parse(prior.startedAt)<manualCacheMs &&
      prior.rankings.every(row=>{
        if (!row.file) return false;
        try {
          const current = readFileSync(join(dir,market+"-"+row.duration+"-"+row.kind+".json"));
          return current.equals(readFileSync(join(dir,row.file)));
        } catch { return false; }
      });
    const task = (reuse ? client.hasExistingToken().then(ok=>ok ? "cached" as const : "no_session" as const)
      : withReceipt(market).then(r=>r.outcome)).finally(()=>clicks.delete(market));
    clicks.set(market,task);
    return task;
  }
  return { withReceipt, refresh, retryFailedRankings };
}

export function createSectorRefresh(client: Client, dir?: string, stateDir?: string) {
  return createSectorRefreshService(client,{dir,stateDir}).refresh;
}

const serviceKey = Symbol.for("kr-report.sector-refresh-service");
const host = globalThis as typeof globalThis & { [serviceKey]?: ReturnType<typeof createSectorRefreshService> };
function productionSectorRefresh() {
  return host[serviceKey] ??= createSectorRefreshService(mainTossClient(),{
    stateDir:process.env.STOCK_MONITOR_SECTOR_RECEIPT_DIR?.trim() || undefined,
    calendarReceiptDir:resolve(process.cwd(),"../data/toss-calendar/KR"),
  });
}

/** Scheduled pathway: there is deliberately no callback that could request a grant. */
export function refreshSectorMarketWithReceipt(market: Market) {
  return productionSectorRefresh().withReceipt(market);
}

/** Natural worker retry for exact missing ranking keys; it cannot request a token. */
export function retrySectorRankingsWithReceipt(market: Market, source: SectorReceipt,
  unresolved: readonly SectorRetryKey[], ownerCycle: number) {
  return productionSectorRefresh().retryFailedRankings(market,source,unresolved,ownerCycle);
}

export async function refreshSectorMarket(market: Market, approval?: TossOperatorApproval) {
  if (!PUBLIC_OPERATOR_ARMED) return "no_session" as const;
  if (hostname().toUpperCase() !== "UNCONFIGURED_OPERATOR") return "no_session" as const;
  const client = mainTossClient();
  if (approval && !await client.ensureSectorOperatorSession(approval)) return "no_session" as const;
  const outcome = await productionSectorRefresh().refresh(market);
  return outcome === "cycle_elapsed" ? "failed" as const : outcome;
}

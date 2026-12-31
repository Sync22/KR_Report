import { PUBLIC_OPERATOR_ARMED } from "./toss-recurring-kr-proof.ts";
import "server-only";

import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { mainTossClient } from "./toss-openapi.ts";
import { createFinalOwnerTick } from "./toss-final-owner.ts";
import { collectFinalClose, type FinalPacket, type FinalReceiptEvent } from "./toss-final-collect.ts";
import { FinalReceiptError, loadFinalReceiptResume, persistFinalReceipt, type FinalReceiptResume } from "./toss-final-receipts.ts";

const intervalMs = 30_000;
const retryMs = 5 * 60_000;
const maxAttempts = 3;
const maxPacketBytes = 8 * 1024 * 1024;
const maxOutputBytes = 1 * 1024 * 1024;
const lockStaleMs = 30_000;
const runtimeKey = Symbol.for("kr-report.final-close.runtime");
const running = globalThis as typeof globalThis & { [runtimeKey]?: ReturnType<typeof setInterval> };
const responseKey = /^(calendar|ranking|metadata|indices|candles:(KOSPI|KOSDAQ)|flow:(KOSPI|KOSDAQ)|universe:(KOSPI|KOSDAQ|KR_ETC)|price:[0-9A-Z]{6}|investor:[0-9A-Z]{6})$/;
const privateKeys = new Set(["accesstoken", "authorization", "bearer", "clientsecret", "apikey",
  "headers", "secret", "token", "credentials", "password"]);
const rosterDigest = /^[A-F0-9]{64}$/;
const holdCode = /^[A-Z][A-Z0-9_:-]{1,95}$/;
const timestampWithOffset = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

type Plan = {
  state: "READY" | "HOLIDAY" | "PAUSED" | "ALREADY_SAVED" | "PREVIOUS_PARTIAL" |
    "UNSUPPORTED_CALENDAR" | "OUTSIDE_WINDOW" | "FAILED" | "NO_COHORT";
  formalProof?: boolean;
  holdReason?: string;
  holdReasons?: string[];
  rosterSha256?: string;
  symbols?: string[];
  canonicalStored?: boolean;
  packet?: string;
  packetSha256?: string;
  coverage?: Record<string, unknown>;
  reason?: string;
};
type Save = {
  state: "COMPLETED" | "PARTIAL" | "PREVIOUS_PARTIAL" | "EMPTY" | "FAILED" | "HOLD" |
    "ALREADY_SAVED" | "PAUSED" | "OUTSIDE_WINDOW" | "COHORT_CHANGED";
  canonicalStored?: boolean;
  coverage?: Record<string, unknown>;
  reason?: string;
};
type CollectContext = {
  runAttempt: number;
  rosterSha256: string | null;
  resume: FinalReceiptResume | null;
  onReceipt: (event: FinalReceiptEvent) => void | Promise<void>;
};
type Status = {
  schema: 1;
  date: string;
  checkedAt: string;
  state: string;
  attempts: number;
  saveAttempts?: number;
  saveRecheckAttempts?: number;
  savePlanRecheckAttempts?: number;
  retryAt?: string;
  packet?: string;
  packetSha256?: string;
  formalProof?: boolean;
  rosterSha256?: string;
  holdReason?: string;
  collectionState?: string;
  canonicalStored?: boolean;
  terminal?: boolean;
  coverage?: Record<string, unknown>;
  reason?: string;
};
type RunnerOptions = {
  directory: string;
  now?: () => number;
  plan: (date: string) => Promise<Plan>;
  collect: (date: string, symbols: string[], now: () => number, context: CollectContext) => Promise<FinalPacket>;
  save: (date: string, packet: FinalPacket, rosterSha256: string, packetName: string) => Promise<Save>;
  isProcessAlive?: (pid: number) => boolean;
};
const planStates = new Set(["READY", "HOLIDAY", "PAUSED", "ALREADY_SAVED", "PREVIOUS_PARTIAL",
  "UNSUPPORTED_CALENDAR", "OUTSIDE_WINDOW", "FAILED", "NO_COHORT"]);
const saveStates = new Set(["COMPLETED", "PARTIAL", "PREVIOUS_PARTIAL", "EMPTY", "FAILED", "HOLD", "ALREADY_SAVED",
  "PAUSED", "OUTSIDE_WINDOW", "COHORT_CHANGED"]);

function window(at: number) {
  const local = new Date(at + 9 * 3_600_000).toISOString();
  return { date: local.slice(0, 10), time: local.slice(11, 23) };
}
function inWindow(at: number, date: string) {
  const local = window(at);
  return local.date === date && local.time >= "20:05:00.000" && local.time <= "20:20:00.000";
}
function plain(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function readStatus(path: string, date: string): Status | null {
  try {
    const file = readFileSync(path);
    if (file.byteLength > 32_768) return null;
    const value: unknown = JSON.parse(file.toString("utf8"));
    if (!plain(value) || value.schema !== 1 || value.date !== date || typeof value.state !== "string" ||
        !Number.isSafeInteger(value.attempts) || (value.attempts as number) < 0 ||
        value.retryAt!==undefined && (typeof value.retryAt!=="string" || !timestampWithOffset.test(value.retryAt) ||
          !Number.isFinite(Date.parse(value.retryAt)))) return null;
    return value as Status;
  } catch { return null; }
}
function validAttemptReference(value: Status, directory: string) {
  if (!value.packet) return value.packetSha256 === undefined;
  if (value.packet !== "attempt-" + String(value.attempts).padStart(2, "0") + ".json" ||
      !rosterDigest.test(value.packetSha256 ?? "")) return false;
  try {
    const path = join(directory, value.packet), info = lstatSync(path);
    return info.isFile() && !info.isSymbolicLink() && info.size <= maxPacketBytes &&
      createHash("sha256").update(readFileSync(path)).digest("hex").toUpperCase() === value.packetSha256;
  } catch { return false; }
}
function validCompletedStatus(value: Status, directory: string, date: string) {
  if (value.state !== "COMPLETED") return true;
  if (value.formalProof !== true || value.canonicalStored !== true || !rosterDigest.test(value.rosterSha256 ?? "") ||
      value.coverage?.complete !== true || value.coverage.formal_proof !== true ||
      !rosterDigest.test(String(value.coverage.ledger_sha256 ?? "")) ||
      value.coverage.roster_sha256 !== value.rosterSha256 || !rosterDigest.test(String(value.coverage.packet_sha256 ?? "")) ||
      value.packetSha256 !== value.coverage.packet_sha256 ||
      value.packet !== "attempt-" + String(value.attempts).padStart(2, "0") + ".json") return false;
  try {
    if (!validAttemptReference(value, directory)) return false;
    const bytes = readFileSync(join(directory, value.packet));
    const packet: unknown = JSON.parse(bytes.toString("utf8"));
    return plain(packet) && packet.date === date && packet.state === "COLLECTED" &&
      plain(packet.errors) && Object.keys(packet.errors).length === 0;
  } catch { return false; }
}
function atomicWrite(path: string, value: unknown, exclusive = false) {
  const temporary = path + "." + process.pid + "." + Math.random().toString(36).slice(2) + ".tmp";
  try {
    writeFileSync(temporary, JSON.stringify(value) + "\n", { encoding: "utf8", flag: "wx", mode: 0o600, flush:true });
    if (exclusive) linkSync(temporary, path);
    else renameSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); } catch { /* already renamed */ }
  }
}
function defaultProcessAlive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return !(plain(error) && error.code === "ESRCH"); }
}
class PlanTimeout extends Error {}
async function boundedPlan(options: RunnerOptions, date: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // This deadline only releases a read-only planner. Never race an uncancelled write.
    return await Promise.race([options.plan(date), new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>reject(new PlanTimeout()),32_000);
    })]);
  } finally { clearTimeout(timer); }
}
function acquire(path: string, now: number, alive: (pid: number) => boolean) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date(now).toISOString() }));
        return fd;
      } catch (error) {
        closeSync(fd);
        try { unlinkSync(path); } catch { /* creator has released the lock */ }
        throw error;
      }
    } catch (error) {
      if (!plain(error) || error.code !== "EEXIST") throw error;
      // Only one stale-owner check may remove the old lock. Process exit releases the SQLite claim.
      const claim = path + ".reclaim.sqlite";
      if (existsSync(claim) && (!lstatSync(claim).isFile() || lstatSync(claim).isSymbolicLink())) return null;
      const guard = new DatabaseSync(claim);
      try {
        guard.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
        const stat = statSync(path);
        const raw = readFileSync(path);
        if (raw.byteLength > 4096) return null;
        const lock: unknown = JSON.parse(raw.toString("utf8"));
        if (plain(lock) && typeof lock.pid === "number" && alive(lock.pid)) return null;
        if (!(plain(lock) && typeof lock.pid === "number") && now - stat.mtimeMs < lockStaleMs) return null;
        const current = statSync(path);
        if (current.ino !== stat.ino || current.mtimeMs !== stat.mtimeMs || !readFileSync(path).equals(raw)) continue;
        unlinkSync(path);
      } catch { return null; }
      finally { guard.close(); }
    }
  }
  return null;
}
function terminalState(state: string) {
  return ["COMPLETED", "PARTIAL", "PREVIOUS_PARTIAL", "HOLIDAY", "INVALID_CALENDAR",
    "OUTSIDE_WINDOW", "UNSUPPORTED_CALENDAR", "NO_COHORT", "ALREADY_SAVED", "RETRY_LIMIT", "SAVE_RECHECK_LIMIT",
    "UNAUTHORIZED", "FORBIDDEN"].includes(state);
}
function retryAt(now: number, seconds?: number) {
  const delay = Math.max(retryMs, Number.isFinite(seconds) ? Number(seconds) * 1000 : 0);
  return new Date(now + Math.min(delay, 24 * 60 * 60_000)).toISOString();
}
function safeReason(value: string) {
  return /^[A-Za-z0-9_.:-]{1,96}$/.test(value) ? value : "UNVERIFIED_REASON";
}
function holdStatus(path: string, date: string, attempts: number, now: number, packetName: string,
  reason: string, formalProof: boolean, rosterSha256?: string, terminal = false, coverage?: Record<string, unknown>,
  collectionState?: string, retryAfterSeconds?: number) {
  let packetSha256: string | undefined;
  try {
    const savedPath = join(dirname(path), packetName), info = lstatSync(savedPath);
    if (info.isFile() && !info.isSymbolicLink() && info.size <= maxPacketBytes)
      packetSha256 = createHash("sha256").update(readFileSync(savedPath)).digest("hex").toUpperCase();
  } catch { /* an unverified attempt cannot become a terminal receipt */ }
  atomicWrite(path, { schema: 1, date, checkedAt: new Date(now).toISOString(), state: "HOLD", attempts,
    packet: packetName, ...(packetSha256 ? { packetSha256 } : {}), formalProof, ...(rosterSha256 ? { rosterSha256 } : {}),
    reason: safeReason(reason), holdReason: safeReason(reason), canonicalStored: false, terminal,
    ...(collectionState ? { collectionState } : {}),
    ...(coverage ? { coverage: { ...coverage, complete: false } } : {}),
    ...(!terminal && attempts < maxAttempts ? { retryAt: retryAt(now, retryAfterSeconds) } : {}) });
  return "HOLD";
}
function recordFailure(path: string, date: string, attempts: number, now: number, reason: string) {
  const state = attempts >= maxAttempts ? "RETRY_LIMIT" : "FAILED";
  atomicWrite(path, { schema: 1, date, checkedAt: new Date(now).toISOString(), state, attempts,
    canonicalStored: false,
    ...(state === "FAILED" ? { retryAt: retryAt(now) } : {}), reason: safeReason(reason) });
  return state;
}
function safePacketValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(safePacketValue);
  if (!plain(value)) return value === null || typeof value === "string" || typeof value === "boolean" ||
    typeof value === "number" && Number.isFinite(value);
  return Object.entries(value).every(([key, item]) =>
    !privateKeys.has(key.toLowerCase().replace(/[-_]/g, "")) && safePacketValue(item));
}

export function createFinalCloseRunner(options: RunnerOptions) {
  const clock = options.now ?? Date.now;
  const alive = options.isProcessAlive ?? defaultProcessAlive;
  let pending: Promise<string> | undefined;
  let lastChecked: { date: string; time: number; seal: string } | undefined;
  function recoverStatus(plan: Plan, prior: Status | null, directory: string, path: string, date: string) {
    const now = clock();
    const number = /^attempt-0([1-3])\.json$/.exec(plan.packet ?? "");
    const attempts = number ? Number(number[1]) : prior?.attempts ?? 0;
    if (plan.state === "ALREADY_SAVED" && plan.canonicalStored === true && number) {
      const value: Status = { schema:1, date, checkedAt:new Date(now).toISOString(), state:"COMPLETED",
        attempts, packet:plan.packet, packetSha256:plan.packetSha256, rosterSha256:plan.rosterSha256,
        coverage:plan.coverage, formalProof:plan.formalProof, canonicalStored:true };
      if (validCompletedStatus(value,directory,date) && (!prior?.packetSha256 || prior.packetSha256===value.packetSha256) &&
          (!prior?.rosterSha256 || prior.rosterSha256===value.rosterSha256)) {
        if (prior?.state!=="COMPLETED" || prior.coverage?.ledger_sha256!==value.coverage?.ledger_sha256) {
          atomicWrite(path,value);
        }
        lastChecked={date,time:now,seal:String(value.coverage!.ledger_sha256)};
        return "COMPLETED";
      }
    }
    const state = !prior && plan.state==="ALREADY_SAVED" && !plan.canonicalStored ? "ALREADY_SAVED" : "PREVIOUS_PARTIAL";
    atomicWrite(path,{schema:1,date,checkedAt:new Date(now).toISOString(),state,attempts:prior?.attempts??0,
      canonicalStored:false,reason:plan.reason ? safeReason(plan.reason) : "LEDGER_RECHECK_REQUIRED",
      ...(prior?.packet ? {packet:prior.packet,packetSha256:prior.packetSha256}:{}),
      ...(plan.coverage ? {coverage:{...plan.coverage,complete:false}}:{})});
    return state;
  }
  async function saveChecked(path:string,date:string,packet:FinalPacket,roster:string,attempts:number,
    name:string,digest:string,saveAttempts:number) {
    if(!inWindow(clock(),date))return "OUTSIDE_WINDOW";
    const claimed:Status={schema:1,date,attempts,saveAttempts,formalProof:true,rosterSha256:roster,
      packet:name,packetSha256:digest,canonicalStored:false,state:"SAVING",
      checkedAt:new Date(clock()).toISOString(),retryAt:retryAt(clock())};
    atomicWrite(path,claimed);
    let saved:Save;
    try {
      saved=await options.save(date,packet,roster,name);
      if (!plain(saved) || !saveStates.has(saved.state)) saved={state:"FAILED",reason:"PYTHON_SAVE_RESULT_INVALID"};
    } catch { saved={state:"FAILED",reason:"PYTHON_SAVE_FAILED"}; }
    if (saved.state==="ALREADY_SAVED" || saved.state==="PREVIOUS_PARTIAL")
      return recoverStatus(saved as Plan,claimed,dirname(path),path,date);
    const finish=clock();
    const status={...claimed,checkedAt:new Date(finish).toISOString(),retryAt:undefined};
    if (saved.state==="COMPLETED") {
      const coverage=saved.coverage;
      if (!(saved.canonicalStored===true && coverage?.complete===true && coverage.formal_proof===true &&
          rosterDigest.test(String(coverage.ledger_sha256??"")) && coverage.roster_sha256===roster &&
          coverage.packet_sha256===digest && validAttemptReference(claimed,dirname(path))))
        return holdStatus(path,date,attempts,finish,name,"SAVE_PROOF_MISMATCH",true,roster,true);
      atomicWrite(path,{...status,state:"COMPLETED",coverage,canonicalStored:true});
      lastChecked={date,time:finish,seal:String(coverage.ledger_sha256)};
      return "COMPLETED";
    }
    const hold=saved.state==="HOLD" || saved.state==="PARTIAL";
    const reason=safeReason(saved.reason || "PYTHON_"+saved.state);
    const state=saved.state==="OUTSIDE_WINDOW" ? saved.state : saveAttempts>=maxAttempts ? "RETRY_LIMIT" :
      hold?"HOLD":saved.state==="COHORT_CHANGED"?"FAILED":saved.state;
    atomicWrite(path,{...status,state,reason,...(hold?{holdReason:reason}:{}),
      ...(state==="RETRY_LIMIT"?{retryAt:new Date(finish+60_000).toISOString()}:
        !terminalState(state)?{retryAt:retryAt(finish)}:{}),
      ...(saved.coverage?{coverage:{...saved.coverage,complete:false}}:{})});
    return state;
  }
  async function run(): Promise<string> {
    const started = clock(), date = window(started).date;
    if (!inWindow(started, date)) return "OUTSIDE_WINDOW";
    const directory = join(options.directory, date);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const statusPath = join(directory, "status.json"), lockPath = join(directory, ".lock");
    const fd = acquire(lockPath, started, alive);
    if (fd === null) return "LOCKED";
    try {
      const existing = readStatus(statusPath, date);
      if (!existing && existsSync(statusPath)) return "STATUS_INVALID";
      if (existing && !validAttemptReference(existing, directory)) return "STATUS_INVALID";
      if (existing?.terminal === true && (existing.state !== "HOLD" || existing.canonicalStored !== false ||
          !holdCode.test(existing.reason ?? "") || existing.holdReason !== existing.reason ||
          !existing.packet || existing.packet !== "attempt-" + String(existing.attempts).padStart(2, "0") + ".json" ||
          !rosterDigest.test(existing.packetSha256 ?? ""))) return "STATUS_INVALID";
      if (existing && !validCompletedStatus(existing, directory, date)) return "STATUS_INVALID";
      if (existing?.terminal === true) return existing.state;
      if (existing?.state === "COMPLETED") {
        if (lastChecked?.date===date && lastChecked.seal===existing.coverage?.ledger_sha256 &&
            started>=lastChecked.time && started-lastChecked.time<retryMs) return "COMPLETED";
        // A restored DB can disagree with a surviving status. Recheck without collecting or issuing.
        let proof: Plan;
        try { proof=await boundedPlan(options,date); }
        catch { return "LEDGER_RECHECK_UNAVAILABLE"; }
        if (!plain(proof) || proof.state==="FAILED" || proof.state==="PAUSED") return "LEDGER_RECHECK_UNAVAILABLE";
        return recoverStatus(proof,existing,directory,statusPath,date);
      }
      const saving=existing?.saveAttempts!==undefined;
      if (saving && (!Number.isInteger(existing.saveAttempts) || existing.saveAttempts!<1 ||
          existing.saveAttempts!>maxAttempts || !existing.packet || !existing.formalProof ||
          !rosterDigest.test(existing.rosterSha256??""))) return "STATUS_INVALID";
      if (existing?.state==="RETRY_LIMIT" && saving) {
        // A final commit may have succeeded while the child reply was lost. Recheck only the DB, with a durable cap.
        const checks=existing.saveRecheckAttempts??0;
        if(!Number.isInteger(checks)||checks<0||checks>=maxAttempts)return "RETRY_LIMIT";
        if(existing.retryAt && Date.parse(existing.retryAt)>started)return "COOLDOWN";
        const nextRetry=new Date(started+60_000).toISOString();
        atomicWrite(statusPath,{...existing,saveRecheckAttempts:checks+1,retryAt:nextRetry});
        let prior:Plan;
        try { prior=await boundedPlan(options,date); }
        catch {
          atomicWrite(statusPath,{...existing,saveRecheckAttempts:checks+1,retryAt:nextRetry});
          return "RETRY_LIMIT";
        }
        if(prior.state==="ALREADY_SAVED" || prior.state==="PREVIOUS_PARTIAL")
          return recoverStatus(prior,{...existing,saveRecheckAttempts:checks+1},directory,statusPath,date);
        return "RETRY_LIMIT";
      }
      if (existing && terminalState(existing.state)) return existing.state;
      const retryTime = existing?.retryAt ? Date.parse(existing.retryAt) : 0;
      if (retryTime > started) return "COOLDOWN";
      if (saving && existing) {
        const checks=existing.savePlanRecheckAttempts??0;
        if (!Number.isSafeInteger(checks) || checks<0) return "STATUS_INVALID";
        if (checks>=maxAttempts) {
          atomicWrite(statusPath,{...existing,state:"SAVE_RECHECK_LIMIT",reason:"PLAN_RECHECK_LIMIT",
            canonicalStored:false,checkedAt:new Date(started).toISOString()});
          return "SAVE_RECHECK_LIMIT";
        }
        // Count the read before dispatch. A crash cannot refund a probe or release its cooldown.
        atomicWrite(statusPath,{...existing,state:"SAVE_RECHECK_WAIT",reason:"PLAN_RECHECK_RESERVED",
          savePlanRecheckAttempts:checks+1,canonicalStored:false,retryAt:new Date(started+60_000).toISOString(),
          checkedAt:new Date(started).toISOString()});
      }
      if (!saving && (existing?.attempts ?? 0) >= maxAttempts) {
        atomicWrite(statusPath, { schema: 1, date, checkedAt: new Date(started).toISOString(),
          state: "RETRY_LIMIT", attempts: existing?.attempts ?? 0, canonicalStored: false,
          ...(existing?.packet ? { packet: existing.packet } : {}),
          ...(existing?.packetSha256 ? { packetSha256: existing.packetSha256 } : {}),
          ...(existing?.holdReason ? { reason: existing.holdReason, holdReason: existing.holdReason } : {}),
          ...(existing?.formalProof !== undefined ? { formalProof: existing.formalProof } : {}),
          ...(existing?.rosterSha256 ? { rosterSha256: existing.rosterSha256 } : {}),
          ...(existing?.collectionState ? { collectionState: existing.collectionState } : {}) });
        return "RETRY_LIMIT";
      }
      let plan: Plan;
      try { plan = await boundedPlan(options,date); }
      catch(error) { plan={state:"FAILED",reason:error instanceof PlanTimeout?"PLAN_TIMEOUT":"PLAN_FAILED"}; }
      if (saving && existing) {
        if(!plain(plan)||!planStates.has(plan.state)||plan.state==="FAILED") {
          atomicWrite(statusPath,{...existing,state:"SAVE_RECHECK_WAIT",reason:"PLAN_RECHECK_UNAVAILABLE",
            savePlanRecheckAttempts:(existing.savePlanRecheckAttempts??0)+1,canonicalStored:false,retryAt:new Date(clock()+60_000).toISOString(),
            checkedAt:new Date(clock()).toISOString()});
          return "SAVE_RECHECK_WAIT";
        }
        if (plan?.state==="ALREADY_SAVED" || plan?.state==="PREVIOUS_PARTIAL")
          return recoverStatus(plan,existing,directory,statusPath,date);
        if (existing.saveAttempts!>=maxAttempts) {
          atomicWrite(statusPath,{...existing,state:"RETRY_LIMIT",retryAt:new Date(clock()+60_000).toISOString(),
            checkedAt:new Date(clock()).toISOString()});
          return "RETRY_LIMIT";
        }
        if (plan?.state!=="READY" || !plan.formalProof || plan.rosterSha256!==existing.rosterSha256 ||
            !validAttemptReference(existing,directory))
          return recoverStatus({state:"PREVIOUS_PARTIAL",reason:"RETRY_PROOF_CHANGED"},existing,directory,statusPath,date);
        const original=readFileSync(join(directory,existing.packet!));
        const packet=JSON.parse(original.toString("utf8"));
        if (createHash("sha256").update(original).digest("hex").toUpperCase()!==existing.packetSha256 ||
            !plain(packet) || packet.date!==date || packet.state!=="COLLECTED" || !plain(packet.errors) ||
            Object.keys(packet.errors).length || !Array.isArray(packet.symbols) || !packet.symbols.length ||
            JSON.stringify(packet.symbols)!==JSON.stringify(plan.symbols))
          return recoverStatus({state:"PREVIOUS_PARTIAL",reason:"RETRY_PACKET_CHANGED"},existing,directory,statusPath,date);
        return await saveChecked(statusPath,date,packet as FinalPacket,plan.rosterSha256!,existing.attempts,
          existing.packet!,existing.packetSha256!,existing.saveAttempts!+1);
      }
      if (!plain(plan) || !planStates.has(plan.state)) {
        return recordFailure(statusPath, date, (existing?.attempts ?? 0) + 1, clock(), "INVALID_PLAN");
      }
      if (plan.state === "HOLIDAY" || plan.state === "UNSUPPORTED_CALENDAR" ||
          plan.state === "OUTSIDE_WINDOW" || plan.state === "NO_COHORT") {
        const holdReason = plan.state === "HOLIDAY"
          ? (typeof plan.reason === "string" && holdCode.test(plan.reason) ? plan.reason : "LOCAL_HOLIDAY") : undefined;
        atomicWrite(statusPath, { schema: 1, date, checkedAt: new Date(clock()).toISOString(),
          state: plan.state, attempts: existing?.attempts ?? 0, canonicalStored: false,
          ...(plan.state === "HOLIDAY" ? { formalProof: false, reason: holdReason, holdReason } : {}),
          ...(plan.coverage ? { coverage: plan.coverage } : {}) });
        return plan.state;
      }
      if (plan.state === "ALREADY_SAVED" || plan.state === "PREVIOUS_PARTIAL") {
        return recoverStatus(plan,existing,directory,statusPath,date);
      }
      if (plan.state === "PAUSED" || plan.state === "FAILED") {
        const attempts = plan.state === "FAILED" ? (existing?.attempts ?? 0) + 1 : existing?.attempts ?? 0;
        const state = plan.state === "FAILED" && attempts >= maxAttempts ? "RETRY_LIMIT" : plan.state;
        atomicWrite(statusPath, { schema: 1, date, checkedAt: new Date(clock()).toISOString(),
          state, attempts, ...(state === "RETRY_LIMIT" ? {} : { retryAt: retryAt(clock()) }),
          canonicalStored: false,
          ...(plan.reason ? { reason: safeReason(plan.reason) } : {}) });
        return state;
      }
      const symbols = plan.symbols;
      if (plan.state !== "READY" || !Array.isArray(symbols) ||
          symbols.some(symbol => !/^[0-9A-Z]{6}$/.test(symbol)) ||
          new Set(symbols).size !== symbols.length) {
        return recordFailure(statusPath, date, (existing?.attempts ?? 0) + 1, clock(), "INVALID_COHORT");
      }
      const formalProof = plan.formalProof === true && rosterDigest.test(plan.rosterSha256 ?? "");
      const receiptRosterSha256 = formalProof ? plan.rosterSha256! : null;
      const holdReason = formalProof ? undefined : plan.formalProof === false
        ? (typeof plan.holdReason === "string" && holdCode.test(plan.holdReason) ? plan.holdReason : "FORMAL_PROOF_MISSING")
        : "ROSTER_PROOF_INVALID";
      let receiptRecovery;
      try {
        receiptRecovery = loadFinalReceiptResume(directory, date, receiptRosterSha256, existing?.attempts ?? 0, symbols, clock());
      } catch (error) {
        const reason = error instanceof FinalReceiptError ? error.code : "RECEIPT_INVALID";
        atomicWrite(statusPath, { schema: 1, date, checkedAt: new Date(clock()).toISOString(), state: "PREVIOUS_PARTIAL",
          attempts: existing?.attempts ?? 0, canonicalStored: false, reason });
        return "PREVIOUS_PARTIAL";
      }
      if (receiptRecovery.terminalState) {
        const state = receiptRecovery.terminalState;
        atomicWrite(statusPath, { schema: 1, date, checkedAt: new Date(clock()).toISOString(), state,
          attempts: existing?.attempts ?? 0, canonicalStored: false, reason: state });
        return state;
      }
      const attempts = (existing?.attempts ?? 0) + 1;
      const slot = "attempt-" + String(attempts).padStart(2,"0");
      const reservation = join(directory,slot+".claim");
      // A missing or restored status must not reset a prior external dispatch.
      if (existsSync(reservation) || existsSync(join(directory,slot+".json")) ||
          existsSync(join(directory,"receipts",slot))) {
        atomicWrite(statusPath,{schema:1,date,checkedAt:new Date(clock()).toISOString(),state:"PREVIOUS_PARTIAL",
          attempts:existing?.attempts??0,canonicalStored:false,reason:"PRIOR_DISPATCH_UNRECONCILED"});
        return "PREVIOUS_PARTIAL";
      }
      // Exclusive creation + flush is also the write probe after storage pressure.
      writeFileSync(reservation, JSON.stringify({schema:1,date,attempts,startedAt:new Date(clock()).toISOString(),
        symbols,rosterSha256:receiptRosterSha256}),{flag:"wx",mode:0o600,flush:true});
      atomicWrite(statusPath, { schema: 1, date, checkedAt: new Date(clock()).toISOString(),
        state: "COLLECTING", attempts, formalProof, ...(formalProof ? { rosterSha256: plan.rosterSha256 } : {}),
        ...(!formalProof ? { holdReason } : {}), canonicalStored: false, retryAt: retryAt(clock() + 30_000) });
      let packet: FinalPacket;
      const resume = receiptRecovery.resume && (existing?.collectionState === "PARTIAL" ||
        existing?.state === "RATE_LIMITED" || existing?.state === "FAILED")
        ? { ...receiptRecovery.resume, state: "PARTIAL" as const } : receiptRecovery.resume;
      let retryAfterStorage = false;
      const context: CollectContext = { runAttempt: attempts, rosterSha256: receiptRosterSha256, resume,
        onReceipt: async event => {
          const persist=()=>persistFinalReceipt(directory,date,attempts,receiptRosterSha256,event,symbols);
          try {persist();} catch (err) {
            if (!(err instanceof FinalReceiptError) || err.code!=="RECEIPT_STORAGE_UNAVAILABLE") throw err;
            // Only replay the same local bytes here. Retry of a lost GET is a separately budgeted attempt.
            await new Promise(resolve=>setTimeout(resolve,50));
            try {persist();} catch (again) {
              retryAfterStorage = event.event==="response" && again instanceof FinalReceiptError &&
                again.code==="RECEIPT_STORAGE_UNAVAILABLE";
              throw again;
            }
          }
        }};
      try { packet = await options.collect(date, symbols!, clock, context); }
      catch { return recordFailure(statusPath, date, attempts, clock(), "COLLECTOR_FAILED"); }
      if (packet?.state === "FAILED" && Object.values(packet.errors ?? {}).includes("RECEIPT_PERSIST_FAILED")) {
        if (retryAfterStorage && attempts < maxAttempts && inWindow(clock()+retryMs,date))
          return recordFailure(statusPath,date,attempts,clock(),"RECEIPT_STORAGE_UNAVAILABLE");
        atomicWrite(statusPath, { schema: 1, date, checkedAt: new Date(clock()).toISOString(), state: "PREVIOUS_PARTIAL",
          attempts, canonicalStored: false, reason: "RECEIPT_PERSIST_FAILED" });
        return "PREVIOUS_PARTIAL";
      }
      if (!plain(packet) || Object.keys(packet).some(key => !["date", "symbols", "state", "responses", "errors", "retryAfterSeconds"].includes(key)) ||
          !["COLLECTED", "PARTIAL", "NO_SESSION", "HOLIDAY", "INVALID_CALENDAR", "OUTSIDE_WINDOW",
            "UNAUTHORIZED", "FORBIDDEN", "RATE_LIMITED", "FAILED"].includes(packet.state) ||
          packet.date !== date || !Array.isArray(packet.symbols) || packet.symbols.length !== symbols!.length ||
          packet.symbols.some((symbol, i) => symbol !== symbols?.[i]) ||
          !plain(packet.responses) || !plain(packet.errors) || !safePacketValue(packet.responses) ||
          Object.entries(packet.errors).some(([key, value]) =>
            !(responseKey.test(key) || ["session", "request", "universe:top20_membership", "universe:candidate_membership"].includes(key)) ||
            typeof value !== "string" || !/^[A-Z0-9_:-]{1,96}$/.test(value)) ||
          packet.retryAfterSeconds !== undefined && (!Number.isSafeInteger(packet.retryAfterSeconds) || packet.retryAfterSeconds < 0)) {
        return recordFailure(statusPath, date, attempts, clock(), "PACKET_INVALID");
      }
      for (const [key, entry] of Object.entries(packet.responses)) {
        if (!responseKey.test(key) ||
            !plain(entry) || Object.keys(entry).some(field => field !== "receivedAt" && field !== "result") ||
            typeof entry.receivedAt !== "string" || !timestampWithOffset.test(entry.receivedAt) || !Number.isFinite(Date.parse(entry.receivedAt)) ||
            Date.parse(entry.receivedAt) > clock() + 30_000 ||
            Date.parse(entry.receivedAt) < Date.parse(date + "T20:05:00+09:00") ||
            Date.parse(entry.receivedAt) > Date.parse(date + "T20:20:00+09:00") ||
            new Date(Date.parse(entry.receivedAt) + 9 * 3_600_000).toISOString().slice(0, 10) !== date ||
            !Object.hasOwn(entry, "result")) {
          return recordFailure(statusPath, date, attempts, clock(), "PACKET_RESPONSE_INVALID");
        }
      }
      const packetBytes = Buffer.from(JSON.stringify(packet) + "\n", "utf8");
      if (packetBytes.byteLength > maxPacketBytes) return recordFailure(statusPath, date, attempts, clock(), "PACKET_TOO_LARGE");
      const packetSha256 = createHash("sha256").update(packetBytes).digest("hex").toUpperCase();
      const packetName = "attempt-" + String(attempts).padStart(2, "0") + ".json";
      try { atomicWrite(join(directory, packetName), packet, true); }
      catch(error) {
        const code=(error as NodeJS.ErrnoException)?.code;
        const reason=code && ["ENOSPC","EBUSY","EPERM","EIO","EEXIST","EACCES"].includes(code) ? code : "UNAVAILABLE";
        return recordFailure(statusPath,date,attempts,clock(),"PACKET_STORAGE_"+reason);
      }
      if (!formalProof) {
        const at = clock();
        let nextTime = Date.parse(retryAt(at, packet.retryAfterSeconds));
        let canRecover = false;
        try {
          const keys = loadFinalReceiptResume(directory, date, null, attempts, symbols, nextTime);
          const ready = (keys.resume?.retryKeys.length ?? 0) > 0;
          if (!ready && keys.deferredUntil) nextTime = Math.max(nextTime, keys.deferredUntil);
          canRecover = attempts < maxAttempts && inWindow(nextTime, date) && !keys.terminalState &&
            (packet.state === "NO_SESSION" || packet.state === "RATE_LIMITED" ||
             (packet.state === "PARTIAL" || packet.state === "FAILED") && (ready || !!keys.deferredUntil));
        } catch {
          return holdStatus(statusPath,date,attempts,clock(),packetName,"RECEIPT_INVALID",false,undefined,true,undefined,packet.state);
        }
        const reasons=Array.isArray(plan.holdReasons) ? plan.holdReasons.filter(r=>typeof r==="string" && holdCode.test(r)) : [];
        return holdStatus(statusPath, date, attempts, at, packetName, holdReason!, false,
          undefined, !canRecover, reasons.length ? {holdReasons:reasons} : undefined, packet.state, (nextTime - at) / 1000);
      }
      if (packet.state === "HOLIDAY" || packet.state === "INVALID_CALENDAR" || packet.state === "OUTSIDE_WINDOW")
        return holdStatus(statusPath,date,attempts,clock(),packetName,
          packet.state === "HOLIDAY" ? "PROVIDER_HOLIDAY" : "PROVIDER_SESSION_UNVERIFIED",
          true,plan.rosterSha256,true,undefined,packet.state);
      if (packet.state === "NO_SESSION") {
        const state = packet.state === "NO_SESSION" && attempts < maxAttempts ? "NO_SESSION" :
          packet.state === "NO_SESSION" ? "RETRY_LIMIT" : packet.state;
        atomicWrite(statusPath, { schema: 1, date, checkedAt: new Date(clock()).toISOString(),
          state, attempts, packet: packetName, formalProof, canonicalStored: false,
          packetSha256,
          ...(formalProof ? { rosterSha256: plan.rosterSha256 } : { reason: holdReason, holdReason }),
          ...(state === "NO_SESSION" ? { retryAt: retryAt(clock(), packet.retryAfterSeconds) } : {}) });
        return state;
      }
      if (packet.state === "UNAUTHORIZED" || packet.state === "FORBIDDEN") {
        atomicWrite(statusPath, { schema: 1, date, checkedAt: new Date(clock()).toISOString(),
          state: packet.state, attempts, packet: packetName, formalProof, canonicalStored: false,
          packetSha256,
          ...(formalProof ? { rosterSha256: plan.rosterSha256 } : { reason: holdReason, holdReason }) });
        return packet.state;
      }
      if (packet.state === "RATE_LIMITED" || packet.state === "FAILED") {
        const state = attempts >= maxAttempts ? "RETRY_LIMIT" : packet.state;
        atomicWrite(statusPath, { schema: 1, date, checkedAt: new Date(clock()).toISOString(),
          state, attempts, packet: packetName, formalProof, canonicalStored: false,
          packetSha256,
          ...(formalProof ? { rosterSha256: plan.rosterSha256 } : { reason: holdReason, holdReason }),
          ...(state === "RETRY_LIMIT" ? {} : { retryAt: retryAt(clock(), packet.retryAfterSeconds) }) });
        return state;
      }
      if (packet.state !== "COLLECTED" && packet.state !== "PARTIAL")
        return recordFailure(statusPath, date, attempts, clock(), "PACKET_STATE_INVALID");
      if (packet.state !== "COLLECTED" || Object.keys(packet.errors).length || packet.symbols.length === 0)
        return holdStatus(statusPath, date, attempts, clock(), packetName,
          packet.symbols.length === 0 ? "EMPTY_CANDIDATE_COHORT" : "SOURCE_EVIDENCE_INCOMPLETE", true, plan.rosterSha256);
      return await saveChecked(statusPath,date,packet,plan.rosterSha256!,attempts,packetName,packetSha256,1);
    } finally { closeSync(fd); try { unlinkSync(lockPath); } catch { /* stale lock is reclaimed */ } }
  }
  return () => {
    if (pending) return pending;
    pending = run().catch(() => "FAILED").finally(() => { pending = undefined; });
    return pending;
  };
}

function pythonRequest(projectRoot: string, dbPath: string, request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const python = resolve(projectRoot, ".venv", "Scripts", "python.exe");
  if (!existsSync(python)) return Promise.reject(new Error("project Python is unavailable"));
  const payload = Buffer.from(JSON.stringify(request), "utf8");
  if (payload.byteLength > maxPacketBytes) return Promise.reject(new Error("Python request exceeds 8 MiB"));
  const inherited: Record<string, string | undefined> = process.env;
  const env = {} as NodeJS.ProcessEnv;
  for (const key of ["SystemRoot", "WINDIR", "TEMP", "TMP", "LOCALAPPDATA", "APPDATA", "USERPROFILE", "PATH", "PATHEXT", "ComSpec",
    "STOCK_MONITOR_FINAL_ROSTER_SHA256"]) {
    if (inherited[key]) env[key] = inherited[key];
  }
  env.PYTHONPATH = resolve(projectRoot, "src");
  env.PYTHONUTF8 = "1";
  env.PYTHONIOENCODING = "utf-8";
  env.STOCK_MONITOR_TIMEZONE = "Asia/Seoul";
  env.STOCK_MONITOR_DB_PATH = dbPath;
  env.STOCK_MONITOR_SHARED_FINAL_CLOSE = "1";
  env.STOCK_MONITOR_SHARED_FINAL_CLOSE_PORT = "8780";
  for (const key of ["STOCK_MONITOR_HOLIDAYS", "STOCK_MONITOR_RUN_SUPPRESSED_DATES"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return new Promise((resolveResult, reject) => {
    const child = spawn(python, ["-B", "-X", "utf8", "-m", "stock_monitor.toss_final_close"],
      { cwd: projectRoot, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let length = 0;
    let stderrLength = 0;
    let failed = false;
    const timeout = setTimeout(() => {
      failed = true;
      child.kill();
      reject(new Error("Python request timeout"));
    }, 30_000);
    child.stdout.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > maxOutputBytes) { failed = true; child.kill(); return; }
      out.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => { stderrLength += chunk.length; if (stderrLength > 16_384) child.kill(); });
    child.once("error", () => {
      clearTimeout(timeout);
      if (!failed) reject(new Error("Python request failed"));
    });
    child.once("close", code => {
      clearTimeout(timeout);
      if (failed) { reject(new Error("Python request failed")); return; }
      try {
        const value: unknown = JSON.parse(Buffer.concat(out).toString("utf8"));
        if (!plain(value) || typeof value.state !== "string") throw new Error("Invalid Python result");
        if (code !== 0) {
          value.state = "FAILED";
          value.reason = typeof value.reason === "string" ? safeReason(value.reason) : "PYTHON_EXIT_" + (code ?? "SIGNAL");
        } else if (typeof value.reason === "string") {
          value.reason = safeReason(value.reason);
        }
        resolveResult(value);
      } catch { reject(new Error("Invalid Python result")); }
    });
    child.stdin.once("error", () => { failed = true; child.kill(); });
    child.stdin.end(payload);
  });
}

export function startSharedFinalClose() {
  if (!PUBLIC_OPERATOR_ARMED) return;
  if (running[runtimeKey]) return;
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.STOCK_MONITOR_SHARED_FINAL_CLOSE !== "1" ||
      process.env.STOCK_MONITOR_SHARED_FINAL_CLOSE_PORT !== "8780" ||
      hostname().toUpperCase() !== "UNCONFIGURED_OPERATOR") return;
  const data = process.env.STOCK_MONITOR_SHARED_CLOSE_DATA_DIR?.trim() ?? "";
  if (!isAbsolute(data)) {
    console.warn("[shared-final-close] disabled: an absolute data directory is required");
    return;
  }
  const projectRoot = resolve(data, "..");
  const configuredDb = process.env.STOCK_MONITOR_DB_PATH?.trim();
  const dbPath = resolve(projectRoot, configuredDb || join(data, "stock_monitor.db"));
  const directory = resolve(data, "toss-final-close");
  const client = mainTossClient();
  let providerCalls = 0, dbWrites = 0;
  const collect = createFinalCloseRunner({
    directory,
    plan: async date => await pythonRequest(projectRoot, dbPath, { action: "plan", date }) as unknown as Plan,
    collect: (date, symbols, now, context) => collectFinalClose(client, date, symbols, now, undefined, {
      ...(context.resume ? { resume: context.resume } : {}),
      onReceipt: event => { providerCalls++; return context.onReceipt(event); },
    }),
    save: async (date, packet, rosterSha256, packetName) => {
      const result = await pythonRequest(projectRoot, dbPath, {action:"save",date,packet,rosterSha256,packetName}) as unknown as Save;
      if (result.state==="COMPLETED" && result.canonicalStored===true) dbWrites++;
      return result;
    },
  });
  const local = process.env.LOCALAPPDATA;
  const runner = createFinalOwnerTick({
    data, now: Date.now, run: collect, counts: () => ({providerCalls,dbWrites}),
    evidence: local && isAbsolute(local) ? join(local,"StockMonitor","IndependentEvidence-20261223") : null,
    verify: date => pythonRequest(projectRoot,dbPath,{action:"inspect",date}),
  });
  const tick = () => { void runner().then(state => {
    if (state !== "OUTSIDE_WINDOW" && state !== "COOLDOWN" && state !== "COMPLETED")
      console.info("[shared-final-close]", state);
  }); };
  running[runtimeKey] = setInterval(tick, intervalMs);
  running[runtimeKey].unref();
  tick();
}

import assert from "node:assert/strict";
import { createReadStream, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { CANDIDATE_SELECTION_POLICY_VERSION } from "../src/domain/candidate-decision.ts";
import { isBusinessDate } from "../src/domain/daily.ts";
import { buildCandidateDecisionSourceFromDatabase } from "../src/server/candidate-evidence.ts";
import { isVerifiedTradingBusinessDay } from "../src/server/observation-summary.ts";
import { sealCandidateDecision, writeCandidateDecision } from "../src/server/candidate-decision-ledger.ts";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function isSupportedMarketBusinessDate(value) {
  const year = Number(value.slice(0, 4));
  return isBusinessDate(value) && year >= 2024 && year <= 2026 && isVerifiedTradingBusinessDay(value);
}

export function parseCaptureArguments(argv) {
  const options = { db: null, ledger: null, date: null, phase: null, record: false };
  options.closedObservations = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--record") {
      options.record = true;
      continue;
    }
    if (argument === "--close-observation") {
      const stockCode = argv[index + 1];
      const reasonFlag = argv[index + 2];
      const reason = argv[index + 3];
      if (!stockCode || reasonFlag !== "--closure-reason" || !reason) {
        throw new TypeError("--close-observation requires CODE --closure-reason TEXT");
      }
      options.closedObservations.push({ stock_code: stockCode, reason });
      index += 3;
      continue;
    }
    if (argument === "--closure-reason") throw new TypeError("--closure-reason must follow --close-observation CODE");
    if (argument === "--help" || argument === "-h") return { help: true };
    if (["--db", "--ledger", "--date", "--phase"].includes(argument)) {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new TypeError(`${argument} requires a value`);
      const key = argument.slice(2);
      if (options[key] !== null) throw new TypeError(`${argument} may appear only once`);
      options[key] = value;
      index += 1;
      continue;
    }
    throw new TypeError(`Unknown argument: ${argument}`);
  }
  if (!options.db || !options.ledger || !options.date || !options.phase ||
      !isSupportedMarketBusinessDate(options.date) || !["INITIAL", "CLOSE"].includes(options.phase)) {
    throw new TypeError("Usage: capture-candidate-decision.mjs --db PATH --ledger PATH --date YYYY-MM-DD --phase INITIAL|CLOSE [--record] [--close-observation CODE --closure-reason TEXT]");
  }
  if (options.closedObservations.some((item) => !/^[A-Za-z0-9]{1,12}$/.test(item.stock_code) || item.reason.length > 500)) {
    throw new TypeError("Closed observation requires a stable stock code and a reason of at most 500 characters");
  }
  return options;
}

async function fileHash(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function fileState(path) {
  try {
    const value = statSync(path);
    return { size: value.size, mtimeMs: value.mtimeMs };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function kstDate(instant) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(instant);
  const part = (name) => parts.find((item) => item.type === name)?.value ?? "00";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export async function captureCandidateDecision(argv) {
  const options = parseCaptureArguments(argv);
  if (options.help) return { help: "--db PATH --ledger PATH --date YYYY-MM-DD --phase INITIAL|CLOSE [--record] [--close-observation CODE --closure-reason TEXT]" };
  const databasePath = resolve(projectRoot, options.db);
  const ledgerPath = resolve(projectRoot, options.ledger);
  if (ledgerPath === databasePath || ledgerPath.startsWith(`${resolve(databasePath, "..")}${sep}backups${sep}`)) {
    throw new Error("Decision ledger must be stored separately from the database and backups");
  }
  const developmentDatabase = resolve(projectRoot, "data/stock_monitor.db");
  if (options.record && databasePath !== developmentDatabase) {
    throw new Error("CAPTURED decisions may only use the DESK development database");
  }
  const walPath = `${databasePath}-wal`;
  const shmPath = `${databasePath}-shm`;
  const before = [databasePath, walPath, shmPath].map(fileState);
  if (!before[0]) throw new Error("The specified development database does not exist");
  if (before[1] !== null && before[1].size !== 0) throw new Error("Database WAL must be empty before an immutable capture");
  const beforeHash = await fileHash(databasePath);
  const capturedAt = new Date().toISOString();
  if (options.record && kstDate(new Date(capturedAt)) !== options.date) {
    throw new Error("A CAPTURED decision must use today's KST business date");
  }
  const origin = options.record ? "CAPTURED" : "RECONSTRUCTED";
  if (options.closedObservations.length && !options.record) {
    throw new Error("Observation closure requires an explicit CAPTURED decision");
  }
  const decisionAsOf = options.record ? capturedAt : null;
  const db = new DatabaseSync(pathToFileURL(databasePath).href + "?mode=ro&immutable=1", { readOnly: true });
  let source;
  try {
    db.exec("PRAGMA query_only = ON");
    assert.equal(db.prepare("PRAGMA query_only").get().query_only, 1);
    assert.equal(db.prepare("PRAGMA quick_check(1)").get().quick_check, "ok");
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 13);
    db.exec("BEGIN DEFERRED TRANSACTION");
    try {
      if (!db.prepare("SELECT 1 AS present FROM daily_stock_summaries WHERE business_date = ? LIMIT 1").get(options.date)) {
        throw new Error(`No stored candidate evidence exists for ${options.date}`);
      }
      source = buildCandidateDecisionSourceFromDatabase(db, options.date, new Date(capturedAt));
    } finally {
      db.exec("ROLLBACK");
    }
  } finally {
    db.close();
  }
  const after = [databasePath, walPath, shmPath].map(fileState);
  if (JSON.stringify(before) !== JSON.stringify(after) || beforeHash !== await fileHash(databasePath)) {
    throw new Error("Development database or SQLite sidecar changed during decision capture");
  }
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: projectRoot, encoding: "utf8" }).trim();
  const selectorPath = resolve(projectRoot, "web/src/server/candidate-evidence.ts");
  const selectorSourceHash = await fileHash(selectorPath);
  const selectorRevision = `git:${head}:candidate-evidence:${selectorSourceHash}`;
  const sealed = sealCandidateDecision({
    ...source,
    business_date: options.date,
    phase: options.phase,
    origin,
    captured_at: capturedAt,
    decision_as_of: decisionAsOf,
    policy_version: CANDIDATE_SELECTION_POLICY_VERSION,
    selector_revision: selectorRevision,
    closed_observations: options.closedObservations.map((observation) => ({
      ...observation,
      received_at: capturedAt,
    })),
  });
  const write = writeCandidateDecision(ledgerPath, sealed);
  return {
    ...write,
    origin,
    business_date: options.date,
    phase: options.phase,
    captured_at: capturedAt,
    decision_id: sealed.decision_id,
    input_hash: sealed.input_hash,
    result_hash: sealed.result_hash,
    candidate_count: sealed.population.length,
    top2: sealed.top2,
    close_top2: sealed.close_top2,
    database_sha256: beforeHash,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
  const result = await captureCandidateDecision(process.argv.slice(2));
  if (result.help) process.stdout.write(`${result.help}\n`);
  else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "Candidate decision capture failed"}\n`);
    process.exitCode = 1;
  }
}

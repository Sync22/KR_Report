import assert from "node:assert/strict";
import {
  closeSync,
  createReadStream,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { CANDIDATE_SELECTION_POLICY_VERSION } from "../src/domain/candidate-decision.ts";
import { isBusinessDate } from "../src/domain/daily.ts";
import { buildCandidateDecisionSourceFromDatabase } from "../src/server/candidate-evidence.ts";
import { isTradingBusinessDay, isTradingCalendarDateSupported, isVerifiedTradingBusinessDay } from "../src/server/observation-summary.ts";
import {
  readCandidateDecisionForTrigger,
  readCandidateDecision,
  sealCandidateDecision,
  writeCandidateDecision,
  writeCandidateObservationClosure,
} from "../src/server/candidate-decision-ledger.ts";

const projectRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const SQLITE_TIMEOUT_MS = 10_000;

export function parseCaptureArguments(argv) {
  const options = { db: null, ledger: null, date: null, phase: null, record: false, requireEvent: false, eventId: null };
  options.closedObservations = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--record") {
      options.record = true;
      continue;
    }
    if (argument === "--require-event") {
      options.requireEvent = true;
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
    if (["--db", "--ledger", "--date", "--phase", "--event-id"].includes(argument)) {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new TypeError(`${argument} requires a value`);
      const key = argument.slice(2);
      if (key === "event-id") {
        if (options.eventId !== null || !/^\d+$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value))) {
          throw new TypeError("--event-id requires one positive integer");
        }
        options.eventId = Number(value);
      } else {
        if (options[key] !== null) throw new TypeError(`${argument} may appear only once`);
        options[key] = value;
      }
      index += 1;
      continue;
    }
    throw new TypeError(`Unknown argument: ${argument}`);
  }
  const date = options.date ?? "";
  const dateYear = Number(date.slice(0, 4));
  const blockedCalendarRequest = options.record && options.requireEvent && isBusinessDate(date) && dateYear >= 2024;
  const supportedDateShape = isVerifiedTradingBusinessDay(date) || blockedCalendarRequest;
  if (!options.db || !options.ledger || !options.date || !options.phase ||
      !supportedDateShape || !["INITIAL", "CLOSE"].includes(options.phase)) {
    throw new TypeError("Usage: capture-candidate-decision.mjs --db PATH --ledger PATH --date YYYY-MM-DD --phase INITIAL|CLOSE [--record --require-event --event-id ID] [--close-observation CODE --closure-reason TEXT]");
  }
  if (options.closedObservations.length && (!options.record || options.phase !== "CLOSE")) {
    throw new TypeError("Explicit observation closure requires --record and --phase CLOSE");
  }
  if (options.closedObservations.length && options.requireEvent) {
    throw new TypeError("Explicit observation closure is a separate operator action");
  }
  if (options.requireEvent !== (options.eventId !== null)) {
    throw new TypeError("--require-event requires --event-id and --event-id requires --require-event");
  }
  if (options.requireEvent && !options.record) throw new TypeError("Producer event capture requires --record");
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

function instantMicros(value, label) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new TypeError(`${label} must include an offset and at most six fractional digits`);
  }
  const [wallTime, fraction = "", offset] = value.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/).slice(1);
  const whole = Date.parse(`${wallTime}${offset}`);
  if (!Number.isFinite(whole)) throw new TypeError(`${label} is invalid`);
  return BigInt(whole) * 1000n + BigInt(fraction.padEnd(6, "0"));
}

function kstDate(instant) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(instant));
  const part = (name) => parts.find((item) => item.type === name)?.value ?? "00";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function openCandidateDecisionSnapshot(databasePath, { requireWal = true } = {}) {
  const db = new DatabaseSync(pathToFileURL(resolve(databasePath)).href + "?mode=ro", {
    readOnly: true,
    timeout: SQLITE_TIMEOUT_MS,
  });
  try {
    db.exec("PRAGMA query_only = ON; BEGIN DEFERRED TRANSACTION;");
    assert.equal(db.prepare("PRAGMA query_only").get().query_only, 1);
    db.prepare("SELECT 1 AS present FROM sqlite_schema WHERE type = 'table' LIMIT 1").get();
    const journalMode = String(db.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase();
    if (requireWal && journalMode !== "wal") throw new Error("Candidate capture requires the development database in WAL mode");
    if (![13, 14].includes(db.prepare("PRAGMA user_version").get().user_version)) {
      throw new Error("Candidate capture requires SQLite schema 13 or 14");
    }
    return { db, capturedAt: new Date().toISOString() };
  } catch (error) {
    db.close();
    throw error;
  }
}

export function captureTriggerReference(db, options, capturedAt) {
  if (!options.requireEvent) return null;
  const trigger = db.prepare(`
    SELECT id, event_time, component, event_type, status, business_date, detail
    FROM operation_events
    WHERE id = ? AND business_date = ?
  `).get(options.eventId, options.date);
  if (!trigger || trigger.status !== "success" || trigger.business_date !== options.date ||
      kstDate(trigger.event_time) !== options.date || instantMicros(trigger.event_time, "capture trigger") > instantMicros(capturedAt, "captured_at")) {
    throw new Error("The requested candidate capture readiness event is missing or outside its business date");
  }
  if (options.phase === "INITIAL") {
    if (trigger.component !== "poll" || trigger.event_type !== "candidate-decision-ready") {
      throw new Error("INITIAL capture requires the scheduled-poll readiness event");
    }
    let detail;
    try {
      detail = JSON.parse(String(trigger.detail ?? ""));
    } catch {
      throw new Error("INITIAL readiness event has invalid poll receipt details");
    }
    if (!Number.isSafeInteger(detail.source_event_id) || typeof detail.source_capture_token !== "string" ||
        !/^[a-f0-9]{32}$/.test(detail.source_capture_token) ||
        !(detail.api_item_parse_errors === null || Number.isSafeInteger(detail.api_item_parse_errors))) {
      throw new Error("INITIAL readiness event has invalid poll receipt fields");
    }
    const pollEvent = db.prepare(`
      SELECT id, event_time, component, event_type, status, business_date, detail
      FROM operation_events WHERE id = ?
    `).get(detail.source_event_id);
    if (!pollEvent || pollEvent.component !== "poll" || pollEvent.event_type !== "manual-poll" ||
        pollEvent.status !== "success" || pollEvent.status !== detail.source_status || pollEvent.event_time !== detail.source_event_time ||
        kstDate(pollEvent.event_time) !== options.date ||
        !String(pollEvent.detail ?? "").includes(`candidate_capture_token=${detail.source_capture_token}`) ||
        instantMicros(pollEvent.event_time, "poll event") > instantMicros(trigger.event_time, "capture trigger")) {
      throw new Error("INITIAL readiness event does not reference a completed scheduled poll");
    }
    if ((detail.api_response_unverified !== undefined && detail.api_response_unverified !== false) ||
        /(?:^|;\s*)api_response_unverified=1(?=;|$)/.test(String(pollEvent.detail ?? ""))) {
      throw new Error("INITIAL readiness event references an unverified report response");
    }
    if (detail.empty_population_confirmed === true &&
        !/(?:^|;\s*)empty_population_confirmed=1(?=;|$)/.test(String(pollEvent.detail ?? ""))) {
      throw new Error("An empty candidate population requires confirmation from the correlated Poll result");
    }
    return { trigger: { ...trigger }, source: { ...trigger }, detail, pollEvent: { ...pollEvent } };
  }
  if (trigger.component !== "candidate-decision" || trigger.event_type !== "capture-ready") {
    throw new Error("CLOSE capture requires the post-commit readiness event");
  }
  let detail;
  try {
    detail = JSON.parse(String(trigger.detail ?? ""));
  } catch {
    throw new Error("CLOSE readiness event has invalid Toss capture provenance");
  }
  const source = db.prepare(`
    SELECT id, event_time, component, event_type, status, business_date, detail
    FROM operation_events
    WHERE id = ? AND business_date = ?
  `).get(detail.source_event_id, options.date);
  if (!source || source.component !== "toss-market-context" || source.event_type !== "capture" ||
      !["completed", "partial"].includes(source.status) || source.status !== detail.source_status ||
      source.event_time !== detail.source_event_time || instantMicros(source.event_time, "Toss capture event") >
        instantMicros(trigger.event_time, "capture trigger")) {
    throw new Error("CLOSE readiness event does not reference a completed Toss capture attempt");
  }
  return { trigger: { ...trigger }, source: { ...source }, detail };
}

function assertSummariesMatchTrigger(db, date, { trigger, detail }) {
  const cutoff = instantMicros(trigger.event_time, "capture trigger.event_time");
  const summaries = db.prepare(`
    SELECT generated_at FROM daily_stock_summaries WHERE business_date = ?
  `).all(date);
  if (summaries.length !== detail.summary_count ||
      summaries.some((row) => instantMicros(row.generated_at, "summary.generated_at") > cutoff) ||
      (summaries.length === 0 && db.prepare("SELECT collected_at FROM reports WHERE business_date = ?").all(date)
        .some((row) => instantMicros(row.collected_at, "report.collected_at") <= cutoff))) {
    throw new Error("Capture readiness event no longer matches the saved candidate summaries");
  }
}

const closeFieldNames = ["market_price", "turnover", "baseline", "foreigner_flow", "institution_flow"];

function detailField(detail, key) {
  return String(detail ?? "").split(";").map((value) => value.trim())
    .find((value) => value.startsWith(key + "="))?.slice(key.length + 1);
}

function normalizedInputs(_key, value) {
  if (value instanceof Map) value = Object.fromEntries(value);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  }
  return value;
}

function compareCloseFieldReceipts(report, inputs, codes, event) {
  if (!report || typeof report !== "object" || Array.isArray(report) ||
      JSON.stringify(Object.keys(report).sort()) !== JSON.stringify(codes)) {
    throw new Error("CLOSE producer field receipts do not cover the exact candidate codes");
  }
  const fieldReceipt = (row, value) => value == null ? null : { value, source: row.source, received_at: row.fetched_at };
  let missing = 0;
  for (const code of codes) {
    const expected = report[code];
    if (!expected || Object.keys(expected).length !== closeFieldNames.length ||
        !closeFieldNames.every((field) => Object.hasOwn(expected, field))) {
      throw new Error(`CLOSE producer field receipts are incomplete for ${code}`);
    }
    const market = inputs.marketRefs.get(code);
    const baseline = inputs.tossBaselines.get(code);
    const sameDayFlow = inputs.flowRows.sameDay.get(code) ?? [];
    const foreigner = sameDayFlow.find((row) => row.investor_type === "외국인");
    const institution = sameDayFlow.find((row) => row.investor_type === "기관");
    const actual = {
      market_price: fieldReceipt(market, market?.close_price),
      turnover: fieldReceipt(market, market?.turnover),
      baseline: fieldReceipt(baseline, baseline?.last_price),
      foreigner_flow: fieldReceipt(foreigner, foreigner?.net_buy_volume),
      institution_flow: fieldReceipt(institution, institution?.net_buy_volume),
    };
    for (const field of closeFieldNames) {
      const expectedField = expected[field];
      const actualField = actual[field];
      if (expectedField === null && actualField === null) continue;
      if (!expectedField || !actualField || expectedField.source !== "toss_openapi" ||
          !(expectedField.source_observed_at === null || typeof expectedField.source_observed_at === "string") ||
          expectedField.value !== actualField.value || expectedField.received_at !== actualField.received_at ||
          expectedField.source !== actualField.source) {
        throw new Error(`CLOSE input no longer matches the producer receipt for ${code} ${field}`);
      }
    }
    if (!expected.baseline || !expected.foreigner_flow || !expected.institution_flow) missing += 1;
  }
  if (detailField(event.detail, "candidate_targets") !== String(codes.length) ||
      detailField(event.detail, "candidate_missing") !== String(missing) ||
      (event.status === "completed" && missing > 0)) {
    throw new Error("CLOSE producer field receipts disagree with the committed coverage counts");
  }
}

function readDecisionInputs(db, date, cutoff) {
  let inputs;
  const source = buildCandidateDecisionSourceFromDatabase(db, date, new Date(cutoff), cutoff, (value) => { inputs = value; });
  return { inputs, source };
}

function hashInputProof(proof) {
  return createHash("sha256").update(JSON.stringify(proof, normalizedInputs), "utf8").digest("hex");
}

function readInitialInputs(db, date, cutoff, sourceEvent, selectorRevision) {
  const { inputs, source } = readDecisionInputs(db, date, cutoff);
  return { source, sha256: hashInputProof({ version: 1, phase: "INITIAL", date, cutoff, selectorRevision, sourceEvent, inputs, source }) };
}

function readCloseInputs(db, date, cutoff, sourceEvent, selectorRevision, initialDecisionId) {
  const manifest = detailField(sourceEvent.detail, "candidate_field_receipts");
  if (!manifest) throw new Error("CLOSE source event is missing producer field receipts");
  const coverage = JSON.parse(manifest);
  const { inputs, source } = readDecisionInputs(db, date, cutoff);
  const codes = source.population.map((row) => row.stock_code).filter((code) => /^\d{6}$/.test(code)).sort();
  compareCloseFieldReceipts(coverage, inputs, codes, sourceEvent);
  const sha256 = hashInputProof({
    version: 1, date, cutoff, selectorRevision, initialDecisionId, sourceEvent, coverage, inputs, source,
  });
  return { source, sha256 };
}

function readCloseInitial(ledgerPath, date, cutoff) {
  const prior = existsSync(ledgerPath) ? readCandidateDecision(ledgerPath, date, "INITIAL") : null;
  return prior?.origin === "CAPTURED" && instantMicros(prior.decision_as_of, "INITIAL decision_as_of") <=
    instantMicros(cutoff, "CLOSE decision_as_of") ? prior : null;
}

async function candidateSelectorRevision() {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: projectRoot, encoding: "utf8" }).trim();
  const selectorSourceHash = await fileHash(resolve(projectRoot, "web/src/server/candidate-evidence.ts"));
  return `git:${head}:candidate-evidence:${selectorSourceHash}`;
}

async function prepareDecisionProof(phase, databasePath, ledgerPath, date, cutoff, eventId) {
  if (relative(resolve(projectRoot, "data/stock_monitor.db"), resolve(databasePath)) !== "" ||
      !isTradingBusinessDay(date) || kstDate(cutoff) !== date || !Number.isSafeInteger(eventId) || eventId < 1) {
    throw new Error(`Invalid ${phase} producer proof request`);
  }
  const selectorRevision = await candidateSelectorRevision();
  const { db } = openCandidateDecisionSnapshot(databasePath);
  try {
    const sourceEvent = db.prepare(`
      SELECT id, event_time, component, event_type, status, business_date, detail
      FROM operation_events
      WHERE id = ? AND business_date = ?
    `).get(eventId, date);
    if (!sourceEvent || kstDate(sourceEvent.event_time) !== date ||
        instantMicros(sourceEvent.event_time, "producer event") > instantMicros(cutoff, `${phase} cutoff`)) {
      throw new Error(`Missing committed producer event before the ${phase} cutoff`);
    }
    if (phase === "INITIAL") {
      if (sourceEvent.component !== "poll" || sourceEvent.event_type !== "manual-poll" || sourceEvent.status !== "success") {
        throw new Error("Missing committed Poll before the INITIAL cutoff");
      }
      return { sha256: readInitialInputs(db, date, cutoff, sourceEvent, selectorRevision).sha256 };
    }
    if (sourceEvent.component !== "toss-market-context" || sourceEvent.event_type !== "capture" ||
        !["completed", "partial"].includes(sourceEvent.status)) {
      throw new Error("Missing committed Toss capture before the CLOSE cutoff");
    }
    const initialDecisionId = readCloseInitial(ledgerPath, date, cutoff)?.decision_id ?? null;
    const { sha256 } = readCloseInputs(db, date, cutoff, sourceEvent, selectorRevision, initialDecisionId);
    return { sha256, initial_decision_id: initialDecisionId };
  } finally {
    db.close();
  }
}

export function validateCapturedCandidateSource(source, phase, { detail, source: sourceEvent }, initial = null) {
  const { summary_count: summaryCount } = detail;
  const codedCount = source.population.length;
  if (codedCount + source.excluded_missing_code_count !== summaryCount) {
    throw new Error("Candidate population at the cutoff does not match the committed summaries");
  }
  if (phase === "INITIAL") {
    if (summaryCount === 0 && detail.empty_population_confirmed !== true) {
      throw new Error("An empty candidate population requires confirmed source coverage");
    }
    if (source.top2.length === 0 && (detail.api_item_parse_errors !== 0 || detail.api_response_unverified !== false)) {
      throw new Error("An empty INITIAL result cannot be confirmed with incomplete report collection");
    }
    return source;
  }
  const coverage = String(sourceEvent.detail ?? "");
  const targets = coverage.match(/(?:^|;\s*)candidate_targets=(\d+)(?=;|$)/);
  const missing = coverage.match(/(?:^|;\s*)candidate_missing=(\d+)(?=;|$)/);
  const targetCount = targets ? Number(targets[1]) : -1;
  const missingCount = missing ? Number(missing[1]) : -1;
  const supportedStocks = source.population.filter(({ stock_code }) => /^\d{6}$/.test(stock_code));
  const coveredCount = supportedStocks.filter(({ receipts }) =>
    receipts.some(({ reference }) => reference.startsWith("toss-baseline:")) &&
    ["외국인", "기관"].every((group) => receipts.some(({ reference }) =>
      reference.startsWith("toss-flow:") && reference.endsWith(":" + group)))).length;
  if (targetCount !== supportedStocks.length || missingCount < 0 || missingCount > targetCount ||
      coveredCount < targetCount - missingCount) {
    throw new Error("CLOSE reassessment evidence no longer matches committed coverage");
  }
  if (source.close_top2?.length) return source;
  if (summaryCount === 0 && !(initial?.origin === "CAPTURED" &&
      initial.data_completeness?.reports === "COMPLETE" &&
      initial.population.length === 0 && initial.excluded_missing_code_count === 0)) {
    throw new Error("An empty CLOSE population requires a verified same-day INITIAL record");
  }
  if (targetCount !== codedCount || missingCount !== 0 || (codedCount > 0 && source.close_top2 === null)) {
    throw new Error("CLOSE reassessment evidence is missing for an empty result");
  }
  return { ...source, close_top2: [] };
}

function dataCompleteness(source, phase, sourceEvent, triggerDetail, emptyInitial) {
  const population = source.population;
  const parseErrors = triggerDetail?.api_item_parse_errors;
  const reports = Number.isInteger(parseErrors) && parseErrors > 0 ? "PARTIAL"
    : Number.isInteger(parseErrors) ? population.every((row) => row.receipts.some((receipt) => receipt.kind === "REPORT")) ? "COMPLETE" : "PARTIAL"
      : emptyInitial?.data_completeness?.reports ?? "PARTIAL";
  const newsStatuses = population.map((row) => row.news_collection_status ?? (row.news_complete ? "COMPLETE" : "NOT_RECORDED"));
  let news = newsStatuses.every((status) => status === "NOT_RECORDED") ? "NOT_RECORDED"
    : newsStatuses.every((status) => status === "COMPLETE") ? "COMPLETE" : "PARTIAL";
  if (triggerDetail && ["partial", "failed"].includes(triggerDetail.after_close_news_status)) news = "PARTIAL";
  const priceRows = population.map((row) => row.receipts.some((receipt) =>
    receipt.kind === "PRICE" && /^(?:toss-price|toss-baseline):/.test(receipt.reference)));
  const flowRows = population.map((row) => row.receipts.some((receipt) =>
    receipt.kind === "FLOW" && receipt.reference.startsWith("toss-flow:")));
  const coverage = (values) => values.some(Boolean) ? values.every(Boolean) ? "COMPLETE" : "PARTIAL" : "NOT_RECORDED";
  return {
    reports,
    news,
    toss_price: coverage(priceRows),
    toss_flow: coverage(flowRows),
    close_snapshot: phase === "INITIAL" ? "NOT_RECORDED" : sourceEvent.status === "completed" ? "COMPLETE" : "PARTIAL",
  };
}

function initialComparison(initial, closeTop2) {
  if (!initial) {
    return {
      initial_decision_id: null,
      status: "INITIAL_MISSING",
      initial_top2: null,
      close_top2: closeTop2,
      added: [],
      removed: [],
      order_changed: false,
    };
  }
  return {
    initial_decision_id: initial.decision_id,
    status: "COMPARED",
    initial_top2: [...initial.top2],
    close_top2: closeTop2,
    added: closeTop2.filter((code) => !initial.top2.includes(code)),
    removed: initial.top2.filter((code) => !closeTop2.includes(code)),
    order_changed: JSON.stringify(initial.top2.filter((code) => closeTop2.includes(code))) !==
      JSON.stringify(closeTop2.filter((code) => initial.top2.includes(code))),
  };
}

function captureLockPath(ledgerPath, date, phase) {
  const directory = join(ledgerPath, ".locks");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return join(directory, `${date}-${phase}.sqlite`);
}

function captureAttemptPath(ledgerPath, date, phase, eventId) {
  const directory = join(ledgerPath, ".attempts", date, phase);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return join(directory, `${eventId ?? "manual"}.json`);
}

export function writeCaptureAttempt(ledgerPath, date, phase, eventId, status, attemptId, details = {}) {
  const path = captureAttemptPath(ledgerPath, date, phase, eventId);
  let previousStatus = null;
  let startedAt;
  if (existsSync(path)) {
    const previous = JSON.parse(readFileSync(path, "utf8"));
    if (previous.business_date !== date || previous.phase !== phase || previous.event_id !== eventId ||
        typeof previous.status !== "string") {
      throw new Error("Candidate capture attempt record is corrupt");
    }
    previousStatus = previous.status === "RUNNING"
      ? previous.attempt_id === attemptId ? previous.previous_status ?? null : "INTERRUPTED"
      : previous.status === "QUEUED" ? "INTERRUPTED" : previous.status;
    if (previous.attempt_id === attemptId && previous.status === "RUNNING") {
      startedAt = previous.started_at ?? previous.updated_at;
    }
  }
  const updatedAt = new Date().toISOString();
  const initialTiming = status === "RUNNING"
    ? { started_at: updatedAt }
    : { started_at: startedAt, completed_at: updatedAt };
  const state = {
    schema_version: 1,
    business_date: date,
    phase,
    event_id: eventId,
    attempt_id: attemptId,
    status,
    updated_at: updatedAt,
    ...(phase === "INITIAL" ? initialTiming : {}),
    ...(previousStatus ? { previous_status: previousStatus } : {}),
    ...details,
  };
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const handle = openSync(temporaryPath, "wx", 0o600);
  try {
    writeFileSync(handle, `${JSON.stringify(state)}\n`, "utf8");
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  try {
    renameSync(temporaryPath, path);
  } catch (error) {
    if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    throw error;
  }
  return state;
}

function finishPublishedAttempt(ledgerPath, options, decision, attemptId) {
  try {
    writeCaptureAttempt(ledgerPath, options.date, options.phase, options.eventId, decision.capture_outcome ?? "COMPLETE", attemptId, {
      decision_id: decision.decision_id, trigger_event_id: options.eventId,
    });
    return {};
  } catch (error) {
    const attempt_error = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Candidate decision ${decision.decision_id} is published. Final attempt receipt failed: ${attempt_error}\n`);
    return { attempt_error };
  }
}

export async function withCandidateDecisionCaptureLock(ledgerPath, date, phase, action) {
  mkdirSync(ledgerPath, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(captureLockPath(ledgerPath, date, phase), { timeout: SQLITE_TIMEOUT_MS });
  try {
    lock.exec("BEGIN IMMEDIATE");
    return await action();
  } finally {
    if (lock.isTransaction) lock.exec("ROLLBACK");
    lock.close();
  }
}

export async function captureCandidateDecision(argv) {
  const options = parseCaptureArguments(argv);
  if (options.help) return { help: "--db PATH --ledger PATH --date YYYY-MM-DD --phase INITIAL|CLOSE [--record --require-event --event-id ID] [--close-observation CODE --closure-reason TEXT]" };
  const databasePath = resolve(projectRoot, options.db);
  const ledgerPath = resolve(projectRoot, options.ledger);
  const backupRelativePath = relative(resolve(databasePath, "..", "backups"), ledgerPath);
  if (relative(databasePath, ledgerPath) === "" ||
      (!isAbsolute(backupRelativePath) && backupRelativePath !== ".." && !backupRelativePath.startsWith(`..${sep}`))) {
    throw new Error("Decision ledger must be stored separately from the database and backups");
  }
  const developmentDatabase = resolve(projectRoot, "data/stock_monitor.db");
  if (options.record && relative(developmentDatabase, databasePath) !== "") {
    throw new Error("CAPTURED decisions may only use the DESK development database");
  }
  if (!options.record && options.closedObservations.length) {
    throw new Error("Observation closure requires an explicit CAPTURED action");
  }
  if (options.record && !options.requireEvent && !options.closedObservations.length) {
    throw new Error("A captured decision requires a completed producer readiness event");
  }
  if (options.closedObservations.length && !options.requireEvent) {
    const receivedAt = new Date().toISOString();
    const closures = options.closedObservations.map((observation) => writeCandidateObservationClosure(ledgerPath, {
      business_date: options.date,
      stock_code: observation.stock_code,
      reason: observation.reason,
      received_at: receivedAt,
    }));
    return { origin: "CAPTURED", business_date: options.date, phase: "CLOSE", closures };
  }

  return withCandidateDecisionCaptureLock(ledgerPath, options.date, options.phase, async () => {
    const attemptId = options.record ? randomUUID() : null;
    if (options.record) writeCaptureAttempt(ledgerPath, options.date, options.phase, options.eventId, "RUNNING", attemptId);
    let published = false;
    try {
      if (options.requireEvent) {
        const sameTrigger = readCandidateDecisionForTrigger(ledgerPath, options.date, options.phase, options.eventId);
        if (sameTrigger) {
          published = true;
          return {
            status: "existing", decision_id: sameTrigger.decision_id, capture_outcome: sameTrigger.capture_outcome ?? null,
            ...finishPublishedAttempt(ledgerPath, options, sameTrigger, attemptId),
          };
        }
        if (!isTradingBusinessDay(options.date)) {
          const outcome = writeCaptureAttempt(ledgerPath, options.date, options.phase, options.eventId, "BLOCKED_CALENDAR", attemptId, {
            reason: isTradingCalendarDateSupported(options.date)
              ? "Date is a weekend or a market closure."
              : "Trading calendar year is unapproved.",
          });
          return { status: "blocked", outcome, business_date: options.date, phase: options.phase };
        }
      }
      const { db, capturedAt } = openCandidateDecisionSnapshot(databasePath, { requireWal: options.record });
      let source;
      let eventReference = null;
      let triggerReference = null;
      let decisionAsOf = null;
      let sourceEvent = null;
      let triggerDetail = null;
      let initial = null;
      let skippedDecision = null;
      let selectorRevision = null;
      let captureInputHash = null;
      try {
        if (options.record && kstDate(capturedAt) !== options.date) {
          throw new Error("A CAPTURED decision must use today's KST business date");
        }
        if (!options.record && !db.prepare("SELECT 1 AS present FROM daily_stock_summaries WHERE business_date = ? LIMIT 1").get(options.date)) {
          throw new Error(`No stored candidate evidence exists for ${options.date}`);
        } else {
          const events = captureTriggerReference(db, options, capturedAt);
          if (options.record && !events) throw new Error("Captured decision requires a completed producer readiness event");
          if (events) {
            triggerReference = events.trigger;
            sourceEvent = events.source;
            triggerDetail = events.detail ?? null;
            decisionAsOf = events.trigger.event_time;
            eventReference = events.source;
            const prior = readCandidateDecision(ledgerPath, options.date, options.phase);
            if (prior?.origin === "CAPTURED") skippedDecision = prior;
          }
          if (!skippedDecision) {
            if (events) assertSummariesMatchTrigger(db, options.date, events);
            if (events) {
              const isClose = options.phase === "CLOSE";
              const proof = isClose ? triggerDetail.close_input_proof : triggerDetail.initial_input_proof;
              if (!proof || !/^[a-f0-9]{64}$/.test(proof.sha256) ||
                  (isClose && !(proof.initial_decision_id === null || /^[a-f0-9]{64}$/.test(proof.initial_decision_id)))) {
                throw new Error(`${options.phase} readiness event lacks a valid producer input proof`);
              }
              selectorRevision = await candidateSelectorRevision();
              const frozen = isClose
                ? readCloseInputs(db, options.date, decisionAsOf, sourceEvent, selectorRevision, proof.initial_decision_id)
                : readInitialInputs(db, options.date, decisionAsOf, events.pollEvent, selectorRevision);
              if (frozen.sha256 !== proof.sha256) throw new Error(`${options.phase} inputs differ from the producer readiness proof`);
              captureInputHash = frozen.sha256;
              source = frozen.source;
              if (isClose && proof.initial_decision_id !== null) {
                initial = readCloseInitial(ledgerPath, options.date, decisionAsOf);
                if (initial?.decision_id !== proof.initial_decision_id) {
                  throw new Error("CLOSE cannot recover the INITIAL decision referenced by producer readiness");
                }
              }
            } else {
              source = buildCandidateDecisionSourceFromDatabase(db, options.date, new Date(capturedAt));
            }
            if (events) source = validateCapturedCandidateSource(source, options.phase, events, initial);
          }
        }
      } finally {
        db.exec("ROLLBACK");
        db.close();
      }
      if (skippedDecision) {
        if (options.record) writeCaptureAttempt(
          ledgerPath,
          options.date,
          options.phase,
          options.eventId,
          "SKIPPED_ALREADY_CAPTURED",
          attemptId,
          {
            decision_id: skippedDecision.decision_id,
            trigger_event_id: Number(triggerReference.id),
          },
        );
        return {
          status: "skipped",
          decision_id: skippedDecision.decision_id,
          capture_outcome: skippedDecision.capture_outcome ?? null,
        };
      }
      const emptyInitial = triggerDetail?.summary_count === 0 ? initial : null;
      const completeness = options.record ? dataCompleteness(source, options.phase, sourceEvent, triggerDetail, emptyInitial) : null;
      const captureOutcome = options.record && (sourceEvent?.status === "partial" ||
        Object.values(completeness).some((status) => status === "PARTIAL")) ? "PARTIAL" : "COMPLETE";
      const comparison = options.record && options.phase === "CLOSE"
        ? { initial_comparison: initialComparison(initial, source.close_top2) }
        : {};
      const sealed = sealCandidateDecision({
        ...source,
        business_date: options.date,
        phase: options.phase,
        origin: options.record ? "CAPTURED" : "RECONSTRUCTED",
        captured_at: decisionAsOf ?? capturedAt,
        decision_as_of: decisionAsOf,
        policy_version: CANDIDATE_SELECTION_POLICY_VERSION,
        selector_revision: options.record ? selectorRevision : null,
        closed_observations: [],
        ...(options.record ? {
          capture_outcome: captureOutcome,
          data_completeness: completeness,
          capture_event_reference: {
            event_id: Number(eventReference.id),
            component: String(eventReference.component),
            event_type: String(eventReference.event_type),
            status: String(eventReference.status),
            event_time: String(eventReference.event_time),
          },
          capture_trigger_event_reference: {
            event_id: Number(triggerReference.id),
            component: String(triggerReference.component),
            event_type: String(triggerReference.event_type),
            status: String(triggerReference.status),
            event_time: String(triggerReference.event_time),
          },
        } : {}),
        ...comparison,
        ...(captureInputHash ? {
          [options.phase === "CLOSE" ? "close_input_sha256" : "initial_input_sha256"]: captureInputHash,
        } : {}),
      });
      const write = writeCandidateDecision(ledgerPath, sealed);
      published = true;
      if (write.cleanup_error) process.stderr.write(`Candidate decision ${sealed.decision_id} is published. Temporary file cleanup failed: ${write.cleanup_error}\n`);
      const captured = {
        ...write,
        origin: sealed.origin,
        business_date: options.date,
        phase: options.phase,
        captured_at: sealed.captured_at,
        decision_as_of: decisionAsOf,
        capture_outcome: sealed.capture_outcome ?? null,
        data_completeness: sealed.data_completeness ?? null,
        decision_id: sealed.decision_id,
        input_hash: sealed.input_hash,
        result_hash: sealed.result_hash,
        candidate_count: sealed.population.length,
        top2: sealed.top2,
        close_top2: sealed.close_top2,
        ...(options.record ? finishPublishedAttempt(ledgerPath, options, sealed, attemptId) : {}),
      };
      return captured;
    } catch (error) {
      if (options.record && !published) writeCaptureAttempt(
        ledgerPath,
        options.date,
        options.phase,
        options.eventId,
        "FAILED",
        attemptId,
        { error: error instanceof Error ? error.message : "Candidate decision capture failed" },
      );
      throw error;
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (["--prepare-initial", "--prepare-close"].includes(process.argv[2])) {
      const phase = process.argv[2] === "--prepare-close" ? "CLOSE" : "INITIAL";
      const [database, ledger, date, cutoff, eventId, ...extra] = process.argv.slice(3);
      if (!database || !ledger || !date || !cutoff || !/^\d+$/.test(eventId ?? "") || extra.length) {
        throw new Error(`Usage: ${process.argv[2]} DATABASE LEDGER DATE CUTOFF SOURCE_EVENT_ID`);
      }
      process.stdout.write(`${JSON.stringify(await prepareDecisionProof(phase, database, ledger, date, cutoff, Number(eventId)))}\n`);
    } else {
      if (process.argv.includes("--require-event")) process.stderr.write(`Candidate capture worker started (pid=${process.pid}).\n`);
      const result = await captureCandidateDecision(process.argv.slice(2));
      if (result.help) process.stdout.write(`${result.help}\n`);
      else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "Candidate decision capture failed"}\n`);
    process.exitCode = 1;
  }
}

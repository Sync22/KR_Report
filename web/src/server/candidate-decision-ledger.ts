import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";

import type {
  CandidateDataCompletenessStatus,
  CandidateDecision,
  CandidateDecisionInput,
  CandidateInitialComparison,
} from "../domain/candidate-decision.ts";
import { isBusinessDate } from "../domain/daily.ts";

type DecisionPhase = "INITIAL" | "CLOSE";

type CandidateObservationClosure = {
  business_date: string;
  stock_code: string;
  reason: string;
  received_at: string;
};

type CandidateObservationClosureRecord = CandidateObservationClosure & {
  schema_version: 1;
  closure_id: string;
  source: "EXPLICIT_OPERATOR";
};

function canonical(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Decision contains a non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(",")}]`;
  if (typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError("Decision must contain only plain JSON values");
  }
  return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => {
    const item = (value as Record<string, unknown>)[key];
    if (item === undefined) throw new TypeError(`Decision contains an undefined value at ${key}`);
    return `${JSON.stringify(key)}:${canonical(item)}`;
  }).join(",")}}`;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function candidateObservationId(initialDecisionId: string, stockCode: string): string {
  return sha256(canonical({ decision_id: initialDecisionId, stock_code: stockCode }));
}

function offsetMicros(value: unknown, label: string): bigint {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new TypeError(`${label} must include an offset and at most six fractional digits`);
  }
  if (!isBusinessDate(value.slice(0, 10))) throw new TypeError(`${label} contains an invalid date`);
  const [wallTime, fraction = "", offset] = value.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/)!.slice(1);
  const whole = Date.parse(`${wallTime}${offset}`);
  if (!Number.isFinite(whole)) throw new TypeError(`${label} is invalid`);
  return BigInt(whole) * BigInt(1000) + BigInt(fraction.padEnd(6, "0"));
}

function kstDate(value: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(value));
  const part = (name: string) => parts.find((item) => item.type === name)?.value ?? "00";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function assertPublicationPrecision(value: unknown): void {
  if (Array.isArray(value)) {
    value.forEach(assertPublicationPrecision);
    return;
  }
  if (value === null || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  const publishedAt = record.published_at;
  const dateOnly = typeof publishedAt === "string" && /^\d{4}-\d{2}-\d{2}T00:00:00(?:\.0{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(publishedAt);
  if (record.publication_time_precision !== undefined) {
    if (typeof publishedAt !== "string") throw new TypeError("Publication precision requires a published_at value");
    if ((record.publication_time_precision === "DATE_ONLY") !== dateOnly ||
      !["DATE_ONLY", "SOURCE_TIMESTAMP"].includes(String(record.publication_time_precision))) {
      throw new TypeError("Publication time precision does not match its source timestamp");
    }
  }
  if (typeof publishedAt === "string" && typeof record.received_at === "string") {
    const published = offsetMicros(publishedAt, "published_at");
    const received = offsetMicros(record.received_at, "received_at");
    if (dateOnly || record.publication_time_precision === "DATE_ONLY") {
      if (kstDate(publishedAt) > kstDate(record.received_at)) throw new TypeError("Publication date follows its receipt date");
    } else if (published > received) {
      throw new TypeError("Publication time follows its receipt time");
    }
  }
  Object.values(record).forEach(assertPublicationPrecision);
}

function assertDecisionInput(input: CandidateDecisionInput): void {
  if (!input || !isBusinessDate(input.business_date) ||
    (input.phase !== "INITIAL" && input.phase !== "CLOSE")) {
    throw new TypeError("Decision date or phase is invalid");
  }
  if (input.origin !== "CAPTURED" && input.origin !== "RECONSTRUCTED") {
    throw new TypeError("Decision origin is invalid");
  }
  if (input.origin === "RECONSTRUCTED" && input.decision_as_of !== null) {
    throw new TypeError("Reconstructed decisions cannot claim a historical decision_as_of");
  }
  if (typeof input.policy_version !== "string" || !input.policy_version.trim()) {
    throw new TypeError("Decision selection policy version is required");
  }
  if (input.origin === "CAPTURED" && (typeof input.selector_revision !== "string" || !input.selector_revision.trim())) {
    throw new TypeError("Captured decisions require a selector revision");
  }
  if (input.initial_input_sha256 !== undefined && (input.origin !== "CAPTURED" || input.phase !== "INITIAL" ||
      !input.capture_trigger_event_reference || !/^[a-f0-9]{64}$/.test(input.initial_input_sha256))) {
    throw new TypeError("INITIAL input proof is invalid");
  }
  if (input.close_input_sha256 !== undefined && (input.origin !== "CAPTURED" || input.phase !== "CLOSE" ||
      !input.capture_trigger_event_reference || !/^[a-f0-9]{64}$/.test(input.close_input_sha256))) {
    throw new TypeError("CLOSE input proof is invalid");
  }
  if (input.capture_outcome !== undefined || input.data_completeness !== undefined ||
      input.capture_event_reference !== undefined || input.capture_trigger_event_reference !== undefined || input.initial_comparison !== undefined) {
    const statuses: CandidateDataCompletenessStatus[] = ["COMPLETE", "PARTIAL", "NOT_RECORDED"];
    const completeness = input.data_completeness;
    if (input.origin !== "CAPTURED" || (input.capture_outcome !== "COMPLETE" && input.capture_outcome !== "PARTIAL") ||
      !completeness || Object.keys(completeness).sort().join(",") !== "close_snapshot,news,reports,toss_flow,toss_price" ||
      Object.values(completeness).some((status) => !statuses.includes(status)) ||
      !input.capture_event_reference || !input.capture_trigger_event_reference || !input.decision_as_of) {
      throw new TypeError("Captured decision outcome and data completeness are invalid");
    }
    const event = input.capture_event_reference;
    const trigger = input.capture_trigger_event_reference;
    for (const [label, reference] of [["capture_event_reference", event], ["capture_trigger_event_reference", trigger]] as const) {
      if (!Number.isSafeInteger(reference.event_id) || reference.event_id < 1 || !reference.component.trim() ||
        !reference.event_type.trim() || !reference.status.trim()) throw new TypeError(`${label} is invalid`);
      offsetMicros(reference.event_time, `${label}.event_time`);
    }
    const decisionAsOf = offsetMicros(input.decision_as_of, "decision_as_of");
    const triggerTime = offsetMicros(trigger.event_time, "capture_trigger_event_reference.event_time");
    if (offsetMicros(event.event_time, "capture_event_reference.event_time") > decisionAsOf ||
      triggerTime !== decisionAsOf || kstDate(event.event_time) !== input.business_date ||
      kstDate(trigger.event_time) !== input.business_date) {
      throw new TypeError("Captured source and trigger events must precede the decision cutoff on its business date");
    }
    if (input.phase === "INITIAL") {
      if (event.component !== "poll" || event.event_type !== "candidate-decision-ready" || event.status !== "success" ||
        canonical(event) !== canonical(trigger) ||
        completeness.close_snapshot !== "NOT_RECORDED" || input.initial_comparison !== undefined) {
        throw new TypeError("INITIAL capture event or completeness is inconsistent");
      }
    } else if (event.component !== "toss-market-context" || event.event_type !== "capture" ||
      !["completed", "partial"].includes(event.status) ||
      trigger.component !== "candidate-decision" || trigger.event_type !== "capture-ready" || trigger.status !== "success" ||
      completeness.close_snapshot !== (event.status === "completed" ? "COMPLETE" : "PARTIAL") ||
      (event.status === "partial" && input.capture_outcome !== "PARTIAL")) {
      throw new TypeError("CLOSE capture event or completeness is inconsistent");
    }
  }
  if (input.phase === "CLOSE" && input.capture_outcome !== undefined) {
    const comparison = input.initial_comparison;
    const emptyComparison: CandidateInitialComparison = {
      initial_decision_id: null,
      status: "INITIAL_MISSING",
      initial_top2: null,
      close_top2: input.close_top2 ?? [],
      added: [],
      removed: [],
      order_changed: false,
    };
    if (!comparison) throw new TypeError("Schema 2 CLOSE decision requires an initial comparison result");
    const base = { ...emptyComparison, ...comparison };
    if (!Array.isArray(base.close_top2) || base.close_top2.length > 2 || new Set(base.close_top2).size !== base.close_top2.length ||
      !input.close_top2 || canonical(base.close_top2) !== canonical(input.close_top2)) {
      throw new TypeError("CLOSE comparison does not match its close reassessment");
    }
    if (base.status === "INITIAL_MISSING") {
      if (base.initial_decision_id !== null || base.initial_top2 !== null || base.added.length || base.removed.length || base.order_changed) {
        throw new TypeError("Missing INITIAL comparison must not claim a candidate difference");
      }
    } else if (base.status !== "COMPARED" || !base.initial_decision_id || !/^[a-f0-9]{64}$/.test(base.initial_decision_id) ||
      !Array.isArray(base.initial_top2) || base.initial_top2.length > 2 || new Set(base.initial_top2).size !== base.initial_top2.length) {
      throw new TypeError("CLOSE comparison has an invalid INITIAL reference");
    } else {
      const initial = base.initial_top2;
      const closing = base.close_top2;
      const expected: CandidateInitialComparison = {
        initial_decision_id: base.initial_decision_id,
        status: "COMPARED",
        initial_top2: initial,
        close_top2: closing,
        added: closing.filter((code) => !initial.includes(code)),
        removed: initial.filter((code) => !closing.includes(code)),
        order_changed: canonical(initial.filter((code) => closing.includes(code))) !==
          canonical(closing.filter((code) => initial.includes(code))),
      };
      if (canonical(base) !== canonical(expected)) throw new TypeError("CLOSE candidate difference is inconsistent");
    }
    if (base.status === "INITIAL_MISSING" && canonical(base) !== canonical(emptyComparison)) {
      throw new TypeError("Missing INITIAL comparison has unexpected fields");
    }
  }
  if (!Array.isArray(input.top2) || input.top2.length > 2 || new Set(input.top2).size !== input.top2.length ||
    !Array.isArray(input.population) || !Array.isArray(input.closed_observations) ||
    !Number.isInteger(input.excluded_missing_code_count) || input.excluded_missing_code_count < 0 ||
    !["regular_session_news_cohort", "stored_candidate_evidence"].includes(input.selection_basis)) {
    throw new TypeError("Decision candidate population or selected cohort is invalid");
  }
  const codes = new Set<string>();
  for (const row of input.population) {
    if (!row.stock_code.trim() || codes.has(row.stock_code)) throw new TypeError("Decision population has a missing or duplicate stock code");
    codes.add(row.stock_code);
    if (input.origin === "CAPTURED" && (!row.sort_tuple || row.sort_tuple.stock_code !== row.stock_code)) {
      throw new TypeError("Captured candidates require their exact selector sort tuple");
    }
  }
  if (input.top2.some((code) => !codes.has(code)) ||
    (input.close_top2 !== null && (input.close_top2.length > 2 || new Set(input.close_top2).size !== input.close_top2.length || input.close_top2.some((code) => !codes.has(code))))) {
    throw new TypeError("Selected candidate is outside the frozen population");
  }
  if (input.phase === "CLOSE" && input.close_top2 === null) throw new TypeError("Close decision requires a stored close reassessment");
  if (input.origin === "RECONSTRUCTED" && input.closed_observations.length) throw new TypeError("Reconstructed decisions cannot record an observation closure");
  const capturedAt = offsetMicros(input.captured_at, "captured_at");
  assertPublicationPrecision(input.population);
  const closedReceiptTimes = input.closed_observations.map((observation) => {
    if (!observation.stock_code.trim() || !observation.reason.trim()) {
      throw new TypeError("Closed observation requires a stock code and reason");
    }
    return offsetMicros(observation.received_at, "closed_observation.received_at");
  });
  if (input.decision_as_of !== null) {
    const decisionAsOf = offsetMicros(input.decision_as_of, "decision_as_of");
    if (input.origin === "CAPTURED" && input.capture_outcome === undefined && decisionAsOf !== capturedAt) {
      throw new TypeError("Legacy captured decision_as_of must equal captured_at");
    }
    if (input.origin === "CAPTURED" && decisionAsOf > capturedAt) {
      throw new TypeError("Captured decision_as_of cannot follow captured_at");
    }
    if (input.origin === "CAPTURED" && kstDate(input.decision_as_of) !== input.business_date) {
      throw new TypeError("Captured decision must be on its business date in KST");
    }
    if (input.selection_event_at !== null) {
      if (offsetMicros(input.selection_event_at, "selection_event_at") > decisionAsOf) {
        throw new TypeError("Selection event occurs after decision_as_of");
      }
    }
    for (const receiptTime of closedReceiptTimes) {
      if (receiptTime > decisionAsOf) {
        throw new TypeError("Closed observation arrives after decision_as_of");
      }
    }
    if (input.origin === "CAPTURED") {
      const verifyReceiptTimes = (value: unknown, key = ""): void => {
        if (Array.isArray(value)) {
          value.forEach((item) => verifyReceiptTimes(item, key));
        } else if (value !== null && typeof value === "object") {
          for (const [child, item] of Object.entries(value)) verifyReceiptTimes(item, child);
        } else if (key === "received_at" && value === null) {
          throw new TypeError("Captured evidence requires received_at");
        } else if (typeof value === "string" && /(?:_at|_time|timestamp)$/i.test(key)) {
          if (offsetMicros(value, key) > decisionAsOf) throw new TypeError(`${key} arrives after decision_as_of`);
        }
      };
      verifyReceiptTimes(input.population);
    }
  } else if (input.origin === "CAPTURED") {
    throw new TypeError("Captured decision requires decision_as_of");
  }
  canonical(input);
}

function resultProjection(input: CandidateDecisionInput): Record<string, unknown> {
  return {
    phase: input.phase,
    selection_basis: input.selection_basis,
    selected_top2: input.phase === "INITIAL" ? input.top2 : input.close_top2,
    top2: input.top2,
    close_top2: input.close_top2,
    population: input.population,
    excluded_missing_code_count: input.excluded_missing_code_count,
    closed_observations: input.closed_observations,
    ...(input.capture_outcome ? { capture_outcome: input.capture_outcome } : {}),
    ...(input.data_completeness ? { data_completeness: input.data_completeness } : {}),
    ...(input.capture_event_reference ? { capture_event_reference: input.capture_event_reference } : {}),
    ...(input.capture_trigger_event_reference ? { capture_trigger_event_reference: input.capture_trigger_event_reference } : {}),
    ...(input.initial_comparison ? { initial_comparison: input.initial_comparison } : {}),
  };
}

export function sealCandidateDecision(input: CandidateDecisionInput): CandidateDecision {
  assertDecisionInput(input);
  const inputHash = sha256(canonical(input));
  const resultHash = sha256(canonical(resultProjection(input)));
  const decisionId = sha256(canonical({
    business_date: input.business_date,
    phase: input.phase,
    decision_as_of: input.decision_as_of,
    input_hash: inputHash,
    result_hash: resultHash,
  }));
  const schema_version: 1 | 2 = input.capture_outcome === undefined ? 1 : 2;
  const decision = {
    schema_version,
    ...input,
    input_hash: inputHash,
    result_hash: resultHash,
    decision_id: decisionId,
  };
  const observations = input.phase === "INITIAL"
    ? input.top2.map((stock_code) => ({ stock_code, observation_id: candidateObservationId(decisionId, stock_code) }))
    : [];
  return { ...decision, observations };
}

function validateSealedDecision(value: unknown, date: string, phase: DecisionPhase): CandidateDecision {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Decision entry is not an object");
  const decision = value as CandidateDecision;
  if (![1, 2].includes(decision.schema_version) || decision.business_date !== date || decision.phase !== phase) {
    throw new Error("Decision ledger entry has a mismatched version, date or phase");
  }
  const { schema_version: _version, input_hash: _inputHash, result_hash: _resultHash, decision_id: _decisionId, observations: _observations, ...input } = decision;
  const expected = sealCandidateDecision(input);
  if (decision.schema_version !== expected.schema_version || decision.input_hash !== expected.input_hash || decision.result_hash !== expected.result_hash ||
    decision.decision_id !== expected.decision_id) throw new Error("Decision ledger entry failed its content hash");
  if (decision.observations !== undefined && canonical(decision.observations) !== canonical(expected.observations)) {
    throw new Error("Decision ledger observation identifiers failed validation");
  }
  if (decision.schema_version === 2 && decision.observations === undefined) {
    throw new Error("Schema 2 decision is missing observation identifiers");
  }
  return { ...decision, observations: expected.observations };
}

function decisionDirectory(ledgerDirectory: string, date: string, phase: DecisionPhase): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || (phase !== "INITIAL" && phase !== "CLOSE")) {
    throw new TypeError("Decision ledger date or phase is invalid");
  }
  return resolve(ledgerDirectory, date, phase);
}

function assertLedgerRoot(ledgerDirectory: string): void {
  let root;
  try {
    root = statSync(ledgerDirectory);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      throw new Error("Decision ledger root does not exist");
    }
    throw error;
  }
  if (!root.isDirectory()) throw new Error("Decision ledger root is not a directory");
}

function writeImmutableRecord(
  folder: string,
  id: string,
  content: string,
  validateExisting: (path: string) => void,
): { status: "written" | "existing"; path: string; cleanup_error?: string } {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, `${id}.json`);
  let temporary: string | undefined;
  let handle: number | undefined;
  let result: { status: "written" | "existing"; path: string; cleanup_error?: string } | undefined;
  let failure: unknown;
  let failed = false;
  try {
    if (existsSync(path)) {
      validateExisting(path);
      result = { status: "existing", path };
    } else {
      temporary = join(folder, `.${id}.${process.pid}.${randomUUID()}.tmp`);
      handle = openSync(temporary, "wx", 0o600);
      writeFileSync(handle, content, "utf8");
      fsyncSync(handle);
      closeSync(handle);
      handle = undefined;
      try {
        linkSync(temporary, path);
        result = { status: "written", path };
      } catch (error) {
        if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST") throw error;
        validateExisting(path);
        result = { status: "existing", path };
      }
    }
  } catch (error) {
    failure = error;
    failed = true;
  }
  if (handle !== undefined) {
    try {
      closeSync(handle);
    } catch (error) {
      if (!failed) {
        failure = error;
        failed = true;
      }
    }
  }
  if (temporary && existsSync(temporary)) {
    try {
      unlinkSync(temporary);
    } catch (error) {
      if (result) {
        result.cleanup_error = error && typeof error === "object" && "code" in error
          ? String(error.code)
          : error instanceof Error ? error.message : String(error);
      } else if (!failed) {
        failure = error;
        failed = true;
      }
    }
  }
  if (failed) throw failure;
  return result!;
}

function decisionDates(ledgerDirectory: string, throughDate?: string): string[] {
  return readdirSync(ledgerDirectory, { withFileTypes: true })
    .flatMap((entry) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.name)) return [];
      if (!entry.isDirectory() || !isBusinessDate(entry.name)) throw new Error("Decision ledger contains an invalid date directory");
      return !throughDate || entry.name <= throughDate ? [entry.name] : [];
    })
    .sort();
}

function closureDates(ledgerDirectory: string, throughDate?: string): string[] {
  const folder = resolve(ledgerDirectory, "observation-closures");
  try {
    if (!lstatSync(folder).isDirectory()) throw new Error("Observation closure path is not a directory");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  return readdirSync(folder, { withFileTypes: true })
    .flatMap((entry) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.name)) return [];
      if (!entry.isDirectory() || !isBusinessDate(entry.name)) throw new Error("Observation closure ledger contains an invalid date directory");
      return !throughDate || entry.name <= throughDate ? [entry.name] : [];
    })
    .sort();
}

function allLedgerDates(ledgerDirectory: string, throughDate?: string): string[] {
  return [...new Set([...decisionDates(ledgerDirectory, throughDate), ...closureDates(ledgerDirectory, throughDate)])].sort();
}

export function writeCandidateDecision(ledgerDirectory: string, decisionValue: CandidateDecision): {
  status: "written" | "existing";
  path: string;
  cleanup_error?: string;
} {
  const decision = validateSealedDecision(decisionValue, decisionValue.business_date, decisionValue.phase);
  const folder = decisionDirectory(ledgerDirectory, decision.business_date, decision.phase);
  const content = `${canonical(decision)}\n`;
  return writeImmutableRecord(folder, decision.decision_id, content, (path) => {
    const existing = validateSealedDecision(JSON.parse(readFileSync(path, "utf8")), decision.business_date, decision.phase);
    if (canonical(existing) !== canonical(decision)) throw new Error("Decision content-address collision");
  });
}

function sealObservationClosure(closure: CandidateObservationClosure): CandidateObservationClosureRecord {
  if (typeof closure.business_date !== "string" || !isBusinessDate(closure.business_date) ||
    typeof closure.stock_code !== "string" || !/^[A-Za-z0-9]{1,12}$/.test(closure.stock_code) ||
    typeof closure.reason !== "string" || !closure.reason.trim() || closure.reason.length > 500 ||
    typeof closure.received_at !== "string") {
    throw new TypeError("Observation closure is invalid");
  }
  offsetMicros(closure.received_at, "observation_closure.received_at");
  if (kstDate(closure.received_at) !== closure.business_date) throw new TypeError("Observation closure must use its business date");
  const content = { ...closure, schema_version: 1 as const, source: "EXPLICIT_OPERATOR" as const };
  return { ...content, closure_id: sha256(canonical(content)) };
}

function validateObservationClosure(value: unknown, date: string): CandidateObservationClosureRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Observation closure is not an object");
  const { closure_id: _closureId, ...closure } = value as CandidateObservationClosureRecord;
  const expected = sealObservationClosure(closure);
  if (expected.business_date !== date || (value as CandidateObservationClosureRecord).closure_id !== expected.closure_id) {
    throw new Error("Observation closure failed its content hash");
  }
  return expected;
}

export function writeCandidateObservationClosure(
  ledgerDirectory: string,
  closure: CandidateObservationClosure,
): { status: "written" | "existing"; path: string; cleanup_error?: string } {
  const sealed = sealObservationClosure(closure);
  const folder = resolve(ledgerDirectory, "observation-closures", sealed.business_date);
  return writeImmutableRecord(folder, sealed.closure_id, `${canonical(sealed)}\n`, (path) => {
    const existing = validateObservationClosure(JSON.parse(readFileSync(path, "utf8")), sealed.business_date);
    if (canonical(existing) !== canonical(sealed)) throw new Error("Observation closure content-address collision");
  });
}

function readDecisionRecords(ledgerDirectory: string, date: string, phase: DecisionPhase): CandidateDecision[] {
  assertLedgerRoot(ledgerDirectory);
  const folder = decisionDirectory(ledgerDirectory, date, phase);
  try {
    if (!lstatSync(folder).isDirectory()) throw new Error("Decision ledger phase path is not a directory");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  const filenames = readdirSync(folder).filter((name) => name.endsWith(".json")).sort();
  const decisions: CandidateDecision[] = [];
  for (const filename of filenames) {
    if (basename(filename) !== filename || !/^[a-f0-9]{64}\.json$/.test(filename)) {
      throw new Error("Decision ledger contains an invalid filename");
    }
    const path = join(folder, filename);
    if (!lstatSync(path).isFile()) throw new Error("Decision ledger entry is not a regular file");
    const decision = validateSealedDecision(JSON.parse(readFileSync(path, "utf8")), date, phase);
    if (filename !== `${decision.decision_id}.json`) throw new Error("Decision ledger filename does not match its content hash");
    decisions.push(decision);
  }
  return decisions;
}

function readObservationClosureRecords(ledgerDirectory: string, date: string): CandidateObservationClosureRecord[] {
  if (!isBusinessDate(date)) throw new TypeError("Observation closure date is invalid");
  const folder = resolve(ledgerDirectory, "observation-closures", date);
  try {
    if (!lstatSync(folder).isDirectory()) throw new Error("Observation closure date path is not a directory");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  const closures: CandidateObservationClosureRecord[] = [];
  for (const filename of readdirSync(folder).filter((name) => name.endsWith(".json")).sort()) {
    if (basename(filename) !== filename || !/^[a-f0-9]{64}\.json$/.test(filename)) {
      throw new Error("Observation closure ledger contains an invalid filename");
    }
    const path = join(folder, filename);
    if (!lstatSync(path).isFile()) throw new Error("Observation closure entry is not a regular file");
    const closure = validateObservationClosure(JSON.parse(readFileSync(path, "utf8")), date);
    if (filename !== `${closure.closure_id}.json`) throw new Error("Observation closure filename does not match its content hash");
    closures.push(closure);
  }
  return closures;
}

function selectedDecision(records: CandidateDecision[], phase: DecisionPhase): CandidateDecision | null {
  const captured = records.filter((decision) => decision.origin === "CAPTURED");
  const source = captured.length ? captured : [...records];
  source.sort((left, right) =>
    offsetMicros(left.decision_as_of ?? left.captured_at, "decision time") < offsetMicros(right.decision_as_of ?? right.captured_at, "decision time") ? -1 :
      offsetMicros(left.decision_as_of ?? left.captured_at, "decision time") > offsetMicros(right.decision_as_of ?? right.captured_at, "decision time") ? 1 :
        left.decision_id.localeCompare(right.decision_id));
  return phase === "INITIAL" && captured.length ? source[0] ?? null : source.at(-1) ?? null;
}

function observationClosures(
  records: CandidateDecision[],
  standalone: CandidateObservationClosureRecord[] = [],
): CandidateDecisionInput["closed_observations"] {
  const latest = new Map<string, CandidateDecisionInput["closed_observations"][number]>();
  const closures = [
    ...records.filter((decision) => decision.origin === "CAPTURED").flatMap((decision) => decision.closed_observations),
    ...standalone.map(({ stock_code, reason, received_at }) => ({ stock_code, reason, received_at })),
  ];
  for (const item of closures) {
    const prior = latest.get(item.stock_code);
    if (!prior || offsetMicros(item.received_at, "closure receipt") > offsetMicros(prior.received_at, "closure receipt")) {
      latest.set(item.stock_code, item);
    }
  }
  return [...latest.values()];
}

export function readCandidateDecision(ledgerDirectory: string, date: string, phase: DecisionPhase): CandidateDecision | null {
  return selectedDecision(readDecisionRecords(ledgerDirectory, date, phase), phase);
}

export function readCandidateDecisionForTrigger(
  ledgerDirectory: string,
  date: string,
  phase: DecisionPhase,
  eventId: number,
): CandidateDecision | null {
  if (!Number.isSafeInteger(eventId) || eventId < 1) throw new TypeError("Capture trigger event ID is invalid");
  const matches = readDecisionRecords(ledgerDirectory, date, phase)
    .filter((decision) => decision.capture_trigger_event_reference?.event_id === eventId);
  if (matches.length > 1) throw new Error("Decision ledger contains duplicate capture trigger records");
  return matches[0] ?? null;
}

export function readCandidateDecisionTimeline(ledgerDirectory: string, throughDate: string): {
  business_date: string;
  initial: CandidateDecision | null;
  close: CandidateDecision | null;
  closures: CandidateDecisionInput["closed_observations"];
}[] {
  if (!isBusinessDate(throughDate)) throw new TypeError("Candidate timeline date is invalid");
  assertLedgerRoot(ledgerDirectory);
  const dates = allLedgerDates(ledgerDirectory, throughDate);
  const timeline = [];
  for (const business_date of dates) {
    const initialRecords = readDecisionRecords(ledgerDirectory, business_date, "INITIAL");
    const closeRecords = readDecisionRecords(ledgerDirectory, business_date, "CLOSE");
    const records = [...initialRecords, ...closeRecords];
    const initial = selectedDecision(initialRecords, "INITIAL");
    const close = selectedDecision(closeRecords, "CLOSE");
    const closures = observationClosures(records, readObservationClosureRecords(ledgerDirectory, business_date));
    if (initial || close || closures.length) timeline.push({ business_date, initial, close, closures });
  }
  return timeline;
}

export function candidateDecisionLedgerSnapshotKey(ledgerDirectory: string, throughDate: string): string {
  if (!isBusinessDate(throughDate)) throw new TypeError("Candidate timeline date is invalid");
  const root = resolve(ledgerDirectory);
  assertLedgerRoot(root);
  const entries: string[][] = [];
  const capture = (path: string, relativePath: string, directory?: boolean): void => {
    const status = lstatSync(path, { bigint: true });
    if (directory !== undefined && status.isDirectory() !== directory) {
      throw new Error("Decision ledger path has an invalid type");
    }
    const metadata = [status.dev, status.ino, status.mode, status.size, status.mtimeNs, status.ctimeNs].map(String);
    if (relativePath === "." && status.isSymbolicLink()) {
      const target = statSync(path, { bigint: true });
      metadata.push(target.dev.toString(), target.ino.toString(), target.size.toString(), target.mtimeNs.toString(), target.ctimeNs.toString());
    }
    entries.push([relativePath, ...metadata]);
  };
  const captureOptionalDirectory = (path: string, relativePath: string): boolean => {
    try {
      capture(path, relativePath, true);
      return true;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        entries.push([relativePath, "missing"]);
        return false;
      }
      throw error;
    }
  };
  const captureRecords = (path: string, relativePath: string): void => {
    for (const filename of readdirSync(path).filter((name) => name.endsWith(".json")).sort()) {
      capture(join(path, filename), relativePath + "/" + filename);
    }
  };

  capture(root, ".");
  for (const name of readdirSync(root).filter((entry) => /^\d{4}-\d{2}-\d{2}$/.test(entry)).sort()) {
    if (!isBusinessDate(name)) throw new Error("Decision ledger contains an invalid date directory");
    const datePath = join(root, name);
    capture(datePath, name, true);
    if (name > throughDate) continue;
    for (const phase of ["INITIAL", "CLOSE"] as const) {
      const phasePath = join(datePath, phase);
      if (captureOptionalDirectory(phasePath, name + "/" + phase)) captureRecords(phasePath, name + "/" + phase);
    }
  }

  const closureRoot = join(root, "observation-closures");
  if (captureOptionalDirectory(closureRoot, "observation-closures")) {
    for (const name of readdirSync(closureRoot).filter((entry) => /^\d{4}-\d{2}-\d{2}$/.test(entry)).sort()) {
      if (!isBusinessDate(name)) throw new Error("Observation closure ledger contains an invalid date directory");
      const datePath = join(closureRoot, name);
      capture(datePath, "observation-closures/" + name, true);
      if (name <= throughDate) captureRecords(datePath, "observation-closures/" + name);
    }
  }
  return createHash("sha256").update(JSON.stringify(entries), "utf8").digest("hex");
}

export function listCandidateDecisionDates(ledgerDirectory: string): string[] {
  assertLedgerRoot(ledgerDirectory);
  return allLedgerDates(ledgerDirectory)
    .filter((name) => readDecisionRecords(ledgerDirectory, name, "INITIAL").length > 0 ||
      readDecisionRecords(ledgerDirectory, name, "CLOSE").length > 0 || readObservationClosureRecords(ledgerDirectory, name).length > 0)
    .sort();
}

export function readCandidateObservationClosures(ledgerDirectory: string, date: string): CandidateDecisionInput["closed_observations"] {
  const records = [...readDecisionRecords(ledgerDirectory, date, "INITIAL"), ...readDecisionRecords(ledgerDirectory, date, "CLOSE")];
  return observationClosures(records, readObservationClosureRecords(ledgerDirectory, date));
}

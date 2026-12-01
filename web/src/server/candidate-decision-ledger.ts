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
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";

import type { CandidateDecision, CandidateDecisionInput } from "../domain/candidate-decision.ts";
import { isBusinessDate } from "../domain/daily.ts";

type DecisionPhase = "INITIAL" | "CLOSE";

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
  const closedReceiptTimes = input.closed_observations.map((observation) => {
    if (!observation.stock_code.trim() || !observation.reason.trim()) {
      throw new TypeError("Closed observation requires a stock code and reason");
    }
    return offsetMicros(observation.received_at, "closed_observation.received_at");
  });
  if (input.decision_as_of !== null) {
    const decisionAsOf = offsetMicros(input.decision_as_of, "decision_as_of");
    if (input.origin === "CAPTURED" && decisionAsOf !== capturedAt) {
      throw new TypeError("Captured decision_as_of must equal captured_at");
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
  return {
    schema_version: 1,
    ...input,
    input_hash: inputHash,
    result_hash: resultHash,
    decision_id: decisionId,
  };
}

function validateSealedDecision(value: unknown, date: string, phase: DecisionPhase): CandidateDecision {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Decision entry is not an object");
  const decision = value as CandidateDecision;
  if (decision.schema_version !== 1 || decision.business_date !== date || decision.phase !== phase) {
    throw new Error("Decision ledger entry has a mismatched version, date or phase");
  }
  const { schema_version: _version, input_hash: _inputHash, result_hash: _resultHash, decision_id: _decisionId, ...input } = decision;
  const expected = sealCandidateDecision(input);
  if (decision.input_hash !== expected.input_hash || decision.result_hash !== expected.result_hash ||
    decision.decision_id !== expected.decision_id) throw new Error("Decision ledger entry failed its content hash");
  return decision;
}

function decisionDirectory(ledgerDirectory: string, date: string, phase: DecisionPhase): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || (phase !== "INITIAL" && phase !== "CLOSE")) {
    throw new TypeError("Decision ledger date or phase is invalid");
  }
  return resolve(ledgerDirectory, date, phase);
}

export function writeCandidateDecision(ledgerDirectory: string, decisionValue: CandidateDecision): { status: "written" | "existing"; path: string } {
  const decision = validateSealedDecision(decisionValue, decisionValue.business_date, decisionValue.phase);
  const folder = decisionDirectory(ledgerDirectory, decision.business_date, decision.phase);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, `${decision.decision_id}.json`);
  const content = `${canonical(decision)}\n`;
  let temporary = "";
  let handle: number | undefined;
  try {
    if (existsSync(path)) {
      const existing = validateSealedDecision(JSON.parse(readFileSync(path, "utf8")), decision.business_date, decision.phase);
      if (canonical(existing) !== canonical(decision)) throw new Error("Decision content-address collision");
      return { status: "existing", path };
    }
    temporary = join(folder, `.${decision.decision_id}.${process.pid}.${randomUUID()}.tmp`);
    handle = openSync(temporary, "wx", 0o600);
    writeFileSync(handle, content, "utf8");
    fsyncSync(handle);
    closeSync(handle);
    handle = undefined;
    try {
      linkSync(temporary, path);
      return { status: "written", path };
    } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST") throw error;
      const existing = validateSealedDecision(JSON.parse(readFileSync(path, "utf8")), decision.business_date, decision.phase);
      if (canonical(existing) !== canonical(decision)) throw new Error("Decision content-address collision");
      return { status: "existing", path };
    }
  } finally {
    if (handle !== undefined) closeSync(handle);
    if (temporary && existsSync(temporary)) unlinkSync(temporary);
  }
}

function readDecisionRecords(ledgerDirectory: string, date: string, phase: DecisionPhase): CandidateDecision[] {
  const folder = decisionDirectory(ledgerDirectory, date, phase);
  if (!existsSync(folder)) return [];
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

export function readCandidateDecision(ledgerDirectory: string, date: string, phase: DecisionPhase): CandidateDecision | null {
  const decisions = readDecisionRecords(ledgerDirectory, date, phase);
  const captured = decisions.filter((decision) => decision.origin === "CAPTURED");
  const source = captured.length ? captured : decisions;
  source.sort((left, right) =>
    offsetMicros(left.decision_as_of ?? left.captured_at, "decision time") < offsetMicros(right.decision_as_of ?? right.captured_at, "decision time") ? -1 :
      offsetMicros(left.decision_as_of ?? left.captured_at, "decision time") > offsetMicros(right.decision_as_of ?? right.captured_at, "decision time") ? 1 :
        left.decision_id.localeCompare(right.decision_id));
  return phase === "INITIAL" && captured.length ? source[0] ?? null : source.at(-1) ?? null;
}

export function readCandidateObservationClosures(ledgerDirectory: string, date: string): CandidateDecisionInput["closed_observations"] {
  const records = [...readDecisionRecords(ledgerDirectory, date, "INITIAL"), ...readDecisionRecords(ledgerDirectory, date, "CLOSE")];
  const closures = records.filter((decision) => decision.origin === "CAPTURED").flatMap((decision) => decision.closed_observations);
  const latest = new Map<string, CandidateDecisionInput["closed_observations"][number]>();
  for (const item of closures) {
    const prior = latest.get(item.stock_code);
    if (!prior || offsetMicros(item.received_at, "closure receipt") > offsetMicros(prior.received_at, "closure receipt")) {
      latest.set(item.stock_code, item);
    }
  }
  return [...latest.values()];
}

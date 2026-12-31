import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { analyzeLowStructures, LOW_STRUCTURE_VERSION } from "./strategy-web/src/domain/chart-lab/low-structure.ts";
import { calculateChartLabIndicators, CHART_LAB_INDICATOR_VERSION } from "./strategy-web/src/domain/chart-lab/indicators.ts";

export const STRATEGY_VERSION = "pullback-reclaim-v1";
const WORKER_PROTOCOL = "pullback-review-worker-v1";
const MAX_WORKER_LINE_BYTES = 1024 * 1024;

export function review({ symbol, history, bar, verifyDeskSeen = false }) {
  const result = { version: STRATEGY_VERSION, lowVersion: LOW_STRUCTURE_VERSION, indicatorVersion: CHART_LAB_INDICATOR_VERSION,
    basisTime: null, knownAt: null, phase: null, atr: null, sma20: null, rsi: null, passed: false, reason: "warming_up" };
  if (!history.length) return result;

  // Python supplies a contiguous, as-observed history. Only data received before the
  // trigger minute started may construct the low, indicators, or reclaim threshold.
  const knownRows = history.filter(row => row.received < bar.start &&
    (!verifyDeskSeen || (row.deskKnownBy != null && row.deskKnownBy < bar.start)));
  const gap = knownRows.findLastIndex((row,index)=>index>0 && Date.parse(row.end)-Date.parse(knownRows[index-1].end)!==60_000);
  const available = knownRows.slice(Math.max(0,gap));
  if (available.length < 16) return result;
  const contract = available.map(row => ({ ...row, time: row.end, missingBarsBefore: 0 }));
  const cutoff = contract.at(-1).time;
  const model = analyzeLowStructures(contract, { symbol, timeframe: "1m", asOf: cutoff, confirmedThrough: cutoff,
    params: { leftBars: 2, rightBars: 1, minSwingAtr: 0.65, triggerAtr: 0.08, maxDepthAtr: 1.4, reclaimBars: 4 } });
  const indicators = calculateChartLabIndicators(contract).at(-1);
  const atr = model.series.at(-1)?.atr;
  const pivot = model.pivots.findLast(item => item.kind === "low");
  const phases = Object.values(model.current).filter(Boolean).sort((a,b) => b.phaseIndex-a.phaseIndex);
  result.phase = phases[0]?.phase ?? null;
  result.atr = atr ?? null;
  result.sma20 = indicators?.sma20 ?? null;
  result.rsi = indicators?.rsi14 ?? null;
  if (model.status !== "ready" || !Number.isFinite(atr) || atr <= 0 || !pivot) {
    return { ...result, reason: "low_unconfirmed" };
  }
  const known = available[pivot.knownIndex];
  const key = pivot.occurredAt;
  const age = (Date.parse(bar.start)-Date.parse(known.received))/1000;
  const priorMaximum = Math.max(...available.slice(Math.max(0,pivot.index-5),pivot.index).map(row=>row.high));
  const lastKnown = available.at(-1);
  const target = Math.max(lastKnown.close,pivot.price+0.25*atr);
  const recent = available.slice(-10).map(row=>row.volume).sort((a,b)=>a-b);
  const mid = Math.floor(recent.length/2);
  const median = recent.length % 2 ? recent[mid] : (recent[mid-1]+recent[mid])/2;
  const evidence = { ...result, basisTime: key, knownAt: known.received, modelKnownBar: pivot.knownAt,
    support: pivot.price, reclaim: target, cutoff: lastKnown.received, volumeRatio: median > 0 ? bar.volume/median : null };
  if (verifyDeskSeen) {
    evidence.deskKnownBy = known.deskKnownBy;
    evidence.cutoffDeskKnownBy = lastKnown.deskKnownBy;
  }
  if (!(age > 0 && age <= 480) || priorMaximum-pivot.price < 0.65*atr) {
    return { ...evidence, reason: "pullback_not_recent" };
  }
  if (!(bar.close > target && bar.close >= bar.open && bar.low >= pivot.price-0.25*atr)) {
    return { ...evidence, reason: "reclaim_wait" };
  }
  if (bar.close-target > 1.8*atr) return { ...evidence, reason: "price_chasing" };
  if (median <= 0 || bar.volume < 0.55*median || bar.low*bar.volume < 25_000_000) {
    return { ...evidence, reason: "liquidity_wait" };
  }
  return { ...evidence, reason: "pullback_reclaim", passed: true };
}

function exactKeys(value, names) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...names].sort();
  return actual.length === expected.length && actual.every((name, index) => name === expected[index]);
}

function validWorkerItem(item) {
  return exactKeys(item, ["seq", "symbol", "bar", "history", "verifyDeskSeen"]) &&
    Number.isSafeInteger(item.seq) && item.seq >= 0 &&
    typeof item.symbol === "string" && /^[A-Z0-9]{6}$/.test(item.symbol) &&
    item.bar && typeof item.bar === "object" && !Array.isArray(item.bar) &&
    Array.isArray(item.history) && item.history.length <= 48 &&
    item.history.every(row => row && typeof row === "object" && !Array.isArray(row)) &&
    typeof item.verifyDeskSeen === "boolean";
}

async function runWorker() {
  const seenSequences = new Set();
  let lastRequestId = 0;
  process.stdout.write(JSON.stringify({ type: "ready", protocol: WORKER_PROTOCOL }) + "\n");
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of input) {
    if (Buffer.byteLength(line, "utf8") > MAX_WORKER_LINE_BYTES) {
      process.exitCode = 2;
      return;
    }
    let message;
    try { message = JSON.parse(line); } catch { process.exitCode = 2; return; }
    if (exactKeys(message, ["type"]) && message.type === "shutdown") {
      process.stdout.write(JSON.stringify({ type: "stopped", protocol: WORKER_PROTOCOL }) + "\n");
      return;
    }
    if (!exactKeys(message, ["type", "request_id", "items"]) ||
        message.type !== "review_batch" || !Number.isSafeInteger(message.request_id) ||
        message.request_id <= lastRequestId || !Array.isArray(message.items) ||
        message.items.length < 1 || message.items.length > 25 ||
        !message.items.every(validWorkerItem)) {
      process.exitCode = 2;
      return;
    }
    const sequences = message.items.map(item => item.seq);
    if (new Set(sequences).size !== sequences.length || sequences.some(seq => seenSequences.has(seq))) {
      process.exitCode = 2;
      return;
    }
    lastRequestId = message.request_id;
    for (const seq of sequences) seenSequences.add(seq);
    let results;
    try {
      results = message.items.map(item => ({ seq: item.seq, ...review(item) }));
    } catch {
      process.exitCode = 2;
      return;
    }
    process.stdout.write(JSON.stringify({
      type: "result",
      request_id: message.request_id,
      results,
    }) + "\n");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === "--worker") {
  await runWorker();
} else if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const items = JSON.parse(readFileSync(0,"utf8"));
  if (!Array.isArray(items) || items.length > 25) process.exit(2);
  console.log(JSON.stringify(items.map(item => ({ seq:item.seq, ...review(item) }))));
}

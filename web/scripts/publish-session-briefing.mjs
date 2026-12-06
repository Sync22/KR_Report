import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { extname, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isActiveSessionBriefing, readBriefingFile } from "../src/server/session-briefing.ts";

export function publishSessionBriefing(inputPath, destination, now = new Date()) {
  if (!isAbsolute(destination) || extname(destination).toLowerCase() !== ".json") {
    throw new Error("Set STOCK_MONITOR_PUBLIC_BRIEFING_PATH to an absolute .json path.");
  }
  const next = readBriefingFile(resolve(inputPath));
  if (!next || !isActiveSessionBriefing(next, now)) throw new Error("Invalid, future, or expired briefing.");

  const lock = destination + ".lock";
  const lockFd = openSync(lock, "wx");
  let temp;
  try {
    const previous = readBriefingFile(destination);
    if (!previous && existsSync(destination)) throw new Error("Existing briefing is invalid; inspect it before replacing.");
    if (previous?.runId === next.runId) {
      if (JSON.stringify(previous) !== JSON.stringify(next)) throw new Error("Conflicting data for an existing run.");
      return "duplicate";
    }
    if (previous && (next.targetDate < previous.targetDate || next.completedAt <= previous.completedAt ||
        next.sourcePublishedAt < previous.sourcePublishedAt)) throw new Error("Older or incomparable briefing.");

    temp = destination + "." + randomUUID() + ".tmp";
    const tempFd = openSync(temp, "wx");
    try {
      writeFileSync(tempFd, JSON.stringify(next) + "\n", "utf8");
      fsyncSync(tempFd);
    } finally { closeSync(tempFd); }
    renameSync(temp, destination);
    temp = undefined;
    return "published";
  } finally {
    closeSync(lockFd);
    try { if (temp) rmSync(temp, { force: true }); } finally { unlinkSync(lock); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw new Error("Provide one prepared public briefing JSON file.");
    console.log(publishSessionBriefing(process.argv[2], process.env.STOCK_MONITOR_PUBLIC_BRIEFING_PATH ?? ""));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

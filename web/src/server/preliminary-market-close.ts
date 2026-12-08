import "server-only";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parsePreliminaryClose } from "../domain/preliminary-market-close.ts";

export function readPreliminaryClose(date: string, now: Date) {
  if (now.getTime() < Date.parse(date + "T16:05:00+09:00")) return null;
  try {
    const raw = readFileSync(resolve(process.cwd(), "../data/main-preliminary-close.json"));
    return raw.byteLength <= 4096 ? parsePreliminaryClose(JSON.parse(raw.toString("utf8")), date, now.getTime()) : null;
  } catch {
    return null;
  }
}

import "server-only";
import { isAbsolute, resolve } from "node:path";

export function sectorSnapshotDirectory() {
  const explicit = process.env.STOCK_MONITOR_SECTOR_DATA_DIR?.trim();
  if (explicit && !isAbsolute(explicit)) throw new Error("Sector data directory must be absolute");
  return explicit || resolve(process.cwd(), "../data/toss-sectors");
}
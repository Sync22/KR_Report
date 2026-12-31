
import "server-only";
import { isAbsolute, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createCloseCollector } from "./toss-close-capture.ts";
import { mainTossClient } from "./toss-openapi.ts";

const key = Symbol.for("kr-report.preliminary-close.shared");
const host = globalThis as typeof globalThis & { [key]?: ReturnType<typeof setInterval> };

export function startSharedPreliminaryClose() {
  if (host[key]) return;
  const data = process.env.STOCK_MONITOR_SHARED_CLOSE_DATA_DIR?.trim() ?? "";
  if (!isAbsolute(data)) {
    console.warn("[shared-preliminary-close] disabled: an absolute data directory is required");
    return;
  }
  const configuredDb = process.env.STOCK_MONITOR_DB_PATH?.trim();
  const db = configuredDb ? resolve(data, "..", configuredDb) : resolve(data, "stock_monitor.db");
  const skipDates = new Set([process.env.STOCK_MONITOR_HOLIDAYS, process.env.STOCK_MONITOR_RUN_SUPPRESSED_DATES]
    .flatMap(value => (value ?? "").split(/[,;\s]+/)).filter(Boolean));
  const run = createCloseCollector(mainTossClient(), {
    path: resolve(data, "main-preliminary-close.json"),
    paused(date) {
      if (skipDates.has(date)) return true;
      const database = new DatabaseSync(db, { readOnly: true, timeout: 5000 });
      try {
        database.exec("PRAGMA query_only=ON");
        return Boolean(database.prepare(
          "SELECT 1 FROM operator_controls WHERE control_key IN (?,?) AND control_value='true' LIMIT 1",
        ).get("schedule_pause", "run_suppressed_date:" + date));
      } finally { database.close(); }
    },
  });
  const tick = () => {
    void run().then(result => {
      if (!["OUTSIDE","ALREADY_ATTEMPTED","COMPLETE"].includes(result.state)) console.info(
        "[shared-preliminary-close]", result.date, result.state, result.missing?.join(",") ?? "",
      );
    }).catch(() => console.warn("[shared-preliminary-close] local guard or write failed"));
  };
  host[key] = setInterval(tick, 30_000);
  host[key].unref();
  tick();
}

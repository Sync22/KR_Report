import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  isTradingBusinessDay,
  isTradingCalendarDateSupported,
  isVerifiedTradingBusinessDay,
} from "../src/server/observation-summary.ts";

test("Next trading-day helpers match the Python calendar and reject unsupported years", () => {
  const previousHolidays = process.env.STOCK_MONITOR_HOLIDAYS;
  process.env.STOCK_MONITOR_HOLIDAYS = "";
  try {
    const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
    const python = spawnSync("python", ["-c", [
      "import json",
      "from datetime import date, timedelta",
      "from stock_monitor.business_day import is_business_day",
      "from stock_monitor.config import DEFAULT_MARKET_HOLIDAYS",
      "current = date(2024, 1, 1)",
      "dates = []",
      "while current <= date(2026, 12, 31):",
      "    if is_business_day(current, DEFAULT_MARKET_HOLIDAYS): dates.append(current.isoformat())",
      "    current += timedelta(days=1)",
      "print(json.dumps(dates))",
    ].join("\n")], {
      cwd: projectRoot,
      env: { ...process.env, PYTHONPATH: [resolve(projectRoot, "src"), process.env.PYTHONPATH].filter(Boolean).join(";") },
      encoding: "utf8",
    });
    assert.equal(python.status, 0, python.stderr || "Python calendar comparison failed");
    const pythonSessions = new Set(JSON.parse(python.stdout));
    for (let day = new Date("2024-01-01T00:00:00.000Z"); day <= new Date("2026-12-31T00:00:00.000Z"); day.setUTCDate(day.getUTCDate() + 1)) {
      const value = day.toISOString().slice(0, 10);
      assert.equal(isVerifiedTradingBusinessDay(value), pythonSessions.has(value), value);
      assert.equal(isTradingBusinessDay(value), pythonSessions.has(value), value);
    }
    assert.equal(isVerifiedTradingBusinessDay("2024-10-01"), false);
    assert.equal(isTradingBusinessDay("2024-10-01"), false);
    assert.equal(isTradingCalendarDateSupported("2024-10-01"), true);
    assert.equal(isTradingCalendarDateSupported("2027-01-04"), false);
    assert.equal(isTradingCalendarDateSupported("invalid"), false);
    assert.equal(isVerifiedTradingBusinessDay("2027-01-04"), false);
    assert.equal(isTradingBusinessDay("2027-01-04"), false);
    assert.equal(isTradingBusinessDay("2026-12-30"), true);
    process.env.STOCK_MONITOR_HOLIDAYS = "2027-01-04";
    assert.equal(isTradingBusinessDay("2027-01-04"), false, "a holiday override cannot extend calendar coverage");
  } finally {
    if (previousHolidays === undefined) delete process.env.STOCK_MONITOR_HOLIDAYS;
    else process.env.STOCK_MONITOR_HOLIDAYS = previousHolidays;
  }
});

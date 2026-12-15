import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseRanking, readSectorBoard } from "../src/server/toss-sectors.ts";

const row = { rank: 1, sectorId: "169", name: "반도체", changeRate: "-0.012", tradingAmount: "120000000",
  marketCapitalization: null, currency: "KRW" };

test("sector ranking preserves ratios and null amounts, rejects malformed source fields", () => {
  assert.equal(parseRanking(row).changeRate, -0.012);
  assert.equal(parseRanking(row).marketCapitalization, null);
  for (const bad of [{ currency: "USD" }, { sectorId: "../x" }, { tradingAmount: "" }, { rank: 101 }]) {
    assert.throws(() => parseRanking({ ...row, ...bad }));
  }
});

test("sector board compares matching IDs on the same capture date and isolates countries", t => {
  const dir = mkdtempSync(join(tmpdir(), "toss-board-"));
  t.after(() => rmSync(dir, { recursive: true }));
  function save(file, data, day = "14") {
    writeFileSync(join(dir, file + ".json"), JSON.stringify({ fetchedAt: `2026-12-${day}T20:00:00+09:00`, data }));
  }
  save("KR-1d-TOP_GAINERS", { rankings: [row] });
  save("KR-1w-TOP_GAINERS", { rankings: [{ ...row, rank: 4 }] });
  save("KR-1y-TOP_GAINERS", { rankings: [row] }, "13");
  save("US-169-stocks", { stocks: [{ name: "US", symbol: "ABC" }] });
  save("KR-169-stocks", { stocks: [{ name: "국내", symbol: "005930" }] });
  save("KR-99-stocks", { stocks: [{ name: "과거", symbol: "001234" }] }, "13");
  save("catalog", { sectors: [{ sectorId: "1", name: "IT", depth: 0, parentSectorId: null },
    { sectorId: "169", name: "반도체", depth: 1, parentSectorId: "1" }] });
  const board = readSectorBoard({ period: "../", sort: ["x"], market: "other" }, dir);
  assert.equal(board.members.get("169")[0].symbol, "005930");
  assert.equal(board.members.size, 1);
  assert.equal(board.categories[1].parent, "IT");
  assert.equal(board.comparisons.get("1w").get("169").rank, 4);
  assert.equal(board.comparisons.has("1y"), false);
});

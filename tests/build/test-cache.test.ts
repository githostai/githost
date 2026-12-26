// scripts/test-cache.ts: Vitest's cache, a folder per day.
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { todaysCache } from "../../scripts/test-cache.ts";

/** A cache holding a folder for each of these days, and an entry outside any. */
function cache(...days: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "test-cache-"));
  for (const d of days) {
    mkdirSync(join(dir, d));
    writeFileSync(join(dir, d, "entry"), "");
  }
  writeFileSync(join(dir, "0a1b2c"), "");
  return dir;
}

void describe("Vitest's cache", () => {
  void it("keeps today's folder and removes what's older, entries outside any day too", () => {
    const dir = cache("2026-12-24", "2026-12-25", "2026-12-26");
    const today = todaysCache(dir, Date.parse("2026-12-26T12:00:00Z"));
    assert.equal(today, join(dir, "2026-12-26"));
    assert.deepEqual(readdirSync(dir), ["2026-12-26"]);
    assert.deepEqual(readdirSync(today), ["entry"]);
  });

  void it("keeps yesterday's for the runs that began before midnight", () => {
    const dir = cache("2026-12-24", "2026-12-25");
    const today = todaysCache(dir, Date.parse("2026-12-26T01:00:00Z"));
    assert.equal(today, join(dir, "2026-12-26"));
    assert.deepEqual(readdirSync(dir), ["2026-12-25"]);
  });

  void it("is only named where there's none yet", () => {
    const dir = join(cache(), "none");
    assert.equal(
      todaysCache(dir, Date.parse("2026-12-26T12:00:00Z")),
      join(dir, "2026-12-26"),
    );
  });
});

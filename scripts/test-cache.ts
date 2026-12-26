// Vitest's cache of transformed modules, kept in a folder per day so that it can't grow without end.
//
// Vitest names an entry by a hash of what it was made from, so each edit leaves the entry before it behind, and
// Vitest only clears them when the lockfile changes. In a clone in daily use that came to 2.5 GB and 70,000 files in
// five days (2026-12-26). The cache earns its place: one file of apps/repo's suite took 22.5 s of processor with it
// and 28 without.
//
// Dropping old entries one at a time isn't safe beside another run: Vitest hands a test's worker the entry's path and
// the worker reads it later, so an entry removed in between fails that test. A whole day's folder goes instead, once
// every run that could have started in it is over. The price is a day's first run finding its cache empty.
// Node built-ins only.
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Where Vitest would keep it: this checkout's own. */
const CACHE = fileURLToPath(
  new URL("../node_modules/.vitest-cache", import.meta.url),
);
/** A day's folder outlives the day by this, for runs that began before midnight. */
const OVERLAP = 6 * 3_600_000;

const day = (at: number): string => new Date(at).toISOString().slice(0, 10);

/** Today's folder in `cache`, with everything there from days that are over removed. */
export function todaysCache(cache: string, now = Date.now()): string {
  const kept = new Set([day(now), day(now - OVERLAP)]);
  let names: string[] = [];
  try {
    names = readdirSync(cache);
  } catch {
    // No cache yet: nothing to remove.
  }
  for (const name of names) {
    if (kept.has(name)) continue;
    try {
      rmSync(join(cache, name), { recursive: true, force: true });
    } catch (e) {
      // Another run may be removing it too. What's left goes with a later run; the tests go on.
      console.error(
        `[vitest] couldn't remove ${name} from ${cache}: ${String(e)}`,
      );
    }
  }
  return join(cache, day(now));
}

/** Points this process's Vitest at today's folder, unless its caller chose one. */
export function useTodaysCache(): void {
  process.env.VITEST_FS_MODULE_CACHE_PATH ??= todaysCache(CACHE);
}

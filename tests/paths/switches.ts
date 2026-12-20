// Test switches stay out of shipped code. A switch that only tests set (a fake clock, a relaxed
// SSRF guard, loopback allowed) ships in the production Worker beside real settings, and a misset
// var there turns a guard off or every alarm into a poll. Tests get time and outbound targets from
// the Vitest pool (fake timers, runDurableObjectAlarm, outboundService), never from a switch the
// app reads.
//
// Shipped is each app's src/ and its wrangler configs. What shipped code may not name: DEV_*,
// *_PRIVATE_TARGETS, *_ALLOW_LOOPBACK. The gate's paths suite runs this (switches.test.ts, "the
// tree is clean").
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** A name only a test would set. */
export const SWITCH =
  /\b(?:DEV_[A-Z0-9_]+|[A-Z0-9_]+_PRIVATE_TARGETS|[A-Z0-9_]+_ALLOW_LOOPBACK)\b/g;

/** Whether `path` ships: an app's source (not its tests), or its wrangler config. */
export function ships(path: string): boolean {
  return (
    /^apps\/[^/]+\/src\//.test(path) ||
    /^apps\/[^/]+\/wrangler[^/]*\.jsonc?$/.test(path)
  );
}

/** The switch names `text` reads, sorted and unique. */
export function switchesIn(text: string): string[] {
  return [...new Set(text.match(SWITCH) ?? [])].sort();
}

/** Every refusal in the tracked tree at `root`. Empty: clean. */
export function checkSwitches(root: string): string[] {
  return execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  })
    .split("\0")
    .filter(ships)
    .flatMap((path) =>
      switchesIn(readFileSync(join(root, path), "utf8")).map(
        (name) =>
          `${path}: ${name}, a test switch: tests get time and outbound targets from the pool, not from shipped code`,
      ),
    );
}

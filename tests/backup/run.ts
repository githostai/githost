#!/usr/bin/env node
// The backup test (docs/selfhost/backup.md): scripts/backup.ts end to end, on one githost version.
// An export restores on the version that wrote it or a later one. This is the round trip on one
// version, which proves it whole; an older version's export is apps/repo/test/export.test.ts's.
//
//   node tests/backup/run.ts            (the gate runs it; GITHOST_PREBUILT is honored)
//
// 1. This code is served with a fresh state and seeded through its own API and git (seed.ts): a
//    little of everything githost stores, a real workflow run included. The seed waits for CI to
//    settle (settled.ts), so nothing moves under the export.
// 2. round-trip.ts: the seeded repository `upa` is exported with scripts/backup.ts, its files
//    verified, and restored into a new repository on the same instance; the whole instance is backed
//    up (accounts too) and restored onto a second, empty one. Each copy is read as the original was
//    (snapshot.ts) and compared, and so are the accounts.
import { keysIn } from "../../config/keys.ts";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { seed } from "../upgrade/seed.ts";
import { told } from "../../scripts/backup.ts";
import { humanKinds, snapshot } from "../upgrade/snapshot.ts";
import { exportRestoreCheck } from "./round-trip.ts";
import { instances, since } from "../upgrade/serve.ts";
import { unsettledCi } from "../upgrade/settled.ts";
import { addStray } from "./stray.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const work = mkdtempSync(join(tmpdir(), "githost-backup-"));
const TOKEN = randomBytes(16).toString("hex");
/** How long the seed waits for CI to settle: a pending dispatch backs off up to 5 min between tries. */
const SETTLE_MS = 600_000;
const log = (s: string): void => {
  process.stderr.write(`[backup] ${s}\n`);
};
const { serve, cleanup } = instances({ work, root, log, acceptance: TOKEN });
const failures: string[] = [];
/** The round trip's check (exportRestoreCheck), as the log names it. */
const RESTORES = "an export restores whole, here and on another instance";
/** How many differences one check names. */
const SHOWN = 300;
function check(what: string, diffs: string[]): void {
  if (diffs.length > 0) {
    failures.push(
      `${what}:\n  ${diffs.slice(0, SHOWN).join("\n  ")}${diffs.length > SHOWN ? `\n  … and ${String(diffs.length - SHOWN)} more` : ""}`,
    );
    log(`FAIL ${what} (${String(diffs.length)})`);
  } else log(`ok   ${what}`);
}

async function main(): Promise<void> {
  const t0 = performance.now();
  const state = join(work, "state");
  mkdirSync(state, { recursive: true });
  const host = await serve(state, "seeded");
  try {
    const manifest = await seed({
      base: host.base,
      admin: host.admin,
      adminSession: host.adminSession,
      acceptance: TOKEN,
      work: join(work, "git"),
    });
    if (manifest.incomplete !== undefined)
      throw new Error(
        `the seed didn't finish its workflow run (${manifest.incomplete}); run again when the machine is less loaded`,
      );
    const tw = Date.now();
    let left = unsettledCi(state);
    while (left.length > 0 && Date.now() - tw < SETTLE_MS) {
      await new Promise((r) => setTimeout(r, 1000));
      left = unsettledCi(state);
    }
    if (left.length > 0)
      throw new Error(
        `CI didn't settle within ${String(SETTLE_MS / 1000)} s (${left.join("; ")})`,
      );
    log(`seeded, CI settled after ${String(Date.now() - tw)} ms`);
    check(
      'no kind this code serves says "human" (users-and-agents: a person is "user")',
      humanKinds(
        await snapshot({
          base: host.base,
          admin: host.admin,
          manifest,
          work: join(work, "snap"),
        }),
      ).map((p) => `${p}: still "human"`),
    );
    log(
      `a table githost doesn't know put in ${String(addStray(state))} repositories`,
    );
    const empty = join(work, "empty-state");
    mkdirSync(empty, { recursive: true });
    const problems: string[] = [];
    try {
      await exportRestoreCheck({
        base: host.base,
        admin: host.admin,
        engineKeys: keysIn(join(state, "keys.json")).service.engine ?? "",
        manifest,
        work: join(work, "export"),
        serveEmpty: async () => ({
          ...(await serve(empty, "empty")),
          engineKeys: keysIn(join(empty, "keys.json")).service.engine ?? "",
        }),
        problems,
      });
    } catch (e) {
      // What it found until then, and never ok: what it hadn't reached wasn't checked.
      check(RESTORES, [
        ...problems,
        "it stopped before it finished, so the rest wasn't checked (the error is below)",
      ]);
      throw e;
    }
    check(RESTORES, problems);
  } finally {
    await host.stop();
  }
  log(`done in ${since(t0)}`);
}

for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
  process.on(sig, () => {
    log(`${sig}: stopping`);
    void cleanup().then(() => process.exit(130));
  });

try {
  await main();
} catch (e) {
  failures.push(
    `error: ${told(e)}${e instanceof Error && e.stack !== undefined ? `\n${e.stack}` : ""}`,
  );
}
await cleanup();
if (failures.length > 0) {
  console.log(`backup: FAIL (logs in ${work})\n\n${failures.join("\n\n")}`);
  process.exit(1);
}
rmSync(work, { recursive: true, force: true });
console.log("backup: ok");

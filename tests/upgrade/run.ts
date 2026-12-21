// The upgrade test: data one version of githost wrote, on the next (docs/contributing/storage.md, "Try
// it on data the live version wrote"). A deploy changes each store's tables in place as it's next used,
// and nothing goes back by itself, so this is what a deploy does to an instance, tried first.
//
//   node tests/upgrade/run.ts --from <commit>      (the version an instance runs: /api/v3/meta says)
//
// 1. Every migration `from` has is here with the same SQL (shipped.ts).
// 2. `from` is checked out beside this one, installed, and served on an empty state folder. Its own
//    seed (tests/backup/seed.ts, as `from` has it) fills it through its API and git, so the rows are
//    what that version writes, and seed-more.ts adds what that leaves out. This checkout's reader
//    (snapshot.ts) reads everything back, a read that's refused being a fault, and it's stopped.
// 3. This checkout is served on the same folder, at the same address, and the same reader reads
//    everything again: each thing the older version answered is answered the same, and this one may add to it.
// 4. The instance goes on being used, since some faults show only on the next write (carry-on.ts), and is
//    backed up and restored onto an empty one (tests/backup/round-trip.ts): what the migrations filled in
//    is held beside what a new instance works out from the same rows.
// 5. No store failed on its SQL in this version's log.
//
// The seed is made up, so this shows nothing about data it doesn't make, or an instance's real size.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { keysIn } from "../../config/keys.ts";
import { client, told } from "../../scripts/backup.ts";
import { exportRestoreCheck } from "../backup/round-trip.ts";
import type * as Project from "../backup/project.ts";
import type * as Seed from "../backup/seed.ts";
import { instances, since } from "../backup/serve.ts";
import type * as Serve from "../backup/serve.ts";
import type * as Settled from "../backup/settled.ts";
import { compare, RULES, snapshot } from "../backup/snapshot.ts";
import { addStray } from "../backup/stray.ts";
import type * as Join from "../runner/join.ts";
import { carryOn } from "./carry-on.ts";
import { seedImages } from "./images.ts";
import { notRead, seedMore } from "./seed-more.ts";
import { changedSince } from "./shipped.ts";

const root = resolve(import.meta.dirname, "../..");
const { values } = parseArgs({ options: { from: { type: "string" } } });
const asked = values.from ?? "";
if (asked === "") {
  console.error("usage: node tests/upgrade/run.ts --from <commit>");
  process.exit(2);
}
const work = mkdtempSync(join(tmpdir(), "githost-upgrade-"));
const TOKEN = randomBytes(16).toString("hex");
/** How long the seed waits for CI to settle, as tests/backup/run.ts. */
const SETTLE_MS = 600_000;
const log = (s: string): void => {
  process.stderr.write(`[upgrade] ${s}\n`);
};
/** What the backup's compare allows to differ, and a page's address, which is worked out and never stored. */
const SAME = [
  ...RULES,
  { re: /(^|\.)html_url$/, kind: "ignore" as const, why: "not stored" },
];
const failures: string[] = [];
/** How many differences one check names. */
const SHOWN = 300;
function check(what: string, diffs: readonly string[]): void {
  if (diffs.length > 0) {
    failures.push(
      `${what}:\n  ${diffs.slice(0, SHOWN).join("\n  ")}${diffs.length > SHOWN ? `\n  … and ${String(diffs.length - SHOWN)} more` : ""}`,
    );
    log(`FAIL ${what} (${String(diffs.length)})`);
  } else log(`ok   ${what}`);
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** `from`'s full id, fetched when this clone hasn't got it (a shallow one, as CI's are). */
function commitOf(from: string): string {
  try {
    return git(root, "rev-parse", "--verify", "--quiet", `${from}^{commit}`);
  } catch {
    git(root, "fetch", "-q", "--depth=1", "origin", from);
    return git(root, "rev-parse", "FETCH_HEAD");
  }
}

/** `from` in a folder of its own, installed: its Workers and binaries are built as it's served. */
function checkedOut(commit: string): string {
  const dir = join(work, "from");
  mkdirSync(dir);
  git(dir, "init", "-q");
  git(dir, "fetch", "-q", "--depth=1", root, commit);
  git(dir, "checkout", "-q", "--detach", "FETCH_HEAD");
  execFileSync("pnpm", ["install", "--frozen-lockfile"], {
    cwd: dir,
    stdio: ["ignore", 2, 2],
  });
  return dir;
}

const here = instances({ work, root, log, acceptance: TOKEN });
let stopFrom = (): Promise<void> => Promise.resolve();

async function main(): Promise<void> {
  const t0 = performance.now();
  const from = commitOf(asked);
  check(
    "every migration it has is here with the same SQL",
    changedSince(root, from, git(root, "rev-parse", "HEAD")),
  );
  const old = checkedOut(from);
  log(`${from.slice(0, 10)}: checked out and installed after ${since(t0)}`);
  // `from`'s own code: what these files said then, as far as this uses them.
  const theirs = async <T>(file: string): Promise<T> =>
    (await import(join(old, "tests/backup", file))) as T;
  const project = await theirs<typeof Project>("project.ts");
  const joining = await theirs<typeof Join>("../runner/join.ts");
  const { instances: serving } = await theirs<typeof Serve>("serve.ts");
  const { seed } = await theirs<typeof Seed>("seed.ts");
  const { unsettledCi } = await theirs<typeof Settled>("settled.ts");

  const state = join(work, "state");
  mkdirSync(state, { recursive: true });
  const there = serving({ work, root: old, log, acceptance: TOKEN });
  stopFrom = there.cleanup;
  const before = await there.serve(state, "from");
  const manifest = await seed({
    base: before.base,
    admin: before.admin,
    adminSession: before.adminSession,
    acceptance: TOKEN,
    work: join(work, "git"),
  });
  if (manifest.incomplete !== undefined)
    throw new Error(
      `the seed didn't finish its workflow run (${manifest.incomplete}); run again when the machine is less loaded`,
    );
  // A part of it that can't be made is a failure, and what was made is still carried and read.
  const more = await seedMore({
    base: before.base,
    admin: before.admin,
    adminSession: before.adminSession,
    manifest,
    client,
    project,
    join: joining,
  });
  check("seed-more.ts makes the rest", more.stopped);
  const people = manifest.principals;
  const images = await seedImages({
    base: before.base,
    state,
    owner: people["ada"]?.token ?? "",
    outsider: people["hal"]?.token ?? "",
  });
  if (images === undefined) log("the older version takes no images");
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
  const read = (name: string) =>
    snapshot({
      base: before.base,
      admin: before.admin,
      manifest,
      work: join(work, name),
    });
  const was = await read("snap-from");
  const wasMore = await more.facts();
  for (const [part, v] of Object.entries(wasMore))
    log(`it had ${part}: ${String(JSON.stringify(v)).slice(0, 300)}`);
  await before.stop();
  images?.stopped();
  log(`seeded, read and stopped after ${since(t0)}`);

  const after = await here.serve(state, "to", { again: before });
  try {
    check(
      "what it answered, this version answers the same on its data",
      compare(was, await read("snap-to"), SAME),
    );
    check(`and of what seed-more.ts made: ${Object.keys(wasMore).join(", ")}`, [
      ...notRead(wasMore),
      ...compare(wasMore, await more.facts(), SAME),
    ]);
    if (images !== undefined)
      check(
        "images load, and count against who pays for them",
        await images.after(),
      );
    check("used on, it takes new work", [
      ...(await carryOn({
        base: after.base,
        manifest,
        work: join(work, "on"),
      })),
      ...(await more.goOn()),
    ]);
    // round-trip.ts looks for it in what it exports.
    addStray(state);
    const empty = join(work, "empty-state");
    mkdirSync(empty, { recursive: true });
    const problems: string[] = [];
    try {
      await exportRestoreCheck({
        base: after.base,
        admin: after.admin,
        engineKeys: keysIn(join(state, "keys.json")).service.engine ?? "",
        manifest,
        work: join(work, "export"),
        serveEmpty: async () => ({
          ...(await here.serve(empty, "empty")),
          engineKeys: keysIn(join(empty, "keys.json")).service.engine ?? "",
        }),
        problems,
      });
    } catch (e) {
      // What it found before it stopped is said too, and it never passes for having stopped.
      problems.push(`stopped partway: ${told(e)}`);
    }
    check(
      "used on this version, its data backs up and restores whole",
      problems,
    );
  } finally {
    await after.stop();
    check(
      "no store failed on its SQL",
      readFileSync(join(work, "serve-to.log"), "utf8")
        .split("\n")
        .filter((l) =>
          /SQLITE_|no such (?:table|column)|MigrationNameError|migrations: /.test(
            l,
          ),
        )
        .map((l) => l.slice(0, 400)),
    );
  }
  log(`done in ${since(t0)}`);
}

const cleanup = async (): Promise<void> => {
  await Promise.all([stopFrom(), here.cleanup()]);
};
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
  console.log(`upgrade: FAIL (logs in ${work})\n\n${failures.join("\n\n")}`);
  process.exit(1);
}
rmSync(work, { recursive: true, force: true });
console.log("upgrade: ok");

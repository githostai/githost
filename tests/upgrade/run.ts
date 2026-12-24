// The upgrade test: data one version of githost wrote, on the next (docs/contributing/storage.md, "Try
// it on data the live version wrote"). A deploy changes each store's tables in place as it's next used,
// and nothing goes back by itself, so this is what a deploy does to an instance, tried first.
//
//   node tests/upgrade/run.ts --from <commit>      (the version an instance runs: /api/v3/meta says)
//
// 1. Every migration `from` has is here with the same SQL (shipped.ts), and each route its code asks for
//    that's gone here is named, for whoever deploys to look at (routes.ts).
// 2. `from` is checked out beside this one, installed, and served on an empty state folder. Its own
//    seed (tests/upgrade/seed.ts, as `from` has it) fills it through its API and git, so the rows are
//    what that version writes, and seed-more.ts adds what that leaves out. This checkout's reader
//    (snapshot.ts) reads everything back, a read that's refused being a fault, and it's stopped.
// 3. On a copy, a deploy stopped partway: every Worker up to auth is this checkout's, and auth and those
//    after it still the older version's, as they are for about a minute. It answers the same and takes new
//    work, which is there once every Worker is this one's.
// 4. On a copy each, a deploy's first minutes: every Worker is this checkout's, and some of the object classes are
//    still the older version's, six mixes that between them have each class older while each other one is newer
//    (mixes.ts). Each answers the same, opens a person's pages (pages.ts) and takes new work, which is there once
//    every object is this one's. Then once the other way round, as it is for some seconds: every object is this
//    checkout's, and the Workers' own code in front of them the older version's.
// 5. This checkout is served on the same folder, at the same address, and the same reader reads
//    everything again: each thing the older version answered is answered the same, and this one may add to it.
// 6. The instance goes on being used, since some faults show only on the next write (carry-on.ts).
// 7. Every object used since the upgrade, and each D1 database, has the tables and columns of a new
//    instance's (objects.ts), at least one of each kind, and no store failed on its SQL.
//
// The seed is made up, so this shows nothing about data it doesn't make, or an instance's real size.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { makeKeys, type KeySet } from "../../config/keys.ts";
import { WORKERS } from "../../config/workers.ts";
import { client, told } from "./client.ts";
import { deployOrder } from "../../scripts/selfhost/order.ts";
import type * as Project from "./project.ts";
import type * as Seed from "./seed.ts";
import { instances, since } from "./serve.ts";
import type * as Serve from "./serve.ts";
import type * as Settled from "./settled.ts";
import { compare, RULES, snapshot } from "./snapshot.ts";
import type * as Join from "../runner/join.ts";
import { carryOn } from "./carry-on.ts";
import { seedImages } from "./images.ts";
import { differing, shapes } from "./objects.ts";
import { behind, mixed, mixes, sharedClasses } from "./mixes.ts";
import { makeProject, projectFacts } from "./project.ts";
import { seed as seedNew } from "./seed.ts";
import { joinComputer } from "../runner/join.ts";
import { notRead, seedMore } from "./seed-more.ts";
import { goneSince } from "./routes.ts";
import { opens } from "./pages.ts";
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
/** How long the seed waits for CI to settle. */
const SETTLE_MS = 600_000;
const log = (s: string): void => {
  process.stderr.write(`[upgrade] ${s}\n`);
};
/**
 * What the next deploy answers differently on purpose, each with the change that decided it. A line goes once
 * the version an instance runs has the change.
 */
const CHANGED = [
  {
    re: /^project\.views\.\d+\.field_sums\.count$/,
    kind: "ignore" as const,
    why: "every view kept so far shows its counts, as it did whatever this said (projects/0030)",
  },
  {
    re: /^principals\..+\.public\.(?:grant|narrowed)$/,
    kind: "ignore" as const,
    why: "an agent has no grant, nor anything that narrows one: its roles decide what it may do (githost#734)",
  },
  {
    re: /^session (?:running|asleep|ended|stopping|starting)\.failed$/,
    kind: "ignore" as const,
    why: "a session no longer answers `failed`: `ending` says why it stopped (#373)",
  },
  {
    re: /^repos\.[^.]+\.pull\.\d+\.(?:reviews|threads)\.\d+\.node_id$/,
    kind: "ignore" as const,
    why: "a review's or a thread's node id names its pull request, so GraphQL can read it by that (githost#614)",
  },
  {
    re: /^repos\.[^.]+\.protection\.[^.]+ rules\.\d+\.parameters\.bypass_(?:actors|teams)$/,
    kind: "ignore" as const,
    why: "a branch's rules, which any reader may ask for, leave out who may skip them, as GitHub's do: the rule itself tells whoever may change it, and seed-more.ts compares that (githost#603)",
  },
];
/** What the backup's compare allows to differ, and a page's address, which is worked out and never stored. */
const SAME = [
  ...RULES,
  ...CHANGED,
  { re: /(^|\.)html_url$/, kind: "ignore" as const, why: "not stored" },
];
/** What's answered differently only while a deploy is going out, before every object has switched. */
const MEANWHILE = [
  ...SAME,
  {
    re: /^repos\.[^.]+\.pull\.\d+\.(?:comments|threads\.\d+\.comments|reviewComments\.\d+)\.\d+\.subject_type$/,
    kind: "ignore" as const,
    why: "a repository's older object doesn't say what a review comment is on, nor whether it's outdated: every comment it has is on a line, and is read as one (githost#811)",
  },
];
const failures: string[] = [];
/** How many differences one check names. */
const SHOWN = 300;
/** How many kinds of error a serve's log is quoted for. */
const ERRORS_SHOWN = 12;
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

/** Each version, built once for every serve of it (scripts/prebuild.ts). */
function built(checkout: string, name: string): string {
  const dir = join(work, `built-${name}`);
  execFileSync(process.execPath, ["scripts/prebuild.ts", dir], {
    cwd: checkout,
    stdio: ["ignore", 2, 2],
  });
  return dir;
}

/** `serve`, from the build in `dir`. One at a time: a serve reads where its build is from the environment. */
async function servedFrom<T>(dir: string, serve: () => Promise<T>): Promise<T> {
  process.env["GITHOST_PREBUILT"] = dir;
  try {
    return await serve();
  } finally {
    delete process.env["GITHOST_PREBUILT"];
  }
}

/**
 * The older version's build, but for the Workers a deploy has replaced when auth's turn comes: for about a
 * minute those run the newer code and every other the older, against databases that are migrated already.
 */
function partway(older: string, newer: string): string {
  const dir = join(work, "built-partway");
  cpSync(older, dir, { recursive: true });
  for (const name of ["githost-engine", "githost-job-runner"])
    copyFileSync(join(newer, name), join(dir, name));
  const order = deployOrder();
  const first = order.slice(0, order.indexOf("auth"));
  if (!first.includes("repo"))
    throw new Error(`a deploy replaces auth before repo: ${order.join(", ")}`);
  // A Worker the older version hasn't got serves nothing of its data yet, and this checkout's serve needs it.
  for (const w of WORKERS.filter(
    (x) => first.includes(x.role) || !existsSync(join(older, x.dir)),
  )) {
    rmSync(join(dir, w.dir), { recursive: true, force: true });
    cpSync(join(newer, w.dir), join(dir, w.dir), { recursive: true });
  }
  return dir;
}

/**
 * The state's keys, with what this version's serve asks for that the older one's had none of, as a deploy
 * leaves them: a new secret is filled, and a Worker that isn't deployed gets a signing key that no other
 * Worker lists, since a deploy keeps each Worker's own list of signers. What the older version made is
 * kept: it opens what's stored.
 */
function withNewKeys(file: string): void {
  const kept = JSON.parse(readFileSync(file, "utf8")) as KeySet;
  const fresh = makeKeys();
  writeFileSync(
    file,
    JSON.stringify({
      ...kept,
      service: { ...fresh.service, ...kept.service },
      shared: { ...fresh.shared, ...kept.shared },
    }),
    { mode: 0o600 },
  );
}

/**
 * The different errors a serve's requests ended in, a few of them: times, ids and counts aside, many lines say one
 * thing. Not a request's own line.
 */
function errorsIn(label: string, most = ERRORS_SHOWN): string[] {
  const file = join(work, `serve-${label}.log`);
  if (!existsSync(file)) return ["(no log)"];
  const seen = new Map<string, string>();
  for (const line of readFileSync(file, "utf8").split("\n"))
    if (
      /error|exception/i.test(line) &&
      !/^\{"front"|^(?:packs|search): /.test(line)
    ) {
      const kind = line.replace(/\d+|[0-9a-f]{16,}/g, "#").slice(0, 200);
      if (!seen.has(kind)) seen.set(kind, line.slice(0, 600));
    }
  return seen.size === 0 ? ["(no error)"] : [...seen.values()].slice(0, most);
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
  // Said, not failed: a feature may go whole. A rename among them refuses requests until every object has moved.
  for (const r of goneSince(root, from, git(root, "rev-parse", "HEAD")))
    log(`LOOK a route is gone that the older code asks for: ${r}`);
  const old = checkedOut(from);
  log(`${from.slice(0, 10)}: checked out and installed after ${since(t0)}`);
  // `from`'s own code: what these files said then, as far as this uses them.
  // A version from before these files had a folder of their own has them in the backup's.
  const folder = existsSync(join(old, "tests/upgrade/seed.ts"))
    ? "tests/upgrade"
    : "tests/backup";
  const theirs = async <T>(file: string): Promise<T> =>
    (await import(join(old, folder, file))) as T;
  const project = await theirs<typeof Project>("project.ts");
  const joining = await theirs<typeof Join>("../runner/join.ts");
  const { instances: serving } = await theirs<typeof Serve>("serve.ts");
  const { seed } = await theirs<typeof Seed>("seed.ts");
  const { unsettledCi } = await theirs<typeof Settled>("settled.ts");

  const state = join(work, "state");
  mkdirSync(state, { recursive: true });
  const there = serving({ work, root: old, log, acceptance: TOKEN });
  stopFrom = there.cleanup;
  const older = built(old, "older");
  const newer = built(root, "newer");
  log(`both built after ${since(t0)}`);
  const before = await servedFrom(older, () => there.serve(state, "from"));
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
    // A version from before githost#734 gives an agent a grant.
    grants: existsSync(join(old, "packages/lib/src/grant.ts"))
      ? (
          await theirs<{ GRANT_PERMISSIONS: readonly string[] }>(
            "../../packages/lib/src/claims.ts",
          )
        ).GRANT_PERMISSIONS
      : null,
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
  // The older version is still serving, and may hold one of its databases just then: that's looked at again too.
  const unsettled = (): string[] => {
    try {
      return unsettledCi(state);
    } catch (e) {
      if (e instanceof Error && e.message === "database is locked")
        return [e.message];
      throw e;
    }
  };
  let left = unsettled();
  while (left.length > 0 && Date.now() - tw < SETTLE_MS) {
    await new Promise((r) => setTimeout(r, 1000));
    left = unsettled();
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
  withNewKeys(join(state, "keys.json"));
  images?.stopped();
  const wasShaped = shapes(state);
  log(`seeded, read and stopped after ${since(t0)}`);

  /**
   * Part of a deploy, on a copy of the state: `build` answers what the older version did and takes new work, and
   * what was written then reads the same once every Worker and object is this checkout's.
   */
  const seeded = join(work, "state-seeded");
  cpSync(state, seeded, { recursive: true });
  const during = async (
    label: string,
    when: string,
    build: string,
  ): Promise<void> => {
    const copy = join(work, `state-${label}`);
    cpSync(seeded, copy, { recursive: true });
    const failed = failures.length;
    /** One part of it, which stops there when it can't go on, so the next is still tried. */
    const part = async (
      what: string,
      does: () => Promise<readonly string[]>,
    ): Promise<void> => {
      let found: readonly string[];
      try {
        found = await does();
      } catch (e) {
        found = told(e).split("\n");
      }
      check(`${when}, ${what}`, found);
    };
    let written: unknown;
    await part("it's served, and stops", async () => {
      const mid = await servedFrom(build, () =>
        here.serve(copy, label, { again: before }),
      );
      try {
        await part("it answers the same", async () =>
          compare(was, await read(`snap-${label}`), MEANWHILE),
        );
        await part("it takes new work", () =>
          carryOn({
            base: mid.base,
            manifest,
            work: join(work, `on-${label}`),
          }),
        );
        await part("its pages open, and its agents' reads answer", () =>
          opens({
            base: mid.base,
            admin: before.admin,
            adminSession: before.adminSession,
            workers:
              label === "partway" || label === "behind" ? "older" : "newer",
          }),
        );
        written = await read(`snap-${label}-on`);
      } finally {
        await mid.stop();
      }
      const whole = await servedFrom(newer, () =>
        here.serve(copy, `${label}-whole`, { again: before }),
      );
      try {
        await part(
          "what was written reads the same once the deploy is whole",
          async () => compare(written, await read(`snap-${label}-whole`), SAME),
        );
      } finally {
        await whole.stop();
      }
      return [];
    });
    served.push(label, `${label}-whole`);
    // A page that leaves out what it couldn't read opens all the same, and only its log says why.
    await part("nothing its Workers logged is a fault of their code", () =>
      Promise.resolve(
        errorsIn(label, Infinity).filter((l) =>
          /\b(?:Type|Range|Reference)Error\b/.test(l),
        ),
      ),
    );
    if (failures.length > failed)
      failures.push(
        `what its Workers logged:\n  ${errorsIn(label).join("\n  ")}`,
      );
  };
  const served = ["to"];
  await during(
    "partway",
    "partway through a deploy, with auth still the older one",
    partway(older, newer),
  );
  const after = await servedFrom(newer, () =>
    here.serve(state, "to", { again: before }),
  );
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
    check(
      "its pages open, and its agents' reads answer",
      await opens({
        base: after.base,
        admin: before.admin,
        adminSession: before.adminSession,
        workers: "newer",
      }),
    );
    check("used on, it takes new work", [
      ...(await carryOn({
        base: after.base,
        manifest,
        work: join(work, "on"),
      })),
      ...(await more.goOn()),
    ]);
  } finally {
    await after.stop();
  }
  // A new instance of this version, holding the same things: what an upgraded object should have become.
  const fresh = join(work, "state-fresh");
  mkdirSync(fresh, { recursive: true });
  const anew = await servedFrom(newer, () => here.serve(fresh, "fresh"));
  try {
    const its = await seedNew({
      base: anew.base,
      admin: anew.admin,
      adminSession: anew.adminSession,
      acceptance: TOKEN,
      work: join(work, "git-fresh"),
    });
    const itsMore = await seedMore({
      base: anew.base,
      admin: anew.admin,
      adminSession: anew.adminSession,
      manifest: its,
      client,
      project: { makeProject, projectFacts },
      join: { joinComputer },
      grants: null,
    });
    check("seed-more.ts makes the rest on a new instance", itsMore.stopped);
  } finally {
    await anew.stop();
  }
  const { problems, compared, asleep } = differing(
    wasShaped,
    shapes(state),
    shapes(fresh),
  );
  const list = (kinds: ReadonlyMap<string, number>): string =>
    kinds.size === 0
      ? "none"
      : [...kinds].map(([name, n]) => `${String(n)} ${name}`).join(", ");
  log(`tables compared with a new object's: ${list(compared)}`);
  log(`not used since the upgrade, so not compared: ${list(asleep)}`);
  check(
    "each upgraded object and database has the tables and columns of a new one",
    [...(compared.size === 0 ? ["no object was compared"] : []), ...problems],
  );
  // Last: what the older version left goes stale as they run, such as a computer nothing has been heard from.
  for (const [n, old] of mixes(
    sharedClasses(older, newer, WORKERS),
  ).entries()) {
    const label = `mix-${String(n + 1)}`;
    const dir = join(work, `built-${label}`);
    mixed({ older, newer, dir, old, workers: WORKERS });
    await during(
      label,
      `in a deploy's first minutes, with older ${[...old].join(", ")}`,
      dir,
    );
    rmSync(dir, { recursive: true });
  }
  const late = join(work, "built-behind");
  behind({ older, newer, dir: late, workers: WORKERS });
  await during(
    "behind",
    "in a deploy's first seconds, with every object newer than the Workers in front",
    late,
  );
  rmSync(late, { recursive: true });
  check(
    "no store failed on its SQL",
    served
      .map((label) => join(work, `serve-${label}.log`))
      .filter((file) => existsSync(file))
      .flatMap((file) => readFileSync(file, "utf8").split("\n"))
      .filter((l) =>
        /SQLITE_|no such (?:table|column)|MigrationNameError|migrations: /.test(
          l,
        ),
      )
      .map((l) => l.slice(0, 400)),
  );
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

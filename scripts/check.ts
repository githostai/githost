#!/usr/bin/env node
// Check what a change touches, and no more: what a landing and a pull request run. A couple of minutes.
//
//   node scripts/check.ts [--here] [--list] [--no-tests | --types | --quick]      against $GATE_BASE, else origin/main
//
// The program that builds githost has dozens of agents on one computer, so where it keeps an away.ts beside its
// cargo home, this runs on GitHub's machines. GitHub's copy is public and what's pushed there can't be taken back:
// --here checks on this machine, for a fix nobody may read before it's live. CI, and anyone without that file, check here.
// The scans, format, lint, types and the tests that only read source run here before it asks for a machine there (--quick is those alone): about 20 s of
// processor, where 20 of 22 failed checks had failed on lint or types after half an hour in line (2026-12-20).
//
// The source scans, the format of its files, lint over them and all that imports them, the fields it reads that the last
// release doesn't send, the types of
// the packages those are in, and the tests that bear on it (scripts/bearing.ts). A change to styles, words or docs runs only the docs' own suites. Four kinds
// of change bring a guard of their own, since a miss reaches stored data or stops everyone's build:
// - apps/repo's code or migrations: every Domain's alarm budget, that an export accounts for
//   every table, that no aspect leaves the migrations, that the longest queued steps stay within the rows
//   they declare, which a read added several imports away can break, and that each call auth makes is still let in,
//   which auth's own tests can't tell of a handler here;
// - any migration: packages/rest's suite, which runs its queries on the directory's real schema;
// - crates/: clippy over the workspace, and the touched crates' own tests.
// - Cargo.lock, or the code reads' cache: whether an answer it keeps changed and its version didn't.
// - what an image is built from (a Cargo.toml or Cargo.lock, a Dockerfile, .dockerignore, images.ts): the selfhost suite,
//   whose image-tags test catches a crate a Dockerfile stubs.
// What the config decides (config/check.ts) runs when config changed, when a route table did (it holds each route's
// subrequests under the limit, which only production enforces), or when a changed file imports the directory's
// modules, whose one-writer rule it holds (a read of directory/d1 from packages/rest reached main past every check).
//
// A test that quotes a sentence the change removed runs too, though it imports nothing of it (scripts/quoted.ts).
//
// A change to another Worker's client runs all of api's and mcp's tests where they call it, and names any other app that does and runs none.
//
// What it can't see: a test that reaches a changed route over HTTP and neither imports it nor quotes it, and the suites
// that serve githost, though it names one that quotes a removed sentence, and at its end each one the change edits. Every suite runs on main (`gate.ts --all`), which finds those; a red there is fixed on main.
// --list says what would run. --no-tests runs no test at all, guards included: whoever asks chose their own, and
// main's run has the rest. For a migration it says which guards to run by hand. --types checks the types,
// .astro files aside, and runs the tests that only read source: what a merge of main into a checked change, or a last line
// added after its check, can break (a page's :global( landed so, 2026-12-29). --quick is the steps that take seconds.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  bearing,
  callersOf,
  imageSuites,
  importersOf,
  pagesReached,
  poolsOn,
  rowsReached,
  unrun,
} from "./bearing.ts";
import { changedFiles } from "./changed.ts";
import { migrationsSaid } from "./migrations-said.ts";
import { NODE_TEST } from "./node-test.ts";
import { quoting } from "./quoted.ts";

const root = join(import.meta.dirname, "..");
const args = process.argv.slice(2);
const unknown = args.filter(
  (a) => !["--list", "--no-tests", "--types", "--quick", "--here"].includes(a),
);
if (unknown.length > 0) {
  console.error(`check: no such option: ${unknown.join(" ")}`);
  process.exit(2);
}
const base = process.env.GATE_BASE ?? "origin/main";
/** What "passed" leaves out, said after it: a change's own tests in a suite no check of a change runs. */
const leftOut = (files: readonly string[]): string => {
  const not = unrun(files.filter((f) => existsSync(join(root, f))));
  return not.length === 0
    ? ""
    : `not run: ${not.join(", ")}, which this change edits. Run ${not.length === 1 ? "it" : "them"} before you land: docs/contributing/checks.md, "What it can't see"`;
};
/**
 * An image's own tests that this check doesn't run, and how to. The runner's take 6 to 8 minutes, so a check on GitHub's
 * machines runs them on a second one beside the rest; the agents' image takes about 20 (2026-12-28, #288).
 */
const imagesLeft = (files: readonly string[], ran: boolean): string[] =>
  imageSuites(files)
    .filter((s) => !(ran && s === "job-image"))
    .map((s) => {
      const run = `node scripts/gate.ts --only ${s}`;
      return `not run: the tests in ${s === "codespace" ? "the agents'" : "the runner's"} image, which this change reaches. They run only on GitHub's machines, so before you land: ${existsSync(away) ? `node ${away} -- "${run}"` : run}`;
    });
const cargoHome = process.env.CARGO_HOME ?? "";
const away = join(cargoHome, "..", "away.ts");
/** How many machines share a Workers pool's tests, when a change reaches them all. */
const POOL_PARTS = 3;
// The types alone stay here: a landing looks at them again each time main moves, and a machine there takes minutes to start.
if (
  !["--here", "--list", "--types", "--quick"].some((f) => args.includes(f)) &&
  (process.env.CI ?? "") === "" &&
  cargoHome !== "" &&
  existsSync(away)
) {
  const uncommitted = execFileSync("git", ["status", "--porcelain"], {
    cwd: root,
    encoding: "utf8",
  });
  if (uncommitted !== "") {
    console.error(
      "check: this runs on GitHub, which sees only what's committed, and this tree has changes that aren't. Commit them, or check on this machine with --here.",
    );
    process.exit(2);
  }
  // What fails in seconds is said here, not after the wait for a machine. A checkout with nothing installed can't.
  if (existsSync(join(root, "node_modules"))) {
    // An origin/main hours old makes others' work look like this change's.
    if (process.env.GATE_BASE === undefined)
      spawnSync("git", ["fetch", "-q", "origin", "main"], { cwd: root });
    const quick = spawnSync(
      process.execPath,
      [join(root, "scripts/check.ts"), "--quick"],
      { cwd: root, stdio: "inherit" },
    );
    if (quick.status !== 0) {
      console.error(
        "check: stopped here, before asking for a machine. If what failed isn't in your change, merge main and run `pnpm install`.",
      );
      process.exit(quick.status ?? 1);
    }
  }
  console.log(
    "check: on GitHub's machines, where anyone can read it. --here checks on this one.",
  );
  // That machine is told which files changed and has no base to read the change itself against.
  const quoted = quoting(root, base);
  const there = `GATE_POOLS=beside GATE_QUOTED='${quoted.join(",")}' node scripts/check.ts${args.includes("--no-tests") ? " --no-tests" : ""}`;
  const its = changedFiles(root, base) ?? [];
  const image =
    !args.includes("--no-tests") && imageSuites(its).includes("job-image");
  if (image)
    console.log(
      "check: this reaches the runner's image, so its own tests run too, on a second machine: 6 to 8 minutes.",
    );
  const rows = !args.includes("--no-tests") && rowsReached(its);
  if (rows)
    console.log(
      "check: this reaches a Worker that keeps rows, so what its requests read and write is held to its ceilings too, on another machine: 7 to 11 minutes.",
    );
  // auth's pool takes 24 minutes on one machine and repo's 22 (2026-12-29).
  const pools = args.includes("--no-tests") ? [] : poolsOn(root, its);
  if (pools.length > 0)
    console.log(
      `check: every test in the Workers pool of ${pools.join(" and ")} runs on what this changes, so they all run, on ${String(pools.length * POOL_PARTS)} more machines.`,
    );
  const beside = [
    ...pools.flatMap((dir) =>
      Array.from(
        { length: POOL_PARTS },
        (_, i) =>
          `pnpm --filter ./${dir} exec vitest run --shard=${String(i + 1)}/${String(POOL_PARTS)}`,
      ),
    ),
    ...(image ? ["node scripts/gate.ts --only job-image"] : []),
    ...(rows ? ["node scripts/gate.ts --only rows-quick"] : []),
  ];
  const run = spawn(process.execPath, [away, "--", there, ...beside], {
    cwd: root,
    stdio: "inherit",
  });
  // Stopped here, it's stopped there: away.ts cancels its run and deletes its branch.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => run.kill(signal));
  const code = await new Promise<number>((done) => {
    run.on("error", (e) => {
      console.error(`check: ${e.message}`);
      done(1);
    });
    run.on("close", (c) => done(c ?? 1));
  });
  // That machine said it too, in a log nobody opens after "all 1 passed".
  const left = leftOut(its);
  if (left !== "") console.log(`check: ${left}`);
  for (const line of imagesLeft(its, image)) console.log(`check: ${line}`);
  if (rows)
    console.log(
      "check: rows: each use was held to its own ceiling. What a whole action comes to, across every object it reaches, wasn't: only main's run holds that, or node scripts/gate.ts --only rows (about 27 minutes).",
    );
  for (const line of migrationsSaid(root, its)) console.log(`check: ${line}`);
  process.exit(code);
}
const changed = changedFiles(root, base);
if (changed === undefined) {
  console.error(
    (process.env.CI ?? "") === ""
      ? `check: git can't say what changed since ${base}: fetch it, or set GATE_BASE`
      : `check: git can't say what changed since ${base}, which this machine doesn't have. Run node scripts/check.ts on your own machine, not through away.ts: it asks for one of these itself, and tells it what changed.`,
  );
  process.exit(2);
}
// A change that seems to touch hundreds of files is usually a base that's hours behind main (an origin/main
// nobody fetched), and checking it runs nearly every suite on this machine: say so instead.
const MANY = 300;
if (
  changed.length > MANY &&
  process.env.GATE_BASE === undefined &&
  process.env.GATE_FILES === undefined &&
  !args.includes("--list")
) {
  console.error(
    `check: ${String(changed.length)} files changed since ${base}, which is probably behind main. ` +
      "Fetch main and set GATE_BASE to it (land.ts does), or run it on GitHub with away.ts.",
  );
  process.exit(2);
}
// What's deleted has nothing left to check, but what imported it does: the types say so.
const files = changed.filter((f) => existsSync(join(root, f)));

interface Step {
  name: string;
  cmd: readonly [string, ...string[]];
}
const steps: Step[] = [];
const step = (name: string, ...cmd: [string, ...string[]]): void =>
  void steps.push({ name, cmd });

const packageOf = (f: string): string | undefined =>
  /^(?:apps|packages)\/[^/]+(?=\/)/.exec(f)?.[0];
const ts = files.filter((f) => /\.tsx?$/.test(f));
const code = files.filter((f) => /\.(?:tsx?|astro)$/.test(f));
/** What decides everyone's types: a dependency's version, or the settings every package extends. */
const EVERYONES = [
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "package.json",
  "tsconfig.base.json",
];
const everyones = changed.some((f) => EVERYONES.includes(f));

// First, and whatever changed: what stops everyone's landing if it reaches main (scripts/paths.ts, sources.ts).
step("scans", "node", "scripts/gate.ts", "--preflight");
if (ts.length > 0) step("format", "pnpm", "exec", "oxfmt", "--check", ...ts);
if (code.length > 0 || everyones)
  step("astro-types", "node", "scripts/astro-types.ts");
/** What the change can put a type error in: its files, and all that imports them, directly or through others. */
const reached = [...new Set([...code, ...importersOf(root, changed)])].filter(
  (f) => /\.(?:tsx?|astro)$/.test(f) && existsSync(join(root, f)),
);
// Lint reads types too, so it covers the same. A file main broke elsewhere is main's to fix, not this change's.
if (everyones || changed.includes(".oxlintrc.json") || reached.length > 500)
  step("lint", "pnpm", "exec", "oxlint");
else if (reached.length > 0)
  step("lint", "pnpm", "exec", "oxlint", ...reached.sort());

// What a change reads from another part's answer that the last release doesn't send yet (its own first lines say more).
const crossing = changed.filter((f) =>
  /^(?:apps|packages)\/[^/]+\/src\/.*\.ts$/.test(f),
);
if (crossing.length > 0)
  step(
    "answers",
    "node",
    "apps/astro-check/answers.ts",
    `--base=${base}`,
    ...crossing,
  );

// The types a mod's author downloads are made from these (scripts/mod-types.ts), and half a second says whether they were.
if (
  changed.some((f) =>
    /^(?:apps\/hooks\/src|packages\/github-shapes\/src|scripts\/mod-types\.ts|apps\/web\/public\/mods\.d\.ts)/.test(
      f,
    ),
  )
)
  step("mod-types", "node", "scripts/mod-types.ts", "--check");

/**
 * The parts whose types these files can break, each a tsc of its own: a package's folder, "tests/ui", or "." for the
 * rest. "all" where one decides everyone's types.
 */
function partsOf(
  of: readonly string[],
  typed: ReadonlySet<string>,
): "all" | Set<string> {
  if (of.some((f) => EVERYONES.includes(f))) return "all";
  const parts = new Set<string>();
  for (const f of typed) {
    parts.add(packageOf(f) ?? ".");
    if (f.startsWith("tests/ui/")) parts.add("tests/ui");
    if (f === "tsconfig.json") parts.add(".");
  }
  return parts;
}
/** The files whose types a change reaches, and the settings it touches. */
const typedOf = (of: readonly string[], reaches: readonly string[]) =>
  new Set([
    ...reaches,
    ...of.filter((f) => /(?:^|\/)(?:package|tsconfig)\.json$/.test(f)),
  ]);
const typed = typedOf(changed, reached);
let parts = partsOf(changed, typed);
// GATE_CHECKED: the main these types last passed on, before the newest was merged in (land.ts sets it). A part that
// only this change reaches is as it was then, and one that only main's commits reach is as main has it, so what the two
// can newly break is what both reach. Without this, a change to pnpm-lock.yaml checked every package, 12 to 14 minutes,
// each time main moved, and main moved sooner (2026-12-21, #722).
const checkedOn = process.env.GATE_CHECKED ?? "";
if (args.includes("--types") && checkedOn !== "") {
  const theirs = execFileSync(
    "git",
    [
      "-c",
      "core.quotePath=false",
      "diff",
      "--name-only",
      "--no-renames",
      checkedOn,
      base,
    ],
    { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 },
  )
    .split("\n")
    .filter((f) => f !== "");
  const reaches = [
    ...new Set([...theirs, ...importersOf(root, theirs)]),
  ].filter((f) => /\.(?:tsx?|astro)$/.test(f) && existsSync(join(root, f)));
  const its = partsOf(theirs, typedOf(theirs, reaches));
  const ours = parts;
  if (ours === "all") parts = its;
  else if (its !== "all")
    parts = new Set([...ours].filter((part) => its.has(part)));
}
if (parts === "all" && args.includes("--types")) {
  // `pnpm typecheck` without the pages' own checker, which --types leaves out whatever changed (below, `soon`).
  step("types-ui", "pnpm", "exec", "tsc", "-p", "tests/ui");
  step("types-root", "pnpm", "exec", "tsc", "-p", ".");
  step(
    "types",
    "pnpm",
    "-r",
    "--filter",
    "!./apps/astro-check",
    "--if-present",
    "typecheck",
  );
} else if (parts === "all") step("types", "pnpm", "typecheck");
else {
  if (parts.has("tests/ui"))
    step("types-ui", "pnpm", "exec", "tsc", "-p", "tests/ui");
  if (parts.has(".")) step("types-root", "pnpm", "exec", "tsc", "-p", ".");
  const packages = new Set(
    [...parts].filter((part) => part !== "." && part !== "tests/ui"),
  );
  if (packages.size > 0)
    step(
      "types",
      "pnpm",
      ...[...packages].sort().flatMap((p) => ["--filter", `./${p}`]),
      "--if-present",
      "typecheck",
    );
  // Pages have a checker of their own, which takes minutes over all of them: the ones touched, and those that
  // import what changed. All of them when the checker itself changed.
  const pages = packages.has("apps/astro-check")
    ? []
    : [...typed].filter((f) => /^apps\/web\/.*\.astro$/.test(f));
  if (pages.length > 0)
    step(
      "types-pages",
      "node",
      "apps/astro-check/check.ts",
      ...pages.sort().map((f) => f.slice("apps/web/".length)),
    );
}

const noTests = args.includes("--no-tests");
const tests = noTests ? { run: [], shared: [] } : bearing(root, files);
const chosen = new Set(tests.run);
const repo = changed.some((f) =>
  /^apps\/repo\/(?:src|migrations)\/.*\.(?:ts|sql)$/.test(f),
);
if (repo && !noTests)
  for (const t of [
    "alarms",
    "auth-calls",
    "export",
    "port-calls",
    "queued-limits",
  ])
    chosen.add(`apps/repo/test/${t}.test.ts`);
// Those that hold one Worker's calls to another's route table (githost/githost#1205): a row that stops taking a caller
// breaks nothing in its own Worker's tests.
if (
  !noTests &&
  changed.some((f) =>
    /^apps\/(?:api|auth|engine|repo)\/src\/(?:.*[/-])?(?:routes|git-table)\.ts$/.test(
      f,
    ),
  )
)
  for (const t of [
    "api/test/engine-calls",
    "engine/test/agent-egress",
    "git/test/own-calls",
    "repo/test/port-calls",
  ])
    chosen.add(`apps/${t}.test.ts`);
// The tests that read a Worker's whole route table: its clients, contract, declared rows, and lists of routes. A route table is near
// so many tests that bearing keeps only those named for it: auth's stop routes landed with no client case, and the
// next to touch the table met the failure (2026-12-20).
if (!noTests)
  for (const f of changed) {
    const app = /^(apps\/[^/]+)\/src\/routes\.ts$/.exec(f)?.[1];
    if (app === undefined) continue;
    // Whatever its name: api's admin.test.ts lists the admin routes GitHub has (6c353c2c0a5 added one, unlisted).
    for (const t of globSync(`${app}/test/**/*.test.ts`, { cwd: root })) {
      const text = readFileSync(join(root, t), "utf8");
      const named = /(?:client|contract|rows-declared|routes)\.test\.ts$/.test(
        t,
      );
      if (
        (named && /\w_ROUTES\b|\bRoutes\./.test(text)) ||
        /\b[A-Z]+_ROUTES\b[\s\S]{0,200}?\.(?:map|filter|length)\b|\[\s*\.\.\.Routes\./.test(
          text,
        )
      )
        chosen.add(t);
    }
  }
// An aspect's own part of that table, or of the queues', is near as many: the contract holds the whole Worker's under the most
// calls one invocation may make. repo's dead letters went to 101 of 100 on main, past a check that ran the types alone (2026-12-22).
if (!noTests)
  for (const f of changed) {
    const app = /^(apps\/[^/]+)\/src\/.*[-/](?:routes|table)\.ts$/.exec(f)?.[1];
    const contract = `${app ?? ""}/test/contract.test.ts`;
    if (app !== undefined && existsSync(join(root, contract)))
      chosen.add(contract);
  }
// The plugin is one file, near all of its tests, so bearing would leave them to its types. They're some 400 cases in four
// seconds: a hook the install guide doesn't tell of passed two checks without them (2026-12-23).
const PLUGIN = "plugins/githost/hooks/";
if (!noTests && changed.some((f) => f.startsWith(PLUGIN)))
  for (const t of globSync("plugins/githost/test/**/*.test.ts", { cwd: root }))
    chosen.add(t);
// The web's pages and server islands against the web suite's ceilings and requests, from the files alone, in under a
// second. Any .astro file can draw an island.
if (
  !noTests &&
  changed.some((f) =>
    /^(?:apps\/web\/src\/(?:pages\/|.*\.astro$)|tests\/web\/)/.test(f),
  )
)
  chosen.add("tests/build/pages-asked.test.ts");
// The docs name routes, tools and shots that code serves, so either side can break them: a doc naming a route,
// or api dropping one the docs name (157f1d3365 did, and main went red past every check). The web's docs suite
// takes a few seconds, so it runs whatever changed; mcp's, which reads the tool list against the docs, runs when
// the docs change (bearing finds it for mcp's own changes).
if (!noTests) chosen.add("apps/web/test/docs.test.ts");
if (!noTests && changed.some((f) => f.startsWith("docs/")))
  chosen.add("apps/mcp/test/docs.test.ts");
// The web's ui.test serves the built Worker against the mock API, so it imports no page and no import leads to
// it. A change that reaches a page, or to the web's own code or its mock, runs it: #347's topics read a field
// the mock Repo lacked, and nine pages went to "This page didn't load" on main past every check.
if (
  !noTests &&
  (changed.some((f) =>
    /^apps\/web\/(?:src\/.*\.(?:tsx?|astro)|test\/mock\/.*\.ts)$/.test(f),
  ) ||
    pagesReached(root, changed).pages.length > 0)
)
  chosen.add("apps/web/test/ui.test.ts");
// Another Worker's client, called by routes these two answer: all their tests, which reach it over HTTP alone (callersOf).
// Of 200 changes up to 2026-12-23, one in eight brought api's this way, some three minutes on a machine the check has
// already; any file api reaches would have been one in four. auth's take 24 (2026-12-29), so it's only named.
const ALL_FOR_A_CLIENT = ["apps/api", "apps/mcp"];
const callers = noTests ? new Map<string, string[]>() : callersOf(root, files);
for (const app of ALL_FOR_A_CLIENT)
  if (callers.has(app))
    for (const t of globSync(`${app}/test/**/*.test.ts`, { cwd: root }))
      chosen.add(t);
// GATE_QUOTED: chosen already, where the base is.
const quoted = noTests
  ? []
  : (process.env.GATE_QUOTED?.split(",") ?? quoting(root, base)).filter(
      (t) => t !== "",
    );
const suites = quoted.filter((t) => t.startsWith("tests/"));
for (const t of quoted) if (!suites.includes(t)) chosen.add(t);
if (suites.length > 0)
  console.log(
    `check: this removes words that ${suites.join(", ")} quote${suites.length === 1 ? "s" : ""}. No check of a change runs those: look, and correct what they expect.`,
  );

/** Whether a package's test file runs in the Workers runtime (vitest), or under node --test. */
const inWorkerd = (dir: string, file: string): boolean => {
  const { scripts } = JSON.parse(
    readFileSync(join(root, dir, "package.json"), "utf8"),
  ) as { scripts?: Record<string, string> };
  const script = scripts?.test ?? "";
  if (!script.includes("vitest")) return false;
  return !script.includes("node --test") || file.startsWith("test/workerd/");
};
// What every test of a Workers pool runs on, which none of them imports. GATE_POOLS=beside: other machines have them.
if (!noTests && process.env.GATE_POOLS !== "beside")
  for (const dir of poolsOn(root, changed))
    for (const t of globSync(`${dir}/test/**/*.test.ts`, { cwd: root }))
      if (inWorkerd(dir, t.slice(dir.length + 1))) chosen.add(t);
/**
 * The tests that only read source files: nothing built, a few seconds together. They're a step of their own, so
 * `--quick` runs them on the author's machine. Five checks in a day were refused by one of these, some for a single
 * raw length, after four minutes of the web's other tests on GitHub (2026-12-28, #288).
 */
const READS = [
  "apps/web/test/custom-properties.test.ts",
  "apps/web/test/global-reach.test.ts",
  "apps/web/test/no-capture.test.ts",
  "apps/web/test/routes.test.ts",
  "apps/web/test/spacing.test.ts",
  "tests/build/pages-asked.test.ts",
].filter((t) => chosen.has(t));
if (READS.length > 0) step("reads", "node", ...NODE_TEST, ...READS);
const byRunner = new Map<
  string,
  { dir: string; workerd: boolean; at: string[] }
>();
for (const t of [...chosen].sort()) {
  if (READS.includes(t)) continue;
  const dir = packageOf(t) ?? ".";
  const file = dir === "." ? t : t.slice(dir.length + 1);
  const workerd = dir !== "." && inWorkerd(dir, file);
  const key = `${dir}${workerd ? " workerd" : ""}`;
  const group = byRunner.get(key) ?? { dir, workerd, at: [] };
  group.at.push(file);
  byRunner.set(key, group);
}
// The wasm these packages' tests load, for these sources: copied when the bin cache has it.
if (
  [...byRunner.values()].some((g) => /^apps\/(?:repo|git|engine)$/.test(g.dir))
)
  step(
    "wasm",
    "node",
    "--input-type=module-typescript",
    "-e",
    'import { buildWasm } from "./scripts/build.ts"; await buildWasm();',
  );
for (const [name, { dir, workerd, at }] of byRunner)
  step(
    `tests ${name}`,
    "pnpm",
    ...(dir === "." ? [] : ["--filter", `./${dir}`]),
    "exec",
    ...(workerd ? ["vitest", "run"] : ["node", ...NODE_TEST]),
    ...at,
  );
if (!noTests && changed.some((f) => f.endsWith(".sql")))
  step(
    "rest on the real schema",
    "pnpm",
    "--filter",
    "./packages/rest",
    "test",
  );
/** Whether a changed file imports one of the directory's modules, by name or by path into the package. */
const readsDirectory = changed.some(
  (f) =>
    /\.(?:ts|tsx|astro)$/.test(f) &&
    existsSync(f) &&
    /@githost\/directory\/|packages\/directory\/src\//.test(
      readFileSync(f, "utf8"),
    ),
);
if (
  !noTests &&
  (readsDirectory ||
    changed.some((f) =>
      /^(?:config\/|apps\/[^/]+\/(?:resources|cloudflare\.config|wrangler\.config|src\/(?:.*[/-])?routes)\.ts$)/.test(
        f,
      ),
    ))
)
  step("config", "node", ...NODE_TEST, "config/check.ts");
if (
  changed.some((f) => /^(?:crates\/|Cargo\.|\.cargo\/|rust-toolchain)/.test(f))
) {
  step("cargo-fetch", "cargo", "fetch", "--locked");
  step(
    "clippy",
    "cargo",
    "clippy",
    "--workspace",
    "--all-targets",
    "--offline",
    "--",
    "-D",
    "warnings",
  );
  // githostd for Windows, where the crates it's made of can break it too: on GitHub's machines alone.
  step("windows", "node", "scripts/windows.ts");
  const crates = new Set(
    files.flatMap((f) => {
      const dir = /^crates\/[^/]+(?=\/)/.exec(f)?.[0];
      if (dir === undefined) return [];
      const name = /^name = "([^"]+)"/m.exec(
        readFileSync(join(root, dir, "Cargo.toml"), "utf8"),
      )?.[1];
      return name === undefined ? [] : [name];
    }),
  );
  if (crates.size > 0 && !noTests)
    step(
      "cargo",
      "cargo",
      "test",
      "--offline",
      ...[...crates].flatMap((c) => ["-p", c]),
    );
}
// The code reads kept for a day, against what the engine answers now: a library's new release
// changes only Cargo.lock, and the version is raised in a file of apps/repo, neither of which runs the engine's tests.
if (
  !noTests &&
  changed.some((f) =>
    /^(?:Cargo\.lock|apps\/repo\/src\/code\/code-(?:cache|ops)\.ts)$/.test(f),
  ) &&
  !files.some((f) => f.startsWith("crates/engine/"))
)
  step("kept-answers", "cargo", "test", "-p", "githost-engine", "kept_answers");
// What an image is built from: its tag must hash every crate a binary reaches, or the image builds from stubs and
// fails (#463 gave githostd two crates its Dockerfile stubbed, and nothing here ran the test that says so). About 45 s.
if (
  !noTests &&
  changed.some((f) =>
    /(?:^|\/)(?:Cargo\.toml|Cargo\.lock|[^/]*Dockerfile|\.dockerignore)$|^scripts\/selfhost\/images\.ts$/.test(
      f,
    ),
  )
)
  step("selfhost", "node", "tests/selfhost/run.ts", "--no-build");

// The pages' own checker starts from nothing each time: 409 of the 509 s a look after a merge took on the shared Mac
// (2026-12-20). The whole check has it, and main's run of every suite.
const soon = steps.filter((s) => s.name !== "types-pages");
const wanted = args.includes("--types")
  ? soon.filter((s) => /^(?:(?:astro-)?types|reads)/.test(s.name))
  : args.includes("--quick")
    ? soon.filter((s) =>
        /^(?:scans|format|lint|astro-types|answers|reads|types)/.test(s.name),
      )
    : steps;
console.log(
  `check: ${String(changed.length)} changed file(s), ${String(chosen.size)} test file(s) bear on them`,
);
// First, so its author can ask while the tests run, and again at the end, where it's read.
const migrations = args.includes("--types")
  ? []
  : migrationsSaid(root, changed);
for (const line of migrations) console.log(`check: ${line}`);
if (noTests && changed.some((f) => /^apps\/repo\/migrations\//.test(f)))
  console.log(
    "check: this changes the repo's migrations, and no test runs here: run apps/repo's alarms and export tests yourself before it lands",
  );
for (const { file, reached } of tests.shared)
  if (!file.startsWith(PLUGIN))
    console.log(
      `check: ${file} is shared by ${String(reached)} test files: its types are checked, and main's full run has the rest`,
    );
for (const [app, clients] of callers)
  if (![...chosen].some((t) => t.startsWith(`${app}/test/`)))
    console.log(
      `check: ${app} calls ${clients.join(", ")}, and none of its tests run here: main's full run has them, or run \`pnpm --filter ./${app} test\` with away.ts before you land`,
    );
if (args.includes("--list")) {
  for (const s of wanted) console.log(`${s.name}: ${s.cmd.join(" ")}`);
  process.exit(0);
}

// One at a time, each saying how long it took; a failure doesn't hide the next one's, though the tests wait for the steps before them (SOON).
const failed: string[] = [];
/**
 * The steps before the tests. One of them failed is a change to check again whatever the tests say, so the tests don't start:
 * four checks in a day held a page's type error, found in seconds, for the 11 to 20 minutes the rest took (2026-12-29, #288).
 */
const SOON = /^(?:scans|format|lint|astro-types|answers|mod-types|reads|types)/;
let stoppedAt: string | undefined;
let current: ReturnType<typeof spawn> | undefined;
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const)
  process.on(signal, () => {
    current?.kill(signal);
    process.exit(code);
  });
const began = performance.now();
for (const { name, cmd } of wanted) {
  if (failed.length > 0 && !SOON.test(name)) {
    stoppedAt = name;
    break;
  }
  const t = performance.now();
  console.log(`\n== ${name}`);
  const ok = await new Promise<boolean>((done) => {
    const [bin, ...rest] = cmd;
    current = spawn(bin, rest, {
      cwd: root,
      stdio: ["ignore", "inherit", "inherit"],
    });
    current.on("error", (e) => {
      console.error(e.message);
      done(false);
    });
    current.on("close", (c) => done(c === 0));
  });
  if (!ok) failed.push(name);
  console.log(
    `${ok ? "ok  " : "FAIL"} ${name} ${((performance.now() - t) / 1000).toFixed(0)} s`,
  );
}
// A part that passed never reads as the whole check: --quick's line stands in a log while the tests are still to come.
const passed = args.includes("--types")
  ? READS.length > 0
    ? "the types and the tests that only read source passed, and nothing else has run"
    : "the types passed, and nothing else has run"
  : args.includes("--quick")
    ? "the quick steps passed, and the rest of the tests are still to run"
    : noTests
      ? "passed, with no test run"
      : "passed";
const left =
  noTests || args.includes("--types") || args.includes("--quick")
    ? ""
    : leftOut(files);
console.log(
  `\ncheck: ${failed.length === 0 ? passed : `FAILED: ${failed.join(", ")}`} in ${((performance.now() - began) / 1000).toFixed(0)} s${stoppedAt === undefined ? "" : `; stopped before "${stoppedAt}", so the tests haven't run`}${left === "" ? "" : `; ${left}`}`,
);
if (!args.includes("--quick")) {
  for (const line of migrations) console.log(`check: ${line}`);
  // On GitHub's machine, whoever asked for it says this where its author reads.
  if (!args.includes("--types") && process.env.GITHUB_ACTIONS !== "true") {
    for (const line of imagesLeft(changed, false))
      console.log(`check: ${line}`);
    if (rowsReached(changed))
      console.log(
        "check: not run: what this reads and writes against its row ceilings: node scripts/gate.ts --only rows-quick",
      );
  }
}
process.exit(failed.length === 0 ? 0 : 1);

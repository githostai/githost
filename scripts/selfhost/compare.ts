// What a deploy would change, before it does: `node scripts/selfhost/compare.ts <host or commit> [<new commit>]`.
//
//   node scripts/selfhost/compare.ts githost.example.com         from what that instance runs to this checkout
//   node scripts/selfhost/compare.ts 1a2b3c4d5e6f origin/main    from one commit to another
//
// It prints the commits in between, each new migration for whoever deploys to read (docs/selfhost/deploy.md, "Before
// a deploy"), the routes that came and went (tests/upgrade/routes.ts), what may leave kept answers out of date, and whether a migration's number still means
// what it means on the live commit. It exits 1 when one doesn't: an object that recorded a number under another name
// refuses to start, and so would every request to it. A few git commands and at most one request, so it takes seconds.
import { execFileSync } from "node:child_process";
import { setGlobalProxyFromEnv } from "node:http";
import { goneSince, newSince } from "../../tests/upgrade/routes.ts";
import { root } from "./images.ts";

/** One migration file: its folder, which is one aspect's or one D1 database's, its number, and its path. */
interface MigrationFile {
  readonly folder: string;
  readonly number: number;
  readonly path: string;
}

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  }).trim();

function migrationsAt(dir: string, commit: string): MigrationFile[] {
  return git(dir, "ls-tree", "-r", "--name-only", commit)
    .split("\n")
    .flatMap((path) => {
      const [, folder, number] =
        /^(.*\/migrations\/.+)\/(\d{4})-[^/]+\.sql$/.exec(path) ?? [];
      return folder === undefined || number === undefined
        ? []
        : [{ folder, number: Number(number), path }];
    });
}

/** A file's migrations written in code, not SQL: entries of a list that have `run` (packages/lib/src/migrate.ts). */
export function codeMigrationsIn(source: string): string[] {
  const entry =
    /aspect: "([^"]+)",\s*version: (\d+),\s*name: "([^"]+)",\s*(?:\/\/[^\n]*\s*)*run\b/g;
  return [...source.matchAll(entry)].map(
    ([, aspect, version, name]) =>
      `${String(aspect)} ${String(version)}, ${String(name)}`,
  );
}

/** Every migration written in code at `commit`, each with the file it's in. */
function codeMigrationsAt(dir: string, commit: string): string[] {
  const files = git(
    dir,
    ...["ls-tree", "-r", "--name-only", commit, "--", "apps", "packages"],
  )
    .split("\n")
    .filter((f) => /\/src\/.*\.ts$/.test(f) && !f.endsWith(".test.ts"));
  const having = new Set(
    git(dir, "grep", "-lE", 'aspect: "', commit, "--", "apps", "packages")
      .split("\n")
      .map((f) => f.slice(commit.length + 1)),
  );
  return files
    .filter((f) => having.has(f))
    .flatMap((f) =>
      codeMigrationsIn(git(dir, "show", `${commit}:${f}`)).map(
        (m) => `${f}: ${m}`,
      ),
    );
}

const key = (m: MigrationFile): string => `${m.folder}/${String(m.number)}`;

export interface MigrationChanges {
  /** The files `to` has and `from` doesn't: what the deploy would run. */
  readonly added: readonly string[];
  /** Numbers that don't mean at `to` what they mean at `from`, a line each. None is what a deploy needs. */
  readonly problems: readonly string[];
}

/**
 * The migrations a deploy from `from` to `to` would run, and what's wrong with their numbers. A number missing in
 * between isn't: one may be a migration in code, and `checkMigrations` refuses a real gap in every test.
 */
export function migrationChanges(
  dir: string,
  from: string,
  to: string,
): MigrationChanges {
  const old = new Map(migrationsAt(dir, from).map((m) => [key(m), m]));
  const now = migrationsAt(dir, to);
  const folders = new Set(now.map((m) => m.folder));
  const problems: string[] = [];
  const seen = new Map<string, MigrationFile>();
  for (const m of now) {
    const twin = seen.get(key(m));
    if (twin !== undefined)
      problems.push(`${twin.path} and ${m.path} have the same number`);
    seen.set(key(m), m);
    const was = old.get(key(m));
    if (was !== undefined && was.path !== m.path)
      problems.push(`${was.path} is live, and here that number is ${m.path}`);
  }
  // A whole aspect may go (its tables dropped by one that stays), and an aspect's files may be folded into the last.
  // Anything else that's missing is an entry taken out of a list that only grows.
  for (const [k, m] of old) {
    if (seen.has(k) || !folders.has(m.folder)) continue;
    const first = Math.min(
      ...now.filter((n) => n.folder === m.folder).map((n) => n.number),
    );
    if (m.number > first) problems.push(`${m.path} is live, and gone here`);
  }
  const had = new Set([...old.values()].map((m) => m.path));
  return {
    added: now.map((m) => m.path).filter((p) => !had.has(p)),
    problems,
  };
}

/** What the engine's kept answers come from, by the version in CODE_CACHE that gives them up. */
const ANSWERS = {
  CODE_CACHE_VERSION: ["crates/engine/src/code.rs", "Cargo.lock"],
  RENDERED_VERSION: ["crates/engine/src/markdown.rs", "Cargo.lock"],
};
const CODE_CACHE = "apps/repo/src/code/code-cache.ts";

/** The files of ANSWERS that changed while the version that gives their answers up stayed as it was. */
function maybeStale(from: string, to: string): string[] {
  const [was, now] = [from, to].map((commit) =>
    git(root, "show", `${commit}:${CODE_CACHE}`),
  );
  return Object.entries(ANSWERS).flatMap(([name, files]) => {
    const version = (text = ""): string | undefined =>
      new RegExp(`${name} = (\\d+)`).exec(text)?.[1];
    if (version(was) !== version(now)) return [];
    const changed = git(
      root,
      ...["diff", "--name-only", from, to, "--", ...files],
    );
    return changed === ""
      ? []
      : changed.split("\n").map((file) => `${file} (${name})`);
  });
}

/** The commit an instance says it runs, or the commit `of` names. */
async function commitOf(of: string): Promise<string> {
  if (!of.includes(".")) return of;
  const r = await fetch(`https://${of}/api/v3/meta`, {
    signal: AbortSignal.timeout(20_000),
  });
  const meta: unknown = r.ok ? await r.json() : undefined;
  const version: unknown =
    typeof meta === "object" && meta !== null
      ? Reflect.get(meta, "githost_version")
      : undefined;
  if (typeof version !== "string")
    throw new Error(`${of} doesn't say which commit it runs: ${r.status}`);
  return version;
}

if (import.meta.main) {
  setGlobalProxyFromEnv();
  const [of, next = "HEAD"] = process.argv.slice(2);
  if (of === undefined)
    throw new Error(
      "usage: node scripts/selfhost/compare.ts <host or commit> [<new commit>]",
    );
  const id = (rev: string): string =>
    git(root, "rev-parse", "--verify", `${rev}^{commit}`);
  const from = id(await commitOf(of));
  const to = id(next);
  const list = (what: string, lines: readonly string[]): void => {
    console.log(`\n${what}: ${String(lines.length)}`);
    for (const l of lines) console.log(`  ${l}`);
  };
  console.log(`From ${from}\n  to ${to}`);
  const commits = git(
    root,
    ...["log", "--no-merges", "--format=%h %s", `${from}..${to}`],
  );
  list("Commits", commits === "" ? [] : commits.split("\n"));
  const { added, problems } = migrationChanges(root, from, to);
  list("New migrations, each to be read", added);
  if (added.length > 0)
    console.log(`  git diff ${from} ${to} -- ':(glob)**/migrations/**'`);
  const ran = new Set(codeMigrationsAt(root, from));
  list(
    "New migrations written in code, each to be read there",
    codeMigrationsAt(root, to).filter((m) => !ran.has(m)),
  );
  list(
    "Routes gone that the older code asks for (was one renamed?)",
    goneSince(root, from, to),
  );
  list(
    "New routes (does something that already worked now ask for one?)",
    newSince(root, from, to),
  );
  list(
    "Changed, and the version its answers are kept under wasn't (does the engine answer the same question differently? Then raise it)",
    maybeStale(from, to),
  );
  list("Migration numbers that don't agree", problems);
  const back = git(root, "rev-list", "--count", `${to}..${from}`);
  if (back !== "0")
    console.log(
      `\nThe live commit has ${back} commits this one doesn't, so this deploy would take something away.`,
    );
  if (problems.length > 0) process.exitCode = 1;
}

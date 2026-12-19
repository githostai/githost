// `pnpm selfhost --ref <branch|sha>` and `--only <Worker>`: an urgent fix deployed from its own branch,
// one Worker at a time, while land.ts takes it to main as usual (2026-12-17: githost.ai's lead was cut
// off for 73 minutes because a one-line fix could only go out with a full deploy of main).
//
// --ref runs the deploy from a worktree of that commit, with the same flags: the commit's own script,
// Workers and resources deploy it, as they would from a checkout of it, so it must be a commit whose script takes the hand-over
// (REF_ENV).
// The worktree is kept under .cloudflare/selfhost-ref/<commit>, so running the same command again
// reuses it.
//
// Git runs here synchronously, in the deploying checkout; nothing in this module calls Cloudflare.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { constants } from "node:os";
import { existsSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

/** The child's environment variable naming the ref it was handed: the deploy record says it. */
export const REF_ENV = "GITHOST_SELFHOST_REF";

/** One git command's result. */
export interface GitResult {
  code: number;
  out: string;
  err: string;
}
export type Git = (args: string[]) => GitResult;

/** git in `cwd`. */
export function gitIn(cwd: string): Git {
  return (args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    return {
      code: r.status ?? 1,
      out: r.stdout.trim(),
      err: r.stderr.trim(),
    };
  };
}

/** The full commit `rev` names in this clone, or undefined. */
function commitOf(git: Git, rev: string): string | undefined {
  const r = git(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
  return r.code === 0 && /^[0-9a-f]{40}$/.test(r.out) ? r.out : undefined;
}

/** A commit's id, short or whole, as opposed to a branch's name. */
const looksLikeSha = (ref: string): boolean => /^[0-9a-f]{7,40}$/.test(ref);

/**
 * The commit `ref` names, and where it was found. A branch is fetched from origin first, so a branch
 * pushed a moment ago deploys as pushed; one origin doesn't have is read from this clone. A commit
 * this clone lacks is looked for once more after fetching origin.
 */
export function resolveRef(
  git: Git,
  ref: string,
): { sha: string; from: string } | { error: string } {
  if (ref === "" || ref.startsWith("-"))
    return { error: "--ref names a branch or a commit" };
  if (looksLikeSha(ref)) {
    const here = commitOf(git, ref);
    if (here !== undefined) return { sha: here, from: "this clone" };
    git(["fetch", "--quiet", "origin"]);
    const fetched = commitOf(git, ref);
    return fetched !== undefined
      ? { sha: fetched, from: "origin" }
      : {
          error: `--ref ${ref}: no such commit here or on origin. Push its branch, or fetch it, and name it again.`,
        };
  }
  const f = git(["fetch", "--quiet", "origin", ref]);
  if (f.code === 0) {
    const sha = commitOf(git, "FETCH_HEAD");
    if (sha !== undefined) return { sha, from: `origin's ${ref}` };
  }
  const local = commitOf(git, ref);
  if (local !== undefined)
    return {
      sha: local,
      from: `this clone's ${ref}${f.code === 0 ? "" : " (origin has no such branch)"}`,
    };
  return {
    error: `--ref ${ref}: neither origin nor this clone has it (${f.err.split("\n").at(-1) ?? "fetch failed"}).`,
  };
}

/** Does `sha` contain `ancestor`? Undefined when this clone can't tell (it lacks one of them). */
export function contains(
  git: Git,
  ancestor: string,
  sha: string,
): boolean | undefined {
  const r = git(["merge-base", "--is-ancestor", ancestor, sha]);
  return r.code === 0 ? true : r.code === 1 ? false : undefined;
}

/**
 * Why `sha` can't be deployed off origin's `branch`, or undefined when it can. A fix may go out from its
 * own branch (--ref) while it lands, but not with a migration the branch doesn't have as it is: every
 * object that runs one keeps it, under a number the branch may later give other SQL, and nothing brings
 * it back. So a commit on the branch passes, and one off it passes only if each of its migration files is
 * on the branch byte for byte, and each code migration (codeMigrationsIn) is there by file, number and
 * name. A code migration's body isn't compared. Fetches the branch first, so a commit that landed since the clone counts.
 */
export function branchProblem(
  git: Git,
  sha: string,
  branch: string,
): string | undefined {
  const f = git(["fetch", "--quiet", "origin", `refs/heads/${branch}`]);
  if (f.code !== 0)
    return `can't tell whether ${sha.slice(0, 12)} is on origin's ${branch}: fetching it failed (${f.err.split("\n").at(-1) ?? "no answer"}).`;
  const tip = git(["rev-parse", "FETCH_HEAD"]).out;
  if (contains(git, sha, tip) === true) return undefined;
  const off = git([
    "diff",
    "--name-only",
    "--no-renames",
    "--diff-filter=AM",
    tip,
    sha,
    "--",
    ":(glob)**/migrations/**",
  ]);
  if (off.code !== 0)
    return `can't tell which of ${sha.slice(0, 12)}'s migrations origin's ${branch} has (${off.err.split("\n").at(-1) ?? "git diff failed"}).`;
  const onTip = new Set(codeMigrationsIn(git, tip));
  const paths = [
    ...off.out.split("\n").filter((p) => p !== ""),
    ...codeMigrationsIn(git, sha).filter((m) => !onTip.has(m)),
  ];
  if (paths.length === 0) return undefined;
  return `${sha.slice(0, 12)} isn't on origin's ${branch}, and carries migrations ${branch} doesn't have as they are: ${paths.join(", ")}. Every object that runs one keeps it, so it goes out only from ${branch}: land it there and deploy that. (--branch names another branch, for an instance that runs one.)`;
}

/**
 * The code migrations in `sha`'s tree: the entries of an aspect's list (`*-sql.ts`) with a `run` in place of
 * `sql` (packages/lib/src/migrate.ts), each as `<file>#<aspect>/<version>-<name>`, or `<file>#<the line>` when
 * the entry isn't on one line. `baseline(...)` entries are left out: each is an aspect's frozen version 1, from
 * before versions began, so none is ever new.
 */
export function codeMigrationsIn(git: Git, sha: string): string[] {
  const r = git([
    "grep",
    "-n",
    "-A6",
    "-E",
    "aspect:",
    sha,
    "--",
    "apps/*-sql.ts",
    "packages/*-sql.ts",
  ]);
  // 1: nothing matched.
  if (r.code === 1) return [];
  if (r.code !== 0)
    throw new Error(`git grep at ${sha.slice(0, 12)} failed: ${r.err}`);
  // Each line as `<sha>:<file>:<n>:<text>` (a match) or `<sha>:<file>-<n>-<text>` (its context).
  const lines = new Map<string, Map<number, string>>();
  const starts: { file: string; n: number }[] = [];
  for (const l of r.out.split("\n")) {
    const m = /^[^:]+:(.+?)([:-])(\d+)\2(.*)$/.exec(l);
    if (m === null) continue;
    const [, file = "", sep, n, text = ""] = m;
    const at = Number(n);
    let f = lines.get(file);
    if (f === undefined) lines.set(file, (f = new Map<number, string>()));
    f.set(at, text);
    if (sep === ":") starts.push({ file, n: at });
  }
  const found = new Set<string>();
  for (const { file, n } of starts) {
    const f = lines.get(file)!;
    let entry = "";
    for (let i = n; f.has(i); i++) {
      entry += ` ${f.get(i)!}`;
      if (entry.includes("}")) break;
    }
    entry = entry.slice(
      0,
      entry.indexOf("}") < 0 ? undefined : entry.indexOf("}"),
    );
    if (!/\brun\s*:/.test(entry) || /\bsql\s*:/.test(entry)) continue;
    const m =
      /aspect:\s*"([^"]+)"[\s\S]*?version:\s*(\d+)[\s\S]*?name:\s*"([^"]+)"/.exec(
        entry,
      );
    found.add(
      `${file}#${m === null ? entry.trim() : `${m[1]}/${m[2]}-${m[3]}`}`,
    );
  }
  return [...found].sort();
}

/**
 * `--only`'s Worker: a role (`repo`) or the instance's name for it (`gh-repo`). A string is what's
 * wrong with it.
 */
export function parseOnly<R extends string>(
  value: string,
  prefix: string,
  roles: readonly R[],
): { role: R } | { error: string } {
  const bare = value.startsWith(`${prefix}-`)
    ? value.slice(prefix.length + 1)
    : value;
  const role = roles.find((r) => r === bare);
  return role !== undefined
    ? { role }
    : {
        error: `--only ${value}: one Worker, by its role (${roles.join(", ")}) or its name (${prefix}-${roles[0] ?? "web"}).`,
      };
}

/** The flags that name a path: made absolute, since the worktree's run starts elsewhere. */
const PATH_FLAGS = ["--config", "--secrets-dir", "--backup"];

/**
 * The worktree's arguments: these, without --ref, each path absolute (from `cwd`), and the instance
 * config named, since the default one (githost.config.jsonc) is this checkout's and untracked.
 */
export function childArgs(
  argv: readonly string[],
  cwd: string,
  config: string,
): string[] {
  const out: string[] = [];
  let sawConfig = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const [name, inline] =
      a.startsWith("--") && a.includes("=")
        ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]
        : [a, undefined];
    if (name === "--ref") {
      if (inline === undefined) i++;
      continue;
    }
    if (PATH_FLAGS.includes(name)) {
      const value = inline ?? argv[++i];
      if (value === undefined) {
        out.push(a);
        continue;
      }
      if (name === "--config") sawConfig = true;
      out.push(name, isAbsolute(value) ? value : resolve(cwd, value));
      continue;
    }
    out.push(a);
  }
  if (!sawConfig) out.push("--config", config);
  return out;
}

/**
 * The deploy record's version (`[0-9A-Za-z][0-9A-Za-z._-]*`, at most 64): the commit, and when it's
 * less than every Worker from main, which Worker and which ref, so the record says so.
 */
export function recordVersion(
  commit: string,
  only: string | undefined,
  ref: string | undefined,
): string {
  const parts = [commit];
  if (only !== undefined) parts.push(`only-${only}`);
  if (ref !== undefined && ref !== "")
    parts.push(`ref-${ref.replace(/[^0-9A-Za-z._-]+/g, "-")}`);
  return parts
    .join("_")
    .slice(0, 64)
    .replace(/[._-]+$/, "");
}

/**
 * A worktree of `sha` with its packages installed: kept under `root`/.cloudflare/selfhost-ref, and
 * reused while it's still at `sha`. Answers its folder.
 */
export function refWorktree(
  root: string,
  git: Git,
  sha: string,
  say: (line: string) => void,
): string {
  const dir = join(root, ".cloudflare", "selfhost-ref", sha.slice(0, 12));
  if (existsSync(dir) && gitIn(dir)(["rev-parse", "HEAD"]).out === sha) {
    say(`  ${dir}: the worktree from before, at ${sha.slice(0, 12)}`);
  } else {
    if (existsSync(dir)) {
      git(["worktree", "remove", "--force", dir]);
      rmSync(dir, { recursive: true, force: true });
    }
    git(["worktree", "prune"]);
    const r = git(["worktree", "add", "--detach", dir, sha]);
    if (r.code !== 0)
      throw new Error(`git worktree add ${dir} ${sha} failed: ${r.err}`);
    say(`  ${dir}: a worktree at ${sha.slice(0, 12)}`);
  }
  say("  pnpm install (its lockfile, offline where the store has it)");
  execFileSync(
    "pnpm",
    ["install", "--frozen-lockfile", "--prefer-offline", "--reporter=silent"],
    { cwd: dir, stdio: ["ignore", "inherit", "inherit"] },
  );
  return dir;
}

/** The child's environment variable naming the run that handed over: it stops when that run is gone. */
export const PARENT_ENV = "GITHOST_SELFHOST_PARENT";

/** The signals a deployer stops a run with: Ctrl-C, `kill`/`pkill`, a closed terminal. */
const STOPS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Run the handed-over deploy and end as it does. It runs in a process group of its own, which every
 * stopping signal this process gets is passed to, `cf` and its uploads included: stopping either run
 * stops the deploy (2026-12-17 13:45, a `pkill` of this run left the worktree's running on to a live
 * upload). A SIGKILL can't be passed on; the child watches for this run's end itself (watchParent).
 * Answers the exit code: the child's, or 128 + the signal that ended it.
 */
export async function runHandedOver(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const child = spawn(command, args, {
    stdio: "inherit",
    detached: true,
    env: { ...env, [PARENT_ENV]: String(process.pid) },
  });
  const pass = (signal: NodeJS.Signals): void => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      // The group has already ended.
    }
  };
  for (const s of STOPS) process.on(s, pass);
  try {
    return await new Promise<number>((done, failed) => {
      child.on("error", failed);
      child.on("exit", (code, signal) =>
        done(code ?? (signal !== null ? 128 + constants.signals[signal] : 1)),
      );
    });
  } finally {
    for (const s of STOPS) process.off(s, pass);
  }
}

/**
 * In a handed-over run: end this run's process group (this run, and `cf` with it) once the run that
 * started it is gone, so a SIGKILL of that one still stops the deploy. It's a timer, so it waits for a
 * blocking step (an image build) to end. Does nothing elsewhere.
 */
export function watchParent(everyMs = 1000): void {
  const parent = Number(process.env[PARENT_ENV] ?? "");
  if (!Number.isSafeInteger(parent) || parent <= 0) return;
  const gone = (): boolean => {
    if (process.ppid !== parent) return true;
    try {
      process.kill(parent, 0);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ESRCH";
    }
  };
  setInterval(() => {
    if (!gone()) return;
    process.stderr.write(
      "\n✗ the run that handed this deploy over is gone, so this one stops too\n",
    );
    try {
      process.kill(-process.pid, "SIGTERM");
    } catch {
      process.exit(143);
    }
  }, everyMs).unref();
}

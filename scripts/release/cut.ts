#!/usr/bin/env node
// A release of githost-runner, from a commit to people's computers. What each step is for, and what has to hold between
// them, is in docs/contributing/runners.md ("Making a release").
//
//   node scripts/release/cut.ts draft <version> <commit>      builds it on GitHub and drafts the release
//   node scripts/release/cut.ts watch <run>                   waits for a run, and starts again what GitHub had no machine for
//   node scripts/release/cut.ts check <version> <notes.md> [<run>]    everything publish asks of a draft, and nothing changed
//   node scripts/release/cut.ts publish <version> <notes.md> [<run>]  publishes it, and tries what's published
//   node scripts/release/cut.ts first [<old list> <its public key>]   begins a list, or a new key's from the old one's
//   node scripts/release/cut.ts list <version>                lists a release that's out and isn't listed
//   node scripts/release/cut.ts list                          publishes the last list signed again, where that failed
//   node scripts/release/cut.ts take-back <version>           no computer moves to it by itself from then on
//
// `publish`, `list` and `take-back` change the signed list (list.ts), and take RUNNER_LIST: the folder with its key, `key`, and the last list
// signed, `list`. What's published is a copy of that one, and never where the next one starts from.
//
// The last <run> is for a trial that was wrong when the archives aren't: one of release.yml's that tried the same
// archives again (`-f tries=`), with the trial mended, and passed.
//
// It works through `gh`, signed in as somebody who can write to githostai/githost and githostai/homebrew-tap.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  archiveOf,
  TARGETS,
  type RunnerList,
} from "../../apps/auth/src/release/runner-list.ts";
import { mattering } from "./formula.ts";
import {
  type Entry,
  formulaSum,
  keyIn,
  readList,
  takeBack,
  withRelease,
  writeList,
  type ListKey,
} from "./list.ts";

const REPO = "githostai/githost";
const TAP = "githostai/homebrew-tap";
/** The formula people have now. */
const TAPPED = `repos/${TAP}/contents/Formula/githost-runner.rb`;
/** The signed list, where githost reads it. */
const LISTED = `repos/${TAP}/contents/runner-versions.txt`;
/** Six archives, their sums, the commit they're built from, the formula and the two install scripts. */
const FILES = 11;
/** GitHub's caches of the tap's formula, which the install scripts read, keep it five minutes, each its own. */
const CACHED_MS = 330_000;

interface Job {
  name: string;
  status: string;
  conclusion: string;
  steps: readonly unknown[];
}
interface Run {
  databaseId: number;
  status: string;
  conclusion: string;
  displayTitle: string;
}
interface Release {
  id: number;
  tag_name: string;
  draft: boolean;
  target_commitish: string;
}

function run(
  cmd: string,
  args: string[],
  more: { input?: string | Buffer; env?: Record<string, string> } = {},
): string {
  const r = spawnSync(cmd, args, {
    encoding: "utf8",
    maxBuffer: 1 << 28,
    input: more.input,
    env: { ...process.env, ...more.env },
  });
  if (r.status !== 0)
    throw new Error(`${cmd} ${args.slice(0, 4).join(" ")}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}
const gh = (...args: string[]): string => run("gh", args);
const git = (...args: string[]): string => run("git", args);

/** A PUT or PATCH with a body, by GitHub's API. */
function send(method: string, path: string, body: object): string {
  return run("gh", ["api", "-X", method, path, "--input", "-"], {
    input: JSON.stringify(body),
  });
}

/** GitHub's record of a build, as `gh attestation verify` gives it once it has checked its signature. */
interface Attested {
  readonly verificationResult?: {
    readonly signature?: {
      readonly certificate?: { readonly sourceRepositoryDigest?: string };
    };
    readonly statement?: {
      /** The files of that one build. */
      readonly subject?: readonly {
        readonly name?: string;
        readonly digest?: { readonly sha256?: string };
      }[];
    };
  };
}

/**
 * Refuses a release unless one of GitHub's signed records says that `main`'s release.yml built all of `files` (each
 * sum, by its name) together, and what it was built from is on our own `main`. A release's own sums only say that its
 * files agree with each other. And GitHub finds a record by a file's contents: asked file by file, an older version's
 * archives under this one's names would each have a good one.
 */
function builtByUs(
  builtFrom: string,
  files: Readonly<Record<string, string>>,
  commit: string,
): void {
  if (/github\.com/i.test(git("remote", "get-url", "origin")))
    throw new Error("origin is GitHub's copy, and this asks our own");
  const records = JSON.parse(
    gh(
      ...["attestation", "verify", builtFrom, "-R", REPO, "--format", "json"],
      ...["--source-ref", "refs/heads/main"],
      ...["--signer-workflow", `${REPO}/.github/workflows/release.yml`],
    ),
  ) as Attested[];
  const ours = records.find(({ verificationResult }) => {
    const built = verificationResult?.statement?.subject ?? [];
    return Object.entries(files).every(([name, sum]) => {
      const named = built.filter((f) => f.name === name);
      return named.length === 1 && named[0]?.digest?.sha256 === sum;
    });
  });
  if (ours === undefined)
    throw new Error("no record says that these files were built together");
  // The commit release.yml itself was read from.
  const workflow =
    ours.verificationResult?.signature?.certificate?.sourceRepositoryDigest ??
    "";
  git("fetch", "--quiet", "origin", "refs/heads/main");
  const main = git("rev-parse", "FETCH_HEAD");
  for (const each of [commit, workflow]) {
    if (!/^[0-9a-f]{40}$/.test(each))
      throw new Error("the record doesn't say which commit it's from");
    const there = spawnSync("git", ["merge-base", "--is-ancestor", each, main]);
    if (there.status !== 0) throw new Error(`${each} isn't on our own main`);
  }
}

interface Lister {
  readonly key: ListKey;
  readonly last: RunnerList;
  readonly file: string;
}

async function listFolder(): Promise<{ key: ListKey; file: string }> {
  const folder = process.env["RUNNER_LIST"];
  if (folder === undefined || folder === "")
    throw new Error("RUNNER_LIST names no folder with the list's key");
  return { key: await keyIn(join(folder, "key")), file: join(folder, "list") };
}

/** The key and the last list signed, both read before anything goes out. */
async function lister(): Promise<Lister> {
  const { key, file } = await listFolder();
  // Never taken for a list that hasn't begun: beginning again would lose what was taken back.
  if (!existsSync(file))
    throw new Error(
      `${file} is missing: put back the copy you keep of it, or begin a list with "first"`,
    );
  return { key, file, last: await readList(readFileSync(file), key.open) };
}

/** Begins a list, with nothing on it or, for a new key, with all that the old key's list says. Publishes nothing. */
async function first(old: string, open: string): Promise<void> {
  const { key, file } = await listFolder();
  if (existsSync(file)) throw new Error(`${file} is there already`);
  if (old === "" && publishedCopy() !== undefined)
    throw new Error("a list is published: begin from it, with its public key");
  const last = old === "" ? undefined : await readList(readFileSync(old), open);
  writeFileSync(file, await writeList(last, last?.versions ?? [], key), {
    flag: "wx",
  });
  console.log(`list number ${String((last?.number ?? 0) + 1)} is signed`);
}

/** The blob of the list people read, if there is one. */
function publishedCopy(): string | undefined {
  // The whole folder is asked for, so that a list that isn't there yet is told from GitHub not answering.
  const there = JSON.parse(gh("api", `repos/${TAP}/contents/`)) as {
    name: string;
    sha: string;
  }[];
  return there.find((f) => LISTED.endsWith(`/${f.name}`))?.sha;
}

/** Signs the next list, keeps it, and publishes the copy githost reads. */
async function putList(
  { key, last, file }: Lister,
  versions: readonly Entry[],
  why: string,
): Promise<void> {
  const text = await writeList(last, versions, key);
  // Kept first: a number that may have been seen is never signed again with other contents.
  writeFileSync(`${file}.next`, text);
  renameSync(`${file}.next`, file);
  publishList(text, why);
  console.log(`the list is number ${String(last.number + 1)}: ${why}`);
}

function publishList(text: string, why: string): void {
  const sha = publishedCopy();
  send("PUT", LISTED, {
    message: why,
    content: Buffer.from(text).toString("base64"),
    ...(sha === undefined ? {} : { sha }),
  });
}

function releaseOf(version: string): Release | undefined {
  const all = JSON.parse(
    gh("api", `repos/${REPO}/releases?per_page=30`),
  ) as Release[];
  return all.find((r) => r.tag_name === `runner-v${version}`);
}

/** The runs that drafted this version from this commit, newest first: GitHub lists each under main's tip instead. */
function runsOf(version: string, commit: string): Run[] {
  const all = JSON.parse(
    gh(
      ...["run", "list", "-R", REPO, "-w", "release.yml", "-L", "50"],
      ...["--json", "databaseId,status,conclusion,displayTitle"],
    ),
  ) as Run[];
  // release.yml's `run-name`.
  const title = `release ${version} from ${commit}, a draft`;
  return all.filter((r) => r.displayTitle === title);
}

async function draft(version: string, from: string): Promise<void> {
  const there = releaseOf(version);
  if (there !== undefined)
    throw new Error(
      there.draft
        ? `${version} has a draft already (release ${String(there.id)}): delete it first, so that nobody takes one for the other`
        : `${version} is out`,
    );
  const commit = git("rev-parse", `${from}^{commit}`);
  // The workflow refuses it too, some minutes later.
  const where = gh(
    ...["api", `repos/${REPO}/compare/${commit}...main`, "-q", ".status"],
  );
  if (where !== "ahead" && where !== "identical")
    throw new Error(`${commit} isn't on GitHub's main`);
  const before = new Set(runsOf(version, commit).map((r) => r.databaseId));
  gh(
    ...["workflow", "run", "release.yml", "-R", REPO, "--ref", "main"],
    ...["-f", `version=${version}`, "-f", `commit=${commit}`],
    ...["-f", "draft=true"],
  );
  for (let i = 0; i < 20; i++) {
    await sleep(5_000);
    const started = runsOf(version, commit).find(
      (r) => !before.has(r.databaseId),
    );
    if (started === undefined) continue;
    console.log(`${version} is built from ${commit}`);
    console.log(`run ${String(started.databaseId)}`);
    return;
  }
  throw new Error("the run was asked for and isn't listed");
}

/**
 * Whether everything passed. A cancelled job with no steps never had a machine: it's started again. One with steps ran
 * out of time, or somebody stopped it, and would only do so again.
 */
async function watch(id: string): Promise<boolean> {
  for (;;) {
    let seen: { status: string; conclusion: string; jobs: Job[] };
    try {
      seen = JSON.parse(
        gh("run", "view", id, "-R", REPO, "--json", "status,conclusion,jobs"),
      ) as typeof seen;
    } catch (e) {
      console.log(String(e).split("\n")[0]);
      await sleep(30_000);
      continue;
    }
    if (seen.status === "completed") {
      const bad = seen.jobs.filter(
        (j) =>
          j.conclusion === "failure" ||
          (j.conclusion === "cancelled" && j.steps.length > 0),
      );
      if (seen.conclusion === "success" || bad.length > 0) {
        for (const j of seen.jobs) console.log(`${j.conclusion}\t${j.name}`);
        return bad.length === 0;
      }
      console.log("GitHub had no machine for a job: starting it again");
      gh("run", "rerun", id, "-R", REPO, "--failed");
    }
    await sleep(30_000);
  }
}

/** Whether the trials of a draft's archives passed: in the run that built them, or, where a trial failed that was
 *  itself wrong, in `again`, a run that tried the same archives with the trial mended. That run's log, whose sums say
 *  which archives it had. */
function tried(
  release: Release,
  version: string,
  again: string,
): string | undefined {
  const last = runsOf(version, release.target_commitish)[0];
  if (last?.conclusion === "success") return undefined;
  if (last?.status !== "completed" || again === "")
    throw new Error(
      `the trials of ${release.target_commitish} haven't passed: ${last?.conclusion ?? "no run"}`,
    );
  const run = JSON.parse(
    gh("run", "view", again, "-R", REPO, "--json", "conclusion,displayTitle"),
  ) as { conclusion: string; displayTitle: string };
  // release.yml's `run-name`.
  const title = `release ${version}, run ${String(last.databaseId)} tried again`;
  if (run.displayTitle !== title)
    throw new Error(`run ${again} is "${run.displayTitle}", not "${title}"`);
  if (run.conclusion !== "success")
    throw new Error(`run ${again} hasn't passed: ${run.conclusion}`);
  return gh("run", "view", again, "-R", REPO, "--log");
}

/** A release's formula and its entry for the list, from its own files, each held to its sum. `log`: that of `again`. */
function filesOf(
  release: Release,
  version: string,
  again?: string,
  log?: string,
): { listed: Entry; formula: string } {
  const folder = mkdtempSync(join(tmpdir(), "cut-"));
  try {
    gh(...["release", "download", release.tag_name, "-R", REPO, "-D", folder]);
    const names = readdirSync(folder);
    if (names.length !== FILES)
      throw new Error(`${String(names.length)} files, not ${String(FILES)}`);
    const formula = readFileSync(join(folder, "githost-runner.rb"), "utf8");
    const sums = readFileSync(join(folder, "SHA256SUMS"), "utf8")
      .trim()
      .split("\n");
    const from = readFileSync(join(folder, "BUILT-FROM"), "utf8").trim();
    const commit = release.target_commitish;
    if (from !== `githost-runner ${version} was built from ${commit}`)
      throw new Error(`BUILT-FROM says "${from}"`);
    if (sums.length !== 6) throw new Error("SHA256SUMS hasn't six archives");
    const files: Record<string, string> = {};
    for (const line of sums) {
      const [want = "", name = ""] = line.split(/\s+\*?/);
      const have = createHash("sha256")
        .update(readFileSync(join(folder, name)))
        .digest("hex");
      if (have !== want) throw new Error(`${name} isn't what its sum says`);
      if (name.endsWith(".tar.gz") && !formula.includes(want))
        throw new Error(`the formula hasn't ${name}'s sum`);
      if (log !== undefined && !log.includes(want))
        throw new Error(`run ${again ?? ""} doesn't say it had this ${name}`);
      files[name] = have;
    }
    // Exactly the six this version has, whatever SHA256SUMS lists.
    const six = TARGETS.map((target) => archiveOf(version, target));
    if (!six.every((name) => name in files))
      throw new Error(`SHA256SUMS hasn't ${version}'s six archives`);
    const builtFrom = join(folder, "BUILT-FROM");
    const its = createHash("sha256").update(readFileSync(builtFrom));
    builtByUs(builtFrom, { ...files, "BUILT-FROM": its.digest("hex") }, commit);
    const sum = formulaSum(formula);
    return {
      listed: { version, commit, formula: sum, files, takenBack: false },
      formula,
    };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The draft, and its notes and formula as they go out, once everything publishing rests on has held. */
function check(
  version: string,
  notes: string,
  again: string,
): {
  release: Release;
  body: string;
  formula: string;
  sha: string;
  listed: Entry;
} {
  const release = releaseOf(version);
  if (release === undefined) throw new Error(`${version} has no draft`);
  if (!release.draft) throw new Error(`${version} is out already`);
  const log = tried(release, version, again);
  const written = readFileSync(notes, "utf8");
  if (
    !written.includes(`**New in ${version}:**`) ||
    written.includes("TO WRITE")
  )
    throw new Error(`${notes} isn't finished, or is another version's`);
  const { listed, formula } = filesOf(
    release,
    version,
    ...(log === undefined ? [] : [again, log]),
  );
  const now = JSON.parse(gh("api", TAPPED)) as {
    sha: string;
    content: string;
  };
  const last = Buffer.from(now.content, "base64").toString();
  return {
    release,
    ...mattering(formula, written, version, last),
    sha: now.sha,
    listed,
  };
}

async function publish(
  version: string,
  notes: string,
  again: string,
): Promise<boolean> {
  const list = await lister();
  const { release, body, formula, sha, listed } = check(version, notes, again);
  const versions = withRelease(list.last, listed);
  send("PATCH", `repos/${REPO}/releases/${String(release.id)}`, {
    body,
    draft: false,
    make_latest: "true",
  });
  // Before the formula, which is what githost and the install scripts go by.
  await putList(list, versions, `${version} is listed`);
  send("PUT", TAPPED, {
    message: `githost-runner ${version}`,
    content: Buffer.from(formula).toString("base64"),
    // The one read above: a formula somebody changed meanwhile isn't written over.
    sha,
  });
  console.log(
    `out: https://github.com/${REPO}/releases/tag/${release.tag_name}`,
  );
  console.log("waiting until no cache gives the last version's formula");
  await sleep(CACHED_MS);
  const from = Date.now();
  gh("workflow", "run", "tap.yml", "-R", REPO, "-f", `version=${version}`);
  for (;;) {
    await sleep(10_000);
    const [last] = JSON.parse(
      gh(
        ...["run", "list", "-R", REPO, "-w", "tap.yml", "-L", "1"],
        ...["--json", "databaseId,createdAt"],
      ),
    ) as { databaseId: number; createdAt: string }[];
    // A minute's grace: this clock and GitHub's differ.
    if (last !== undefined && Date.parse(last.createdAt) > from - 60_000)
      return watch(String(last.databaseId));
  }
}

/** Lists a release that's out: one from before there was a list, or where `publish` stopped before listing it. */
async function listOne(version: string): Promise<void> {
  const list = await lister();
  const release = releaseOf(version);
  if (release === undefined || release.draft)
    throw new Error(`${version} isn't out`);
  const { listed } = filesOf(release, version);
  await putList(list, withRelease(list.last, listed), `${version} is listed`);
}

/** Publishes the last list signed as it is, for when GitHub didn't take it. */
async function publishAgain(): Promise<void> {
  const { last, file } = await lister();
  publishList(
    readFileSync(file, "utf8"),
    `the list, number ${String(last.number)}`,
  );
}

async function takeBackOne(version: string): Promise<void> {
  const list = await lister();
  await putList(list, takeBack(list.last, version), `${version} is taken back`);
}

const [step, a = "", b = "", c = ""] = process.argv.slice(2);
try {
  if (step === "draft" && /^\d+\.\d+\.\d+$/.test(a) && b !== "")
    await draft(a, b);
  else if (step === "watch" && a !== "")
    process.exitCode = (await watch(a)) ? 0 : 1;
  else if (step === "check" && b !== "") {
    const { release, formula } = check(a, b, c);
    console.log(`${a} can be published: ${release.target_commitish}`);
    // What githost will tell people who have an older one.
    console.log(
      formula.match(/^ {2}(version|# (mends|needed)) .*$/gm)?.join("\n"),
    );
  } else if (step === "publish" && b !== "")
    process.exitCode = (await publish(a, b, c)) ? 0 : 1;
  else if (step === "list") await (a === "" ? publishAgain() : listOne(a));
  else if (step === "first" && (a === "") === (b === "")) await first(a, b);
  else if (step === "take-back" && a !== "") await takeBackOne(a);
  else {
    console.error(
      "cut.ts first [<old list> <its public key>] | list [<version>] | take-back <version> | draft <version> <commit> | watch <run> | check <version> <notes.md> [<run>] | publish <version> <notes.md> [<run>]",
    );
    process.exitCode = 2;
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
}

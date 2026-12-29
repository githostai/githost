#!/usr/bin/env node
// A release of githost-runner, from a commit to people's computers. What each step is for, and what has to hold between
// them, is in docs/contributing/runners.md ("Making a release").
//
//   node scripts/release/cut.ts draft <version> <commit>      builds it on GitHub and drafts the release
//   node scripts/release/cut.ts watch <run>                   waits for a run, and starts again what GitHub had no machine for
//   node scripts/release/cut.ts check <version> <notes.md> [<run>]    everything publish asks of a draft, and nothing changed
//   node scripts/release/cut.ts publish <version> <notes.md> [<run>]  publishes it, and tries what's published
//
// The last <run> is for a trial that was wrong when the archives aren't: one of release.yml's that tried the same
// archives again (`-f tries=`), with the trial mended, and passed.
//
// It works through `gh`, signed in as somebody who can write to githostai/githost and githostai/homebrew-tap.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { mattering } from "./formula.ts";

const REPO = "githostai/githost";
const TAP = "githostai/homebrew-tap";
/** The formula people have now. */
const TAPPED = `repos/${TAP}/contents/Formula/githost-runner.rb`;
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

/** The draft, and its notes and formula as they go out, once everything publishing rests on has held. */
function check(
  version: string,
  notes: string,
  again: string,
): { release: Release; body: string; formula: string; sha: string } {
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
    if (
      from !==
      `githost-runner ${version} was built from ${release.target_commitish}`
    )
      throw new Error(`BUILT-FROM says "${from}"`);
    if (sums.length !== 6) throw new Error("SHA256SUMS hasn't six archives");
    for (const line of sums) {
      const [want = "", name = ""] = line.split(/\s+\*?/);
      const have = createHash("sha256")
        .update(readFileSync(join(folder, name)))
        .digest("hex");
      if (have !== want) throw new Error(`${name} isn't what its sum says`);
      if (name.endsWith(".tar.gz") && !formula.includes(want))
        throw new Error(`the formula hasn't ${name}'s sum`);
      if (log !== undefined && !log.includes(want))
        throw new Error(`run ${again} doesn't say it had this ${name}`);
    }
    const now = JSON.parse(gh("api", TAPPED)) as {
      sha: string;
      content: string;
    };
    const last = Buffer.from(now.content, "base64").toString();
    return {
      release,
      ...mattering(formula, written, version, last),
      sha: now.sha,
    };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

async function publish(
  version: string,
  notes: string,
  again: string,
): Promise<boolean> {
  const { release, body, formula, sha } = check(version, notes, again);
  const api = (method: string, path: string, body: object): string =>
    run("gh", ["api", "-X", method, path, "--input", "-"], {
      input: JSON.stringify(body),
    });
  api("PATCH", `repos/${REPO}/releases/${String(release.id)}`, {
    body,
    draft: false,
    make_latest: "true",
  });
  api("PUT", TAPPED, {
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
  else {
    console.error(
      "cut.ts draft <version> <commit> | watch <run> | check <version> <notes.md> [<run>] | publish <version> <notes.md> [<run>]",
    );
    process.exitCode = 2;
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
}

// Whether a commit has passed what a deploy of it needs: `node scripts/selfhost/passed.ts --from <live commit> [--repo <owner/name>]`.
//
// Three things, each on this checkout's exact commit, since one fix added at the last moment can break what passed
// before it (docs/contributing/deploying.md):
//   - every suite, as `gate.ts --plan --all` cuts them (suites.yml)
//   - the upgrade test from the commit the instance runs (tests/upgrade/run.ts, in suites.yml too)
//   - the plugin people have installed, against this githost (installed-plugin.yml)
//
// It reads GitHub's runs through `gh` and changes nothing. A run of suites.yml says in its title which commit it
// tests, which GitHub's own list doesn't: it was started from main's copy of the workflow. A suite that failed and
// then passed counts as passed and is named, so that somebody says why. Exits 1 while anything is missing.
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { root } from "./images.ts";

/** One command that ran on the commit, and how it went. */
export interface Ran {
  readonly command: string;
  /** GitHub's word for how it ended; empty while it runs. */
  readonly conclusion: string;
  readonly url: string;
}

export interface Standing {
  readonly command: string;
  readonly state: "passed" | "running" | "failed" | "not run";
  /** Its failures, whatever came after. */
  readonly failures: readonly string[];
}

/** How each command a deploy needs stands, from everything that ran on the commit. */
export function standing(
  needed: readonly string[],
  ran: readonly Ran[],
): Standing[] {
  return needed.map((command) => {
    const mine = ran.filter((r) => r.command === command);
    const failures = mine
      .filter((r) => r.conclusion !== "" && r.conclusion !== "success")
      .map((r) => r.url);
    const state = mine.some((r) => r.conclusion === "success")
      ? "passed"
      : mine.some((r) => r.conclusion === "")
        ? "running"
        : failures.length > 0
          ? "failed"
          : "not run";
    return { command, state, failures };
  });
}

if (import.meta.main) {
  const { values: flags } = parseArgs({
    options: {
      from: { type: "string", default: "" },
      repo: { type: "string", default: "githostai/githost" },
    },
  });
  const read = (file: string, ...args: string[]): string =>
    execFileSync(file, args, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 1 << 26,
    }).trim();
  const id = (rev: string): string =>
    read("git", "rev-parse", "--verify", `${rev}^{commit}`);
  if (flags.from === "") throw new Error("--from <the commit that's live>");
  const [commit, from] = [id("HEAD"), id(flags.from)];

  interface Run {
    readonly databaseId: number;
    readonly displayTitle: string;
    readonly conclusion: string;
    readonly url: string;
  }
  const runs = (workflow: string, ...only: string[]): Run[] =>
    JSON.parse(
      read(
        "gh",
        ...["run", "list", "-R", flags.repo, "--workflow", workflow],
        ...["--json", "databaseId,displayTitle,conclusion,url", ...only],
      ),
    ) as Run[];
  const jobs = (run: Run): Ran[] =>
    (
      JSON.parse(
        read(
          "gh",
          ...["run", "view", String(run.databaseId), "-R", flags.repo],
          ...["--json", "jobs"],
        ),
      ) as {
        readonly jobs: readonly {
          readonly name: string;
          readonly conclusion: string;
          readonly url: string;
        }[];
      }
    ).jobs.map((j) => ({
      command: j.name,
      conclusion: j.conclusion,
      url: j.url,
    }));

  const plugin = "the plugin people have installed";
  const upgrade = `node tests/upgrade/run.ts --from ${from}`;
  const suites = JSON.parse(
    read(process.execPath, "scripts/gate.ts", "--plan", "--all"),
  ) as string[];
  const ran = [
    // The last week's worth and more: what's deployed was tested hours ago.
    ...runs("suites.yml", "-L", "500")
      .filter((r) => r.displayTitle.includes(commit.slice(0, 10)))
      .flatMap(jobs),
    ...runs("installed-plugin.yml", "--commit", commit).map((r) => ({
      command: plugin,
      conclusion: r.conclusion,
      url: r.url,
    })),
  ];
  const all = standing([...suites, upgrade, plugin], ran);
  console.log(`${commit}\n  going up over ${from}`);
  for (const { command, state, failures } of all) {
    console.log(`  ${state.padEnd(8)} ${command}`);
    for (const url of failures)
      console.log(
        `           ${state === "passed" ? "failed before it passed, so say why" : "failed"}: ${url}`,
      );
  }
  const missing = all.filter((s) => s.state !== "passed").length;
  console.log(
    missing === 0
      ? "Everything a deploy needs has passed on this commit."
      : `${String(missing)} of ${String(all.length)} haven't passed on this commit.`,
  );
  if (missing > 0) process.exitCode = 1;
}

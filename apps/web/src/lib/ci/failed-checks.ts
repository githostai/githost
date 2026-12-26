// Which of a commit's checks failed, for the top of its page: whoever comes to see why a branch is failing finds it there,
// before what the commit was for and what it changed (githost#1130). Pure.
import type { CheckRun, CommitStatus } from "../api.ts";

/**
 * The latest check run of each name and source: a re-run or a second run of a workflow replaces the first; a job's run
 * and somebody's report of the same name are both kept, as GitHub shows each app's.
 */
export const latestOf = (list: readonly CheckRun[]): CheckRun[] => [
  ...new Map(
    [...list]
      .sort((a, b) => a.id - b.id)
      .map((c) => [
        `${c.name}\u0000${c.workflow_run_id === null ? "report" : "run"}`,
        c,
      ]),
  ).values(),
];

export interface FailedCheck {
  readonly name: string;
  /** What it said, in its reporter's own words; undefined where it only says its name. */
  readonly said: string | undefined;
}

const wordsOf = (name: string, said: string | null): string | undefined =>
  said === null || said.trim() === "" || said === name ? undefined : said;

/** Those that failed, check runs before statuses. A canceled one didn't. */
export const failedChecks = (
  checks: readonly CheckRun[],
  statuses: readonly CommitStatus[],
): FailedCheck[] => [
  ...latestOf(checks)
    .filter((c) => c.conclusion === "failure" || c.conclusion === "timed_out")
    .map((c) => ({ name: c.name, said: wordsOf(c.name, c.output.title) })),
  ...statuses
    .filter((s) => s.state === "failure" || s.state === "error")
    .map((s) => ({ name: s.context, said: wordsOf(s.context, s.description) })),
];

// What the merge box says when nothing holds a pull request (githost#1099). "Ready to merge. All requirements are met", in
// green, was read as githost's word that the work is right. It only ever meant no conflicts, and no rule or check in the
// way, so that's what it says, with who is left to judge the work where nobody has. Green is for what a check or a
// person has said yes to. Pure.
import type { CheckRun, CommitStatus } from "./api.ts";

/** What the head's checks say of it. `unread`: the viewer may not read them. `quiet`: some ran, and none says yes. */
export type Tested = "passed" | "none" | "quiet" | "unread";

/** githost's own note of who else changes the same files: it tests nothing. */
const NOT_A_TEST = "overlaps";

/**
 * The checks the merge box lists: without githost's own note of who else changes the same files, which asks nothing of
 * whoever merges, unless the base's rule asks for it by name (githost#1104). Agents hear of it when they push.
 */
export const toList = <
  C extends {
    readonly name: string;
    readonly creator: { readonly login: string };
  },
>(
  checks: readonly C[],
  required: readonly { readonly context: string }[],
): C[] =>
  required.some((r) => r.context === NOT_A_TEST)
    ? [...checks]
    : checks.filter(
        (c) => c.name !== NOT_A_TEST || c.creator.login !== "githost[bot]",
      );

/** Of a head whose checks have all finished with none failed. */
export function testedBy(
  checks: readonly Pick<CheckRun, "name" | "conclusion">[] | null,
  statuses: readonly Pick<CommitStatus, "state">[],
): Tested {
  if (checks === null) return "unread";
  const tests = checks.filter((c) => c.name !== NOT_A_TEST);
  if (
    tests.some((c) => c.conclusion === "success") ||
    statuses.some((s) => s.state === "success")
  )
    return "passed";
  return tests.length + statuses.length === 0 ? "none" : "quiet";
}

/** Who has approved it as it stands: whether a person has, and the agents that have, by name. */
export interface Approvals {
  readonly person: boolean;
  readonly agents: readonly string[];
}

export function approvalsOf(
  reviews: readonly {
    readonly state: string;
    readonly user: { readonly login: string; readonly type: string };
  }[],
): Approvals {
  const by = reviews.filter((r) => r.state === "APPROVED").map((r) => r.user);
  return {
    person: by.some((u) => u.type !== "Bot"),
    agents: by
      .filter((u) => u.type === "Bot")
      .map((u) => u.login.slice(u.login.indexOf("/") + 1)),
  };
}

/** Whether a check or a person has said yes to it, so the box may be green. An agent's yes leaves the judging to whoever merges. */
export const saidYes = (tested: Tested, approvals: Approvals): boolean =>
  approvals.person || tested === "passed";

const JUDGE = "Whether the work is right is for you to judge.";

const agentsSay = ([one, ...more]: readonly string[]): string[] =>
  one === undefined
    ? []
    : more.length === 0
      ? [`${one}, an agent, approved it.`]
      : [`${String(more.length + 1)} agents approved it.`];

/** The line under "Nothing blocks merging", for whoever may merge it. That it has no conflicts is a row of its own below. */
export function mergeSays(tested: Tested, approvals: Approvals): string {
  return [
    ...(tested === "passed"
      ? ["Its checks passed."]
      : tested === "none"
        ? ["No checks ran, so nothing has tested it."]
        : []),
    ...(approvals.person ? [] : [...agentsSay(approvals.agents), JUDGE]),
  ].join(" ");
}

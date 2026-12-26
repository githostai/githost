// What the merge box says when nothing holds a pull request (githost#1099). "Ready to merge. All requirements are met", in
// green, was read as githost's word that the work is right. It only ever meant no conflicts, and no rule or check in the
// way, so that's what it says, with who is left to judge the work where nobody has. Green is for what a check or a
// person has said yes to. Pure.
import type { CheckRun, CommitStatus } from "./api.ts";

/** What the head's checks say of it. `unread`: the viewer may not read them. `quiet`: some ran, and none says yes. */
export type Tested = "passed" | "none" | "quiet" | "unread";

/** githost's own note of who else changes the same files: it tests nothing. */
const NOT_A_TEST = "overlaps";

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

/** Whether somebody or something has said yes to it, so the box may be green. */
export const saidYes = (tested: Tested, approved: boolean): boolean =>
  approved || tested === "passed";

/** The line under "Nothing blocks merging", for whoever may merge it. `base` is its branch, as the box sets it. */
export function mergeSays(i: {
  readonly tested: Tested;
  readonly approved: boolean;
  readonly clean: boolean;
  readonly base: string;
}): string {
  const conflicts = `No conflicts with ${i.base}`;
  const says =
    i.tested === "passed"
      ? [
          i.clean
            ? `${conflicts}, and its checks passed.`
            : "Its checks passed.",
        ]
      : [
          ...(i.clean ? [`${conflicts}.`] : []),
          ...(i.tested === "none"
            ? ["No checks ran, so nothing has tested it."]
            : []),
        ];
  return [
    ...says,
    ...(i.approved ? [] : ["Whether the work is right is for you to judge."]),
  ].join(" ");
}

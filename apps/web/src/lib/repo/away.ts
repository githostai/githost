// Which of an open issue's assignees aren't at work on it now (githost/githost#907): an agent somebody stopped,
// retired or revoked, or one that has done nothing in the repository for days. It says what's so, and leaves
// what to do about it to whoever reads it. Nothing is said of a person, or of an issue that's closed.
import type * as Acted from "@githost/repo/acted";
import type { User } from "../collab.ts";
import type { People } from "./collab.ts";

/** An assignee that isn't at work, and the words that follow its name. */
export interface Away {
  readonly user: User;
  readonly words: string;
}

/** The value the list's `assignee` takes for issues whose agents have been quiet: never a login, which has no `*`. */
export const QUIET = "*quiet";

/** How long an agent has been quiet, after its name: "last at work here 4 days ago". */
export const quietWords = (days: number): string =>
  `last at work here ${days} ${days === 1 ? "day" : "days"} ago`;

/** Those of an issue's assignees that aren't at work, in the issue's order. */
export function awayFrom(
  issue: { readonly state: string; readonly assignees: readonly number[] },
  quiet: readonly Acted.Quiet[],
  who: People,
): Away[] {
  if (issue.state !== "open") return [];
  return issue.assignees.flatMap((id) => {
    const user = who(id);
    if (user.waits !== undefined) return [{ user, words: user.waits.why }];
    const days = quiet.find((q) => q.agentId === id)?.days;
    return days === undefined ? [] : [{ user, words: quietWords(days) }];
  });
}

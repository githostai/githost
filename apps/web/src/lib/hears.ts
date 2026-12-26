// Beside lib/reach.ts, which is in the comment box's script: this is for the server alone.
import type * as Issues from "@githost/repo/issues";
import { isGone } from "./cant-act.ts";
import type { User } from "./collab.ts";
import type { Hears } from "./reach.ts";

/**
 * Whom a comment by the reader wakes on this issue or pull request, by login, for the line under its box. The rule is
 * the repository's (issues-ops.ts hearUnnamed), which answers by account id with the page's own read, so the line can't
 * promise anything else (githost#1106). Undefined signed out, where there's no box.
 */
export function hearsHere(
  hears: Issues.Viewer["hears"],
  who: (id: number) => Pick<User, "login" | "waits">,
  item: { readonly assignees: readonly Pick<User, "login" | "type">[] },
  /** Whoever wrote something here, and who opened it. */
  wrote: readonly Pick<User, "type">[],
  writes: boolean,
): Hears | undefined {
  if (hears === undefined) return undefined;
  // One that's retired or revoked never reads it, and the repository doesn't know that it is.
  const logins = (ids: readonly number[]): string[] =>
    ids
      .map(who)
      .filter((u) => !isGone(u.waits?.why))
      .map((u) => u.login);
  const now = logins(hears.now);
  const waits = logins(hears.waits);
  return {
    now,
    asked: logins(hears.asked),
    assigned: [
      ...item.assignees
        .filter((a) => a.type === "Bot" && now.includes(a.login))
        .map((a) => a.login),
      ...waits,
    ],
    tookPart: wrote.some((u) => u.type === "Bot"),
    writes,
  };
}

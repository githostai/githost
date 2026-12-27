// What got done since the reader last looked, Home's "Done": from Home's own read of it, so it costs no call. Pure.
import type * as HomeRest from "@githost/rest/home";
import { commitPath, issuePath, pullPath } from "../format.ts";
import type { ToTry } from "./to-try.ts";

/** An issue that's done, where Home shows it. */
export interface Done {
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  /** The pull request whose merge closed it, which says what was done, where the issue says what was wanted (githost#1133). */
  readonly pull: { readonly href: string; readonly title: string } | null;
  /**
   * What there is to see: what changed, in the pull request or the commit, or where githost knows of neither, what the
   * agent that closed it last said there. Null where it said nothing. New readers took a row with no link to mean that
   * nothing had changed (githost#1114).
   */
  readonly see: { readonly href: string; readonly words: string } | null;
  /** When it was closed, in ms. */
  readonly at: number;
}

/** How many of what got done Home lists; past them, a link to the rest (each owner's Tenant answers a few more). */
export const DONE_SHOWN = 5;

const CHANGED = "See what changed";

/** Of what the owners' Tenants say got done, those in repositories the viewer reads now, by name. */
export function doneOf(
  closed: HomeRest.Home["done"]["closed"],
  names: ReadonlyMap<number, string>,
): Done[] {
  return closed.flatMap((c) => {
    const repo = names.get(c.repository_id);
    return repo === undefined
      ? []
      : [
          {
            repo,
            number: c.issue.number,
            title: c.issue.title,
            pull:
              c.pull_number !== null &&
              c.pull_title !== null &&
              c.pull_title !== ""
                ? {
                    href: pullPath(repo, c.pull_number),
                    title: c.pull_title,
                  }
                : null,
            see:
              c.pull_number !== null
                ? { href: pullPath(repo, c.pull_number), words: CHANGED }
                : c.commit_id !== null
                  ? { href: commitPath(repo, c.commit_id), words: CHANGED }
                  : c.comment_id !== null
                    ? {
                        href: `${issuePath(repo, c.issue.number)}#issuecomment-${String(c.comment_id)}`,
                        words: "See what the agent said",
                      }
                    : null,
            at: Date.parse(c.closed_at),
          },
        ];
  });
}

/**
 * The first few of `done` that "Ready to use" doesn't show already, and how many that leaves: said once is enough, and
 * twice reads as two things (githost#1135). `more`: the owners' Tenants have more than they answered.
 */
export function doneBeside(
  done: readonly Done[],
  toTry: readonly Pick<ToTry, "repo" | "number">[],
  more: boolean,
): { readonly done: readonly Done[]; readonly doneLeft: number | null } {
  const rest = done.filter(
    (d) => !toTry.some((t) => t.repo === d.repo && t.number === d.number),
  );
  return {
    done: rest.slice(0, DONE_SHOWN),
    doneLeft: more ? null : Math.max(0, rest.length - DONE_SHOWN),
  };
}

/** Whether a pull request goes by its issue's title: then the row says it once (githost#1135). */
export const sameTitle = (issue: string, pull: string): boolean =>
  issue.trim().toLowerCase() === pull.trim().toLowerCase();

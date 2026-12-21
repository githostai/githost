// Where the agents on a list that wait for the viewer asked them in a comment: each repository's name, as
// the viewer reads it (githost#653). A row links the issue or pull request it asked on, and says nothing of
// a repository the viewer can't read.
//
// Bounds, in subrequests: 1, and none where no row on the page asked the viewer in a comment.
import { readableRepos } from "../home/read";
import type { Services } from "../services/request";
import { asksYou, type Spoke } from "./spoke-words";

/** The repositories `rows` asked the viewer in, by id, named as the viewer reads them. */
export async function askedIn(
  s: Services,
  rows: readonly Spoke[],
): Promise<ReadonlyMap<number, string>> {
  const ids = [
    ...new Set(
      rows.flatMap((r) =>
        asksYou(r, s.viewerId) && r.asks !== null && r.asks.repoId !== null
          ? [r.asks.repoId]
          : [],
      ),
    ),
  ];
  if (ids.length === 0) return new Map();
  return (await readableRepos(s, ids).catch(() => null))?.names ?? new Map();
}

/** Where a comment it asked in is: an issue's or a pull request's page, or null for anything else. */
export function askedHref(repo: string, thing: string | null): string | null {
  const m = /^(issue|pull)\/(\d+)$/.exec(thing ?? "");
  if (m === null) return null;
  return `/${repo}/${m[1] === "pull" ? "pull" : "issues"}/${m[2] ?? ""}`;
}

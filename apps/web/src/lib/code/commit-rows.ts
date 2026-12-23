import type { Commit } from "../api.ts";
import { refName, subject } from "../format.ts";

/** What a list of commits says of one: its title, and how it reached the branch listed. */
export interface CommitRow {
  commit: Commit;
  /** The message's first line, without a squash's own "(#21)": the pull request is linked beside it. */
  title: string;
  /** It's what its pull request merged as, pushed to the branch by whoever merged it. */
  merged: boolean;
  /** Pushed straight to the branch, on a page where that's the rarer way in. */
  noPull: boolean;
}

/**
 * The rows for `commits`, in a branch's history when `branch` names it. "No pull request" is said only where more of
 * the page came by one: a team that mostly pushes straight to its branch knows that, and there the few pull
 * requests' links stand out by themselves (githost#929).
 */
export function commitRows(
  commits: readonly Commit[],
  branch?: string,
): CommitRow[] {
  const byPull = commits.filter((c) => c.landedPull !== undefined).length;
  const straight = commits.filter((c) => c.straight === true).length;
  return commits.map((commit) => {
    const said = subject(commit.message);
    const number = ` (#${String(commit.landedPull)})`;
    const ref = commit.pushedBy?.ref ?? null;
    return {
      commit,
      title:
        commit.landedPull !== undefined && said.endsWith(number)
          ? said.slice(0, -number.length)
          : said,
      // A commit a merge brought in was first pushed to a branch of its own, by its author perhaps, not the merger.
      merged:
        commit.landedPull !== undefined &&
        commit.landedIn === undefined &&
        branch !== undefined &&
        ref !== null &&
        refName(ref) === refName(branch),
      noPull: commit.straight === true && byPull > straight,
    };
  });
}

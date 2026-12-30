// The reader's agents' changes in organizations' repositories (githost/githost#1207), beside what their own account knows of
// their own repositories. Each organization's account told the reader's which wait for them, by id alone: what each is called, that it's
// still open and that the reader may merge it are its repository's to say, in the read Home makes of every title. So
// one that somebody else merged, or in a repository the reader has left, is never shown. Pure.
import type { Listing } from "@githost/repo/tenant";
import type * as HomeRest from "@githost/rest/home";
import type { ToldToMerge } from "./led.ts";
import type { ToldStill } from "./still.ts";

const latest = <T extends { readonly since: number }>(all: readonly T[]): T[] =>
  all.toSorted((a, b) => b.since - a.since);

type Told = HomeRest.Needs["changes"]["to_merge" | "still"][number];

const changeOf = (c: Told) => ({
  accountId: c.agent_id,
  repoId: c.repository_id,
  number: c.number,
  // Until its repository says what it's called.
  title: `Pull request #${String(c.number)}`,
  since: Date.parse(c.since),
  elsewhere: true as const,
});

/** All that waits for the reader to merge, and all that stands still: the latest first in each. */
export function withTheirs(
  own: {
    readonly toMerge: readonly Listing.ToMerge[];
    readonly still: Listing.StillAll;
  },
  changes: HomeRest.Needs["changes"] | undefined,
): { readonly toMerge: readonly ToldToMerge[]; readonly still: ToldStill } {
  if (changes === undefined) return own;
  return {
    toMerge: latest<ToldToMerge>([
      ...own.toMerge,
      ...changes.to_merge.map((c) => ({
        ...changeOf(c),
        approvers: c.approved_by_ids,
        ...(c.conflicts_since === null ? {} : { conflicts: c.conflicts_since }),
      })),
    ]),
    still: {
      pulls: latest<ToldStill["pulls"][number]>([
        ...own.still.pulls,
        ...changes.still.map((c) => ({
          ...changeOf(c),
          waits: c.waits_for,
          on: c.reviewer_ids,
          ...(c.in_conflict ? { inConflict: true as const } : {}),
          ...(c.sent_back ? { sentBack: true as const } : {}),
        })),
      ]),
      more: own.still.more + changes.still_more_count,
    },
  };
}

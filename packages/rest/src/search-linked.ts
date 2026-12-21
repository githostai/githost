// blocked-by: and blocking: in an issue search. What an issue blocks and is blocked by is its own
// repository's to say, at most Issues.MAX_DEPENDENCIES each way, so a search asks it once and is then
// held to those issues (repo's narrowing, `among`). Nothing of it is kept in the search's index, which
// would need sending again with every link.
import * as Issues from "@githost/repo/issues";
import type * as ReadsClient from "@githost/repo/reads";
import type { IssueNamed, IssueQuery } from "./search-query.ts";

type Among = NonNullable<ReadsClient.ReviewsQuery["narrow"]>["among"];
type Side = "blocked_by" | "blocking";

/** The issues a search's blocked-by: and blocking: name. */
export const linksNamed = (
  q: Pick<IssueQuery, "blockedBy" | "blockingOf">,
): readonly IssueNamed[] =>
  [q.blockedBy, q.blockingOf].filter((l) => l !== null);

/** An issue's dependencies one way, whole. */
export const LINKED_LIMIT = Issues.MAX_DEPENDENCIES;

/** The most calls linkedIssues makes: one a qualifier. */
export const LINKED_CALLS = 2;

/**
 * The issues a search's blocked-by: and blocking: come to, both when it has both; undefined when it
 * has neither. `page` reads one side of a named issue's dependencies (IssuesClient.listDependencies,
 * whole), refusing one the caller can't read, which this lets through.
 */
export async function linkedIssues(
  q: Pick<IssueQuery, "blockedBy" | "blockingOf">,
  page: (named: IssueNamed, side: Side) => Promise<LinkedPage>,
): Promise<Among> {
  // What this one blocks is what's blocked by it, and the other way around.
  const asked: readonly (readonly [IssueNamed | null, Side])[] = [
    [q.blockedBy, "blocking"],
    [q.blockingOf, "blocked_by"],
  ];
  const [first, second] = await Promise.all(
    asked.flatMap(([named, side]) =>
      named === null
        ? []
        : [
            page(named, side).then(({ repoId, found }) => [
              ...found.items.map((i): [number, number] => [repoId, i.number]),
              ...found.elsewhere.map((e): [number, number] => [
                e.repoId,
                e.number,
              ]),
            ]),
          ],
    ),
  );
  if (first === undefined || second === undefined) return first;
  return first.filter(([repoId, number]) =>
    second.some(([r, n]) => r === repoId && n === number),
  );
}

/** One side of an issue's dependencies, and the repository it's in. */
export interface LinkedPage {
  readonly repoId: number;
  readonly found: Issues.DependencyPage;
}

/** The one repository every issue of `among` is in; undefined when they're in several, or none. */
export const oneRepoOf = (among: NonNullable<Among>): number | undefined => {
  const [first, ...rest] = among;
  return first !== undefined && rest.every(([r]) => r === first[0])
    ? first[0]
    : undefined;
};

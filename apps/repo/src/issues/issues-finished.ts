// What agents finished here, for the pages that show strangers their work: a repository's Agents page and
// an agent's own. A line there must never say more than githost knows, so each item carries only what was
// recorded when it was finished: that it was merged or closed, the commit or pull request that closed it,
// and what whoever closed it wrote then.
//
// Agents say how they finished something in a comment as they close the issue, seconds before it or after:
// of githost/githost's first 120 closed issues, 84 have one within a minute, 1 has one earlier that day, and
// the rest have none. Two were closed by a commit. So a comment further away isn't taken for closing words.
//
// Commit ids in the words stay words: githost answers for one named by its id only once the engine has checked
// that something here still reaches it, which is the commit page's to do.
//
// An issue closed by hand that was assigned to someone else was their work, which the item says (`for`): an agent
// that tidies up shouldn't read as having built everything it closed. Closed by a commit or pull request, it's
// whoever pushed or merged that.
//
// Bounds: LOOKED_AT rows, then for each item shown one event, what its closer wrote within a minute, its
// assignees, and its type's name.
import { isAgentId } from "@githost/directory/read";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Issues from "./issues.ts";
import * as IssuesSql from "./issues-sql.ts";

/** Issues and pull requests looked through, the ones changed last. */
const LOOKED_AT = 400;
/** How far from the close its closing words can be. */
const WORDS_WITHIN_MS = 60_000;
/** How much of them is answered: more than a line in a list shows. */
const WORDS_MAX = 1_000;

/** Who finished it and when; undefined for what nobody did, or was given up. */
function finishedBy(
  x: IssuesSql.FinishedRow,
): { readonly by: number; readonly at: number } | undefined {
  if (x.isPull !== 0)
    return x.mergedAt === null ? undefined : { by: x.authorId, at: x.mergedAt };
  return x.closedAt === null ||
    x.closedById === null ||
    (x.stateReason !== null && x.stateReason !== "completed")
    ? undefined
    : { by: x.closedById, at: x.closedAt };
}

function finished(
  sql: SqlStorage,
  q: { readonly by: number | undefined; readonly limit: number },
): Issues.Finished {
  const done = IssuesSql.selectLastClosed(sql, LOOKED_AT)
    .flatMap((x) => {
      const f = finishedBy(x);
      return f === undefined ||
        !isAgentId(f.by) ||
        (q.by !== undefined && f.by !== q.by)
        ? []
        : [{ x, ...f }];
    })
    .sort((a, b) => (a.at === b.at ? b.x.number - a.x.number : b.at - a.at));
  const items: Issues.FinishedItem[] = [];
  for (const { x, by, at } of done) {
    if (items.length === q.limit) break;
    const item = { number: x.number, title: x.title, by, at };
    if (x.isPull !== 0) {
      items.push({
        ...item,
        isPull: true,
        words: null,
        commitOid: null,
        pull: null,
        for: null,
        fixed: false,
      });
      continue;
    }
    const words = IssuesSql.selectWordsAt(sql, {
      number: x.number,
      author: by,
      at,
      within: WORDS_WITHIN_MS,
      length: WORDS_MAX,
    });
    const closedWith = IssuesSql.selectClosedWith(sql, x.number, at);
    const assigned = IssuesSql.selectAssignees(sql, x.number);
    items.push({
      ...item,
      isPull: false,
      words: words ?? null,
      ...closedWith,
      for:
        closedWith.commitOid === null &&
        closedWith.pull === null &&
        assigned.length > 0 &&
        !assigned.includes(by)
          ? (assigned[0] ?? null)
          : null,
      // Every issue here was closed as completed (finishedBy): of type Bug, that's fixed.
      fixed:
        x.typeId !== null &&
        IssuesSql.selectHeldType(sql, x.typeId)?.name.toLowerCase() === "bug",
    });
  }
  return { items };
}

export { finished };

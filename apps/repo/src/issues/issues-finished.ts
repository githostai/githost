// What agents finished here, for the pages that show strangers their work: a repository's Agents page and
// an agent's own. A line there must never say more than githost knows, so each item carries only what was
// recorded when it was finished: that it was merged or closed, the commit or pull request that closed it,
// and what whoever closed it wrote then.
//
// Agents say how they finished something in a comment as they close the issue, seconds before it or after:
// of githost/githost's first 120 closed issues, 84 have one within a minute, 1 has one earlier that day, and
// the rest have none. Two were closed by a commit. So a comment further away isn't taken for closing words.
//
// Bounds: LOOKED_AT rows, then for each item shown one event, what its closer wrote within a minute and
// at most NAMED_MAX commits.
import { isAgentId } from "@githost/directory/read";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import type * as Issues from "./issues.ts";
import * as IssuesSql from "./issues-sql.ts";

/** Issues and pull requests looked through, the ones changed last. */
const LOOKED_AT = 400;
/** How far from the close its closing words can be. */
const WORDS_WITHIN_MS = 60_000;
/** How much of them is answered: more than a line in a list shows. */
const WORDS_MAX = 1_000;
/** Commits looked up in them. */
const NAMED_MAX = 5;
/**
 * An issue opened and closed by the same agent within this is a record of something, not work done
 * between the two: six of them, each open for under 25 seconds, read as six bugs fixed at once.
 */
const RECORD_MS = 2 * 60_000;

/** A commit id as words name one: 7 to 40 hex digits with a digit and a letter among them, not inside a word or a path. */
const COMMIT =
  /(?<![\w/.#-])(?=[a-f]*\d)(?=\d*[a-f])([0-9a-f]{7,40})(?![\w/-]|\.\w)/g;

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
        named: [],
        commitOid: null,
        pull: null,
      });
      continue;
    }
    const closed = IssuesSql.selectClosedWith(sql, x.number, at);
    if (
      x.authorId === by &&
      at - x.createdAt < RECORD_MS &&
      closed.commitOid === null &&
      closed.pull === null
    )
      continue;
    const words = IssuesSql.selectWordsAt(sql, {
      number: x.number,
      author: by,
      at,
      within: WORDS_WITHIN_MS,
      length: WORDS_MAX,
    });
    items.push({
      ...item,
      isPull: false,
      words: words ?? null,
      named: namedIn(sql, words ?? ""),
      ...closed,
    });
  }
  return { items };
}

/** The commits here that `words` names. */
function namedIn(sql: SqlStorage, words: string): Issues.FinishedItem["named"] {
  const ids = [...new Set([...words.matchAll(COMMIT)].map((m) => m[1] ?? ""))];
  return ids.slice(0, NAMED_MAX).flatMap((as) => {
    const oid = ProvenanceSql.selectCommitBy(sql, as);
    return oid === undefined ? [] : [{ as, oid }];
  });
}

export { finished };

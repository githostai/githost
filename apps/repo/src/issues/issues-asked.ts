// What was asked for (githost#1095): the issues here that a pull request's description names with a closing keyword
// ("Fixes #3"), in the words of whoever asked, with what they added later. Read as the page opens and never copied into
// the pull request, so it can't differ from the issue, nor be reworded by whoever did the work.
//
// Reads per pull request: its description, the issues it names (at most CLOSING_REFS), and for each of the first
// MAX_REQUESTS, its newest LATER_AMONG comments. No subrequest.
import { closingReferences } from "@githost/lib/closing-words";
import type * as Repo from "../repo/repo.ts";
import { closesHere } from "./issues-closing.ts";
import { ownRefsOf } from "./issues-refs.ts";
import * as IssuesSql from "./issues-sql.ts";
import type * as Issues from "./issues.ts";
import { accountOf } from "./outside.ts";

/** How many requests come with their words; any others are named. */
const MAX_REQUESTS = 3;
/** How many of the asker's later comments come with each. */
const MAX_LATER = 3;
/** The newest comments looked through for them. */
const LATER_AMONG = 50;
/** How many issues are named beside them. */
const MAX_NAMED = 5;

/** Whether both are one account here, or one person on GitHub. */
const sameAuthor = (a: Repo.Author, b: Repo.Author): boolean =>
  accountOf(a).accountId === accountOf(b).accountId &&
  a.outside?.id === b.outside?.id;

function requestOf(
  { sql, entity }: Repo.Context,
  issue: Issues.Val,
): Issues.Request {
  const items = IssuesSql.selectLatestBy(
    sql,
    entity.repoId,
    issue.number,
    issue.author,
    MAX_LATER + 1,
    LATER_AMONG,
  );
  const renamed = IssuesSql.selectRenamed(sql, entity.repoId, issue);
  return {
    number: issue.number,
    title: issue.title,
    body: issue.body,
    author: issue.author,
    createdAt: issue.createdAt,
    ...(issue.edited === undefined ? {} : { edited: issue.edited }),
    ...(renamed === undefined || sameAuthor(renamed.by, issue.author)
      ? {}
      : { renamed }),
    later: items.slice(-MAX_LATER),
    earlier: items.length > MAX_LATER || issue.comments > LATER_AMONG,
  };
}

/**
 * What `body` says it's for: pull request `pull`'s description, or the message of a commit that no pull request brought.
 * `as`: this repository, as `owner/name`.
 */
function askedFor(
  { context }: Pick<Repo.ContextAccess, "context">,
  pull: number | undefined,
  body: string,
  as: string,
): Issues.Asked {
  const { sql } = context;
  const own = as.toLowerCase();
  const heads = IssuesSql.selectHeads(sql, closesHere(body, as));
  const closing = new Set(heads.map((h) => h.number));
  const first = heads.slice(0, MAX_REQUESTS).map((h) => h.number);
  const issues = IssuesSql.selectIssuesByNumber(
    sql,
    context.entity.repoId,
    first,
  );
  return {
    requests: first.flatMap((n) => {
      const issue = issues.get(n);
      return issue === undefined ? [] : [requestOf(context, issue)];
    }),
    more: heads.slice(MAX_REQUESTS, MAX_REQUESTS + MAX_NAMED),
    elsewhere: closingReferences(body)
      .flatMap(({ repo, number }) =>
        repo === null || repo.toLowerCase() === own ? [] : [{ repo, number }],
      )
      .slice(0, MAX_NAMED),
    mentions: IssuesSql.selectHeads(
      sql,
      ownRefsOf(body)
        .map((r) => r.number)
        .filter((n) => n !== pull && !closing.has(n)),
    ).slice(0, MAX_NAMED),
  };
}

export { askedFor, LATER_AMONG, MAX_LATER, MAX_NAMED, MAX_REQUESTS };

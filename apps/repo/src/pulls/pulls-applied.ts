// Which commit a review comment's suggestion went in as (review_comments.applied_oid), and the suggestion
// block itself. Written with the move of the branch it was committed to: in this repository by
// RefsOps.apply, and for a head in a fork by the step that follows the fork's push (forks/follow), which
// brings the comments it applied. The fork's word is taken for which they were: whoever can push to the
// branch could say so of another commit, and only mislabel suggestions on a pull they can change anyway.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Parse from "../issues/issues-parse.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Pulls from "./pulls.ts";
import * as PullsSql from "./pulls-sql.ts";

/** Comments one commit applies, at most. */
const MAX_APPLIED = 50;

/**
 * A comment's suggestion block (```suggestion … ```) as its lines, or null when it has none. An empty
 * block is no lines: it deletes the lines the comment is on.
 */
function suggestionOf(body: string): readonly string[] | null {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const open = lines.findIndex((l) =>
    /^\s*(`{3,}|~{3,})suggestion\s*$/.test(l),
  );
  if (open < 0) return null;
  const fence = lines[open]?.trim().match(/^(`{3,}|~{3,})/)?.[1];
  if (fence === undefined) return null;
  const close = lines.findIndex(
    (l, i) =>
      i > open &&
      l.trim().startsWith(fence.charAt(0)) &&
      l.trim().length >= fence.length &&
      /^[`~]+$/.test(l.trim()),
  );
  if (close < 0) return null;
  return lines.slice(open + 1, close);
}

/** Whether a comment's text `now` suggests something else than `was` did; the words around it don't count. */
const resuggested = (was: string, now: string): boolean =>
  JSON.stringify(suggestionOf(was)) !== JSON.stringify(suggestionOf(now));

/** `applies` as a request brings it: a pull's number and its comments' ids, or a 400. */
function parseApplies(v: unknown): Pulls.Applies {
  const b = Parse.record(v);
  const list = b["comments"];
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_APPLIED)
    return Parse.contract(
      `applies.comments must be 1 to ${String(MAX_APPLIED)} comment ids`,
    );
  return {
    number: Parse.id(b["number"], "applies.number"),
    comments: list.map((id: unknown) => Parse.id(id, "applies.comments")),
  };
}

/** The same with the repository the pull is in. */
function parseAppliesIn(v: unknown): Pulls.AppliesIn {
  return {
    repoId: Parse.id(Parse.record(v)["repoId"], "applies.repoId"),
    ...parseApplies(v),
  };
}

/**
 * The suggestions `applies` names went in as `commit`, pushed to branch `head.ref` of `head.repoId`:
 * each comment of that pull, while the pull is headed there, that isn't deleted and has a suggestion.
 * Said again of the same commit, it writes nothing.
 */
function mark(
  sql: SqlStorage,
  head: { readonly repoId: number; readonly ref: string },
  applies: Pulls.Applies,
  commit: Repo.Oid,
): void {
  const pull = PullsSql.selectRow(sql, applies.number);
  if (pull?.headRepoId !== head.repoId || pull.headRef !== head.ref) return;
  const ids = PullsSql.selectCommentBodies(
    sql,
    applies.number,
    applies.comments.slice(0, MAX_APPLIED),
  ).flatMap((c) => (suggestionOf(c.body) === null ? [] : [c.commentId]));
  PullsSql.setApplied(sql, ids, commit);
}

export {
  MAX_APPLIED,
  mark,
  parseApplies,
  parseAppliesIn,
  resuggested,
  suggestionOf,
};

// The order of a list of comments, on issues and on lines: GitHub's `sort` and `direction`. By when each
// was made is by id, as ids are given out in that order. By when each last changed goes down an index on it
// (`…_changed`), so the comments that changed last are a page's rows and not a walk of them all.
//
// A page's cursor is where its last comment stood: its id, and in the changed order its time before it
// (`<ms>.<id>`). A comment edited between two pages moves to the newest end, as it does on GitHub.

import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import { firstSince, pastLast } from "../repo/first-since.ts";

interface CommentOrder {
  readonly sort: "created" | "updated";
  readonly direction: "asc" | "desc";
}

/** GitHub's own order: the first made first. */
const OLDEST_FIRST: CommentOrder = { sort: "created", direction: "asc" };

/** Where a page starts: after this comment, in the list's order. */
interface CommentPlace {
  /** When it last changed; 0 in the order they were made, which doesn't look at it. */
  readonly at: number;
  readonly commentId: number;
}

/** What `pageAfter` answers: the condition and order of a page, and what the condition binds. */
interface CommentPage {
  readonly where: string;
  readonly args: readonly number[];
  readonly order: string;
}

/** When a comment last changed, as the `…_changed` indexes have it: written the same way, or none is used. */
const CHANGED = "COALESCE(updated_at, created_at)";

/**
 * Whether a page in the order comments were made is shorter read from what changed since `since`, then
 * sorted, than by id. By id it passes over the comments made before `since`, few of which match; by
 * change it reads everything that changed after. Either gives the same page, so this only weighs rows.
 */
function shorterByChange(
  sql: SqlStorage,
  table: "issue_comments" | "review_comments",
  order: CommentOrder,
  after: CommentPlace | null,
  since: number,
): boolean {
  if (order.sort !== "created" || since <= 0) return false;
  const made = firstSince(sql, table, since);
  const end = pastLast(sql, table);
  const passed =
    order.direction === "asc"
      ? made - (after?.commentId ?? 0)
      : Math.min(made, after?.commentId ?? end);
  return passed > end - made;
}

/**
 * The page of a list in `order` after the comment at `after`, of those changed at or after `since` (0 for
 * all). In the changed order the time is bound on both sides besides the pair: SQLite takes a plain bound
 * for its place in the index before the pair's, so with `since` alone a later page would start from the
 * list's end and pass over every comment before it. `byChange` (shorterByChange) reads the order comments
 * were made from the changed index: the `+` keeps SQLite from walking the ids.
 */
function commentPage(
  order: CommentOrder,
  after: CommentPlace | null,
  since: number,
  byChange = false,
): CommentPage {
  const desc = order.direction === "desc";
  const past = desc ? "<" : ">";
  const way = desc ? " DESC" : "";
  const id = byChange ? "+comment_id" : "comment_id";
  if (order.sort === "created")
    return {
      where: id + " " + past + " ? AND " + CHANGED + " >= ?",
      args: [after?.commentId ?? (desc ? Number.MAX_SAFE_INTEGER : 0), since],
      order: id + way,
    };
  const at = after?.at ?? (desc ? Number.MAX_SAFE_INTEGER : 0);
  return {
    where:
      "(" +
      CHANGED +
      ", comment_id) " +
      past +
      " (?, ?) AND " +
      CHANGED +
      " >= ?" +
      (desc ? " AND " + CHANGED + " <= ?" : ""),
    args: [
      at,
      after?.commentId ?? 0,
      ...(desc ? [since, at] : [Math.max(since, at)]),
    ],
    order: CHANGED + way + ", comment_id" + way,
  };
}

/** The cursor after `c`, the last of a page. */
function cursorAfter(
  order: CommentOrder,
  c: {
    readonly commentId: number;
    readonly createdAt: number;
    readonly updatedAt: number | null;
  },
): string {
  const id = String(c.commentId);
  return order.sort === "created"
    ? id
    : String(c.updatedAt ?? c.createdAt) + "." + id;
}

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/** `sort` and `direction` of a list's query, and the place its `cursor` names; 400 for one of another order. */
function commentOrderOf(url: URL): {
  readonly order: CommentOrder;
  readonly after: CommentPlace | null;
} {
  const sort = url.searchParams.get("sort") ?? "created";
  const direction = url.searchParams.get("direction") ?? "asc";
  if (sort !== "created" && sort !== "updated")
    return contract("sort must be created or updated");
  if (direction !== "asc" && direction !== "desc")
    return contract("direction must be asc or desc");
  const order: CommentOrder = { sort, direction };
  const cursor = url.searchParams.get("cursor");
  if (cursor === null) return { order, after: null };
  const m = /^(?:(\d{1,16})\.)?(\d{1,16})$/.exec(cursor);
  if (m === null || (m[1] !== undefined) !== (sort === "updated"))
    return contract("the cursor is for another list");
  return {
    order,
    after: { at: Number(m[1] ?? "0"), commentId: Number(m[2]) },
  };
}

export type { CommentOrder, CommentPage, CommentPlace };
export {
  OLDEST_FIRST,
  commentOrderOf,
  commentPage,
  cursorAfter,
  shorterByChange,
};

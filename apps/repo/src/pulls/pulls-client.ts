// The pulls aspect's typed client (backend-client): one function per route in pulls-routes.ts, each
// one call to `r<repoId>`, on issues-client.ts's callRepo. A pull's title, body, labels and
// conversation go through the issues client with its number.
import type { CommentOrder } from "../issues/comment-order.ts";
import type { Older } from "@githost/lib/older";
import type { VersionListed } from "@githost/lib/versions";
import {
  type Since,
  pageQuery,
  pathSegment as seg,
  queryString as query,
  skipOf,
} from "../client-url.ts";
import * as CommitsClient from "../commits/commits-client.ts";
import * as ForksClient from "../forks/forks-client.ts";
import {
  callRepo,
  type CollabAccess,
  type Mentions,
} from "../issues/issues-client.ts";
import type * as Issues from "../issues/issues.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Sends from "../sends/sends.ts";
import type * as Pulls from "./pulls.ts";

function pullPath(number: number): string {
  return "/pulls/" + seg(number);
}

function linePath(commentId: number): string {
  return "/pulls/comments/" + seg(commentId);
}

// pulls

/** `GET /pulls`: a page with open and closed counts. */
async function listPulls(
  access: CollabAccess,
  repoId: number,
  q: Pulls.Query,
): Promise<Issues.List<Pulls.Listed>> {
  const path =
    "/pulls" +
    query({
      numbers: q.numbers?.join(",") ?? null,
      status: q.status === true ? true : null,
      state: q.state ?? null,
      head_repo: q.head?.repoId ?? null,
      head_ref: q.head?.ref ?? null,
      base: q.base ?? null,
      sort: q.sort ?? null,
      direction: q.direction ?? null,
      cursor: q.cursor ?? null,
      limit: q.limit ?? null,
      skip: skipOf(q),
    });
  return (await callRepo(access, repoId, "GET", path)).json<
    Issues.List<Pulls.Listed>
  >();
}

/** `POST /pulls`. An object still at the release before doesn't say `siteNotOnline`: read as no. */
async function openPull(
  access: CollabAccess,
  repoId: number,
  create: Pulls.Create & Mentions,
): Promise<Older<Pulls.Opened, "siteNotOnline">> {
  return (await callRepo(access, repoId, "POST", "/pulls", create)).json<
    Older<Pulls.Opened, "siteNotOnline">
  >();
}

/** `GET /pulls/:n`. */
async function getPull(
  access: CollabAccess,
  repoId: number,
  number: number,
): Promise<Pulls.Val & Pulls.ApprovedChecks> {
  return (await callRepo(access, repoId, "GET", pullPath(number))).json<
    Pulls.Val & Pulls.ApprovedChecks
  >();
}

/**
 * `GET /pulls/:n/page`: the conversation tab's one read. `placed`: for a page that draws its threads on the diff at its
 * head. `askedAs`: the repository as `owner/name`, for a page that shows what it was asked for.
 */
async function readPullPage(
  access: CollabAccess,
  repoId: number,
  number: number,
  params: Issues.PageParams & {
    readonly placed?: boolean | undefined;
    readonly askedAs?: string | undefined;
  } = {},
): Promise<Pulls.PageRead> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      pullPath(number) +
        "/page" +
        query({
          timeline_after: params.timelineAfter ?? null,
          timeline_from: params.timelineFrom ?? null,
          since: params.since ?? null,
          placed: params.placed === true ? "1" : null,
          asked_as: params.askedAs ?? null,
        }),
    )
  ).json<Pulls.PageRead>();
}

/** `GET /pulls/:n/view`: the pull with its first reviews, first and last comments, and head checks. */
async function readPullView(
  access: CollabAccess,
  repoId: number,
  number: number,
  checksCursor: string | null,
): Promise<Pulls.View> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      pullPath(number) + "/view" + query({ checks_cursor: checksCursor }),
    )
  ).json<Pulls.View>();
}

/** `PATCH /pulls/:n`. */
async function editPull(
  access: CollabAccess,
  repoId: number,
  number: number,
  patch: Pulls.Patch & Mentions,
): Promise<Pulls.Stored> {
  return (
    await callRepo(access, repoId, "PATCH", pullPath(number), patch)
  ).json<Pulls.Stored>();
}

/** `POST /pulls/:n/requested_reviewers` (request) or `DELETE` (withdraw). */
async function requestReviewers(
  access: CollabAccess,
  repoId: number,
  number: number,
  change: {
    readonly reviewers?: readonly Repo.AccountId[];
    readonly teams?: readonly number[];
  },
  mode: "add" | "remove",
): Promise<Pulls.Stored> {
  return (
    await callRepo(
      access,
      repoId,
      mode === "add" ? "POST" : "DELETE",
      pullPath(number) + "/requested_reviewers",
      change,
    )
  ).json<Pulls.Stored>();
}

// reviews

/** A page of reviews or threads, oldest first unless `order` is desc. */
type OrderedPage = Repo.PageParams & {
  readonly order?: Pulls.PageOrder | undefined;
};

const orderedQuery = (
  page: OrderedPage,
  more: Parameters<typeof query>[0] = {},
): string =>
  query({
    cursor: page.cursor ?? null,
    limit: page.limit ?? null,
    order: page.order ?? null,
    skip: skipOf(page),
    ...more,
  });

/** `GET /pulls/:n/reviews`: submitted reviews, of `states` alone when given. */
async function listReviews(
  access: CollabAccess,
  repoId: number,
  number: number,
  page: OrderedPage & {
    readonly states?: readonly Pulls.SubmittedState[] | undefined;
  } = {},
): Promise<Repo.Page<Pulls.ReviewVal>> {
  const asked = query({
    cursor: page.cursor ?? null,
    limit: page.limit ?? null,
    order: page.order ?? null,
    skip: skipOf(page),
    states: page.states?.join(",") ?? null,
  });
  return (
    await callRepo(access, repoId, "GET", pullPath(number) + "/reviews" + asked)
  ).json<Repo.Page<Pulls.ReviewVal>>();
}

/** Reach as the wire carries it: account id to "now" or "send" (issues-reach.ts parseReach). */
type WireReach = { readonly [accountId: string]: Issues.ReachChoice };

/** A line comment as sent: its `reach` on the wire. */
type WireLineComment = Omit<Pulls.ReviewCommentCreate, "reach"> & {
  readonly reach?: WireReach | undefined;
};

/** A review as sent: its and its comments' `reach` on the wire. */
type WireReview = Omit<Pulls.ReviewCreate, "reach" | "comments"> & {
  readonly reach?: WireReach | undefined;
  readonly comments?: readonly WireLineComment[] | undefined;
};

/** `POST /pulls/:n/reviews`: submitted with an event, else the caller's pending review. */
async function submitReview(
  access: CollabAccess,
  repoId: number,
  number: number,
  review: WireReview & Sends.Carries,
): Promise<Sends.Answered<Pulls.ReviewVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      pullPath(number) + "/reviews",
      review,
    )
  ).json<Sends.Answered<Pulls.ReviewVal>>();
}

/** `GET /pulls/:n/reviews/pending`: the caller's own; with `placedAt`, the head their page draws, each draft where its lines are there. */
async function pendingReview(
  access: CollabAccess,
  repoId: number,
  number: number,
  placedAt: string | null = null,
): Promise<Pulls.PendingReviewVal> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      pullPath(number) + "/reviews/pending" + query({ placed_at: placedAt }),
    )
  ).json<Pulls.PendingReviewVal>();
}

/**
 * `POST /pulls/:n/reviews/pending/comments`: one draft, into the caller's pending review, which it starts
 * where there's none. Mentions and reach are asked at submit.
 */
async function addPendingComment(
  access: CollabAccess,
  repoId: number,
  number: number,
  comment: Omit<
    Pulls.ReviewCommentCreate,
    "mentions" | "mentionedTeams" | "reach"
  > &
    Sends.Carries,
): Promise<Sends.Answered<{ readonly commentId: number }>> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      pullPath(number) + "/reviews/pending/comments",
      comment,
    )
  ).json<Sends.Answered<{ readonly commentId: number }>>();
}

/**
 * `POST /pulls/:n/reviews/pending/comments {comments, review}`: several drafts at once, all or
 * none, to the caller's pending review `reviewId` (404 when that isn't it).
 */
async function addPendingComments(
  access: CollabAccess,
  repoId: number,
  number: number,
  reviewId: number,
  comments: readonly Omit<
    Pulls.ReviewCommentCreate,
    "mentions" | "mentionedTeams" | "reach"
  >[],
): Promise<Pulls.PendingReviewVal> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      pullPath(number) + "/reviews/pending/comments",
      { comments, review: reviewId },
    )
  ).json<Pulls.PendingReviewVal>();
}

/** `PATCH /pulls/:n/reviews/pending/comments/:id`: a draft comment's new body. */
async function editPendingComment(
  access: CollabAccess,
  repoId: number,
  number: number,
  commentId: number,
  body: string,
): Promise<Pulls.PendingReviewVal> {
  return (
    await callRepo(
      access,
      repoId,
      "PATCH",
      pullPath(number) + "/reviews/pending/comments/" + String(commentId),
      { body },
    )
  ).json<Pulls.PendingReviewVal>();
}

/** `DELETE /pulls/:n/reviews/pending/comments/:id`: remove a draft comment. */
async function deletePendingComment(
  access: CollabAccess,
  repoId: number,
  number: number,
  commentId: number,
): Promise<Pulls.PendingReviewVal> {
  return (
    await callRepo(
      access,
      repoId,
      "DELETE",
      pullPath(number) + "/reviews/pending/comments/" + String(commentId),
    )
  ).json<Pulls.PendingReviewVal>();
}

/**
 * `POST /pulls/:n/suggestions`: apply review comments' suggestions as one commit on the head branch. For a
 * head in a fork the base answers the commit to make, and the fork is asked for it as the same
 * caller (a second call): then `inFork`, and the pull follows a moment later.
 */
async function applySuggestions(
  access: CollabAccess,
  repoId: number,
  number: number,
  comments: readonly number[],
  commitMessage?: string,
): Promise<Pulls.Applied & { readonly inFork: boolean }> {
  const done = await (
    await callRepo(access, repoId, "POST", pullPath(number) + "/suggestions", {
      comments,
      ...(commitMessage === undefined ? {} : { commit_message: commitMessage }),
    })
  ).json<Pulls.Applied | Pulls.AppliedElsewhere>();
  if (!("elsewhere" in done)) return { ...done, inFork: false };
  const { repoId: fork, commit } = done.elsewhere;
  const made = await ForksClient.inHead(
    CommitsClient.commitFiles(access, fork, commit),
  );
  return {
    sha: made.commit,
    applied: done.applied,
    revision: done.revision,
    inFork: true,
  };
}

/** `POST /pulls/:n/reviews/pending/events`: submit the pending review. */
async function submitPending(
  access: CollabAccess,
  repoId: number,
  number: number,
  submit: {
    readonly event: Pulls.ReviewVerdict;
    readonly body?: string;
    /** The base branch the reviewer's page showed. */
    readonly base?: string;
    /** Whom the whole review mentions, and how they hear it. */
    readonly mentions?: readonly number[];
    readonly mentionedTeams?: readonly string[];
    readonly reach?: WireReach;
  } & Sends.Carries,
): Promise<Sends.Answered<Pulls.ReviewVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      pullPath(number) + "/reviews/pending/events",
      submit,
    )
  ).json<Sends.Answered<Pulls.ReviewVal>>();
}

/** `DELETE /pulls/:n/reviews/pending`. */
async function discardPending(
  access: CollabAccess,
  repoId: number,
  number: number,
): Promise<void> {
  await callRepo(
    access,
    repoId,
    "DELETE",
    pullPath(number) + "/reviews/pending",
  );
}

/** `PUT /pulls/:n/reviews/:id`: edit the body. */
async function editReview(
  access: CollabAccess,
  repoId: number,
  number: number,
  reviewId: number,
  body: string,
  /** The text the edit began from: 409 when it has changed since. */
  bodyWas?: string,
): Promise<Pulls.ReviewVal> {
  return (
    await callRepo(
      access,
      repoId,
      "PUT",
      pullPath(number) + "/reviews/" + seg(reviewId),
      { body, bodyWas },
    )
  ).json<Pulls.ReviewVal>();
}

/** `PUT /pulls/:n/reviews/:id/dismissals`. */
async function dismissReview(
  access: CollabAccess,
  repoId: number,
  number: number,
  reviewId: number,
  message: string,
): Promise<Pulls.ReviewVal> {
  return (
    await callRepo(
      access,
      repoId,
      "PUT",
      pullPath(number) + "/reviews/" + seg(reviewId) + "/dismissals",
      { message },
    )
  ).json<Pulls.ReviewVal>();
}

// line comments and threads

/** `GET /pulls/:n/comments`. */
async function listLineComments(
  access: CollabAccess,
  repoId: number,
  number: number,
  page: Repo.PageParams & Since & Partial<CommentOrder> = {},
): Promise<Repo.Page<Pulls.ReviewCommentVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      pullPath(number) + "/comments" + pageQuery(page),
    )
  ).json<Repo.Page<Pulls.ReviewCommentVal>>();
}

/** `POST /pulls/:n/comments`: a line comment, or a reply (`inReplyTo`). */
async function commentOnLine(
  access: CollabAccess,
  repoId: number,
  number: number,
  comment: WireLineComment & Sends.Carries,
): Promise<Sends.Answered<Pulls.ReviewCommentVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      pullPath(number) + "/comments",
      comment,
    )
  ).json<Sends.Answered<Pulls.ReviewCommentVal>>();
}

/** `GET /pulls/:n/threads`; with `placedAt`, the head a page draws, each where its lines are there. */
async function listThreads(
  access: CollabAccess,
  repoId: number,
  number: number,
  page: OrderedPage & { readonly placedAt?: string | undefined } = {},
): Promise<Pulls.ReviewThreadsPage> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      pullPath(number) +
        "/threads" +
        orderedQuery(page, { placed_at: page.placedAt ?? null }),
    )
  ).json<Pulls.ReviewThreadsPage>();
}

/** `GET /pulls/:n/reviews/:id`: a submitted review, or the caller's own pending one. */
async function getReview(
  access: CollabAccess,
  repoId: number,
  number: number,
  reviewId: number,
): Promise<Pulls.ReviewVal> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      pullPath(number) + "/reviews/" + seg(reviewId),
    )
  ).json<Pulls.ReviewVal>();
}

/** `GET /pulls/:n/reviews/:id/comments`. */
async function listReviewLineComments(
  access: CollabAccess,
  repoId: number,
  number: number,
  reviewId: number,
  page: Repo.PageParams = {},
): Promise<Repo.Page<Pulls.ReviewCommentVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      pullPath(number) +
        "/reviews/" +
        seg(reviewId) +
        "/comments" +
        pageQuery(page),
    )
  ).json<Repo.Page<Pulls.ReviewCommentVal>>();
}

/** `GET /pulls/:n/threads/:id`. */
async function getThread(
  access: CollabAccess,
  repoId: number,
  number: number,
  threadId: number,
): Promise<Pulls.ReviewThreadRead> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      pullPath(number) + "/threads/" + seg(threadId),
    )
  ).json<Pulls.ReviewThreadRead>();
}

/** `GET /pulls/comments`: every pull's line comments, oldest first. */
async function listRepoLineComments(
  access: CollabAccess,
  repoId: number,
  page: Repo.PageParams & Since & Partial<CommentOrder> = {},
): Promise<Repo.Page<Pulls.ReviewCommentVal>> {
  return (
    await callRepo(access, repoId, "GET", "/pulls/comments" + pageQuery(page))
  ).json<Repo.Page<Pulls.ReviewCommentVal>>();
}

/** `GET /pulls/comments/:id`. */
async function getLineComment(
  access: CollabAccess,
  repoId: number,
  commentId: number,
): Promise<Pulls.ReviewCommentVal> {
  return (
    await callRepo(access, repoId, "GET", linePath(commentId))
  ).json<Pulls.ReviewCommentVal>();
}

/** `PATCH /pulls/comments/:id`. */
async function editLineComment(
  access: CollabAccess,
  repoId: number,
  commentId: number,
  body: string,
  /** The text the edit began from: 409 when it has changed since. */
  bodyWas?: string,
): Promise<Pulls.ReviewCommentVal> {
  return (
    await callRepo(access, repoId, "PATCH", linePath(commentId), {
      body,
      bodyWas,
    })
  ).json<Pulls.ReviewCommentVal>();
}

/** `DELETE /pulls/comments/:id`. */
async function deleteLineComment(
  access: CollabAccess,
  repoId: number,
  commentId: number,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", linePath(commentId));
}

/** `GET /pulls/comments/:id/reactions`. */
async function listLineReactions(
  access: CollabAccess,
  repoId: number,
  commentId: number,
  page: Issues.ReactionsQuery = {},
): Promise<Repo.Page<Issues.ReactionVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      linePath(commentId) +
        "/reactions" +
        query({
          cursor: page.cursor ?? null,
          limit: page.limit ?? null,
          skip: skipOf(page),
          content: page.content ?? null,
        }),
    )
  ).json<Repo.Page<Issues.ReactionVal>>();
}

/** `POST /pulls/comments/:id/reactions`. */
async function reactOnLine(
  access: CollabAccess,
  repoId: number,
  commentId: number,
  content: Issues.Reaction,
): Promise<Issues.ReactionMade> {
  const res = await callRepo(
    access,
    repoId,
    "POST",
    linePath(commentId) + "/reactions",
    { content },
  );
  // 201 a new one, 200 one the caller had already made (as GitHub answers).
  return {
    ...(await res.json<Issues.ReactionVal>()),
    created: res.status === 201,
  };
}

/** `DELETE /pulls/comments/:id/reactions/:content`. */
async function unreactOnLine(
  access: CollabAccess,
  repoId: number,
  commentId: number,
  content: Issues.Reaction,
): Promise<void> {
  await callRepo(
    access,
    repoId,
    "DELETE",
    linePath(commentId) + "/reactions/" + seg(content),
  );
}

/** `PUT /pulls/comments/:id/resolution`. */
async function resolveThread(
  access: CollabAccess,
  repoId: number,
  commentId: number,
  resolved: boolean,
): Promise<void> {
  await callRepo(access, repoId, "PUT", linePath(commentId) + "/resolution", {
    resolved,
  });
}

// commits, history

/** `GET /commits/:oid/pulls`: the commit page's pulls. */
async function commitPulls(
  access: CollabAccess,
  repoId: number,
  oid: Repo.Oid,
): Promise<{ readonly items: readonly Pulls.Stored[] }> {
  return (
    await callRepo(access, repoId, "GET", "/commits/" + seg(oid) + "/pulls")
  ).json<{ readonly items: readonly Pulls.Stored[] }>();
}

/** `GET /pulls/heads?refs=`: the open pulls from these branches (at most 100 names). */
async function pullsForHeads(
  access: CollabAccess,
  repoId: number,
  refs: readonly string[],
): Promise<{ readonly items: readonly Pulls.Stored[] }> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/pulls/heads" + query({ refs: refs.join(",") }),
    )
  ).json<{ readonly items: readonly Pulls.Stored[] }>();
}

/** `GET /pulls/versions`. */
async function listVersions(
  access: CollabAccess,
  repoId: number,
  thing: string,
  page: { readonly before?: number; readonly limit?: number } = {},
): Promise<{ readonly items: readonly VersionListed[] }> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/pulls/versions" +
        query({
          thing,
          before: page.before ?? null,
          limit: page.limit ?? null,
        }),
    )
  ).json<{ readonly items: readonly VersionListed[] }>();
}

/** `POST /pulls/versions/restore`. */
async function restoreVersion(
  access: CollabAccess,
  repoId: number,
  restore: Issues.Restore,
): Promise<void> {
  await callRepo(access, repoId, "POST", "/pulls/versions/restore", restore);
}

/** `POST /pulls/versions/delete`: one version out of a thing's history. */
async function deleteRevision(
  access: CollabAccess,
  repoId: number,
  revision: Issues.Restore,
): Promise<void> {
  await callRepo(access, repoId, "POST", "/pulls/versions/delete", revision);
}

export type { WireReach, WireLineComment, WireReview };
export {
  deleteRevision,
  listPulls as list,
  openPull as open,
  getPull as get,
  readPullPage as page,
  readPullView as view,
  editPull as edit,
  requestReviewers,
  listReviews,
  getReview,
  listReviewLineComments,
  submitReview,
  pendingReview,
  addPendingComment,
  addPendingComments,
  applySuggestions,
  editPendingComment,
  deletePendingComment,
  submitPending,
  discardPending,
  editReview,
  dismissReview,
  listLineComments,
  commentOnLine,
  listThreads,
  getThread,
  listRepoLineComments,
  getLineComment,
  editLineComment,
  deleteLineComment,
  listLineReactions,
  reactOnLine,
  unreactOnLine,
  resolveThread,
  commitPulls,
  pullsForHeads,
  listVersions,
  restoreVersion,
};

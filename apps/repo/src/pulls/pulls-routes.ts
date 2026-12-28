// The pulls aspect's routes, within the repository's object `r<repoId>`. A pull request's title, body, labels, state and conversation are
// its issue part, served by the issues routes with its number. The merge box and auto-merge are the
// merge aspect's routes (merge-routes.ts), under the same /pulls/:number; the queue comes next.
//
// Path parameters written `:name(\d+)` match digits only (route-guard.ts), so `/pulls/versions` and
// `/pulls/comments/…` can't fall into `/pulls/:number`.
//
// PUT /pulls/:number/merge and /update-branch are the merge aspect's (merge-routes.ts). GET /pulls/:number/files and GET /pulls/:number/commits are code reads,
// the engine's (code-ops.ts).
//
// Bounds, as issues-routes.ts: can() once (at most 1), then one transaction here. Asking for reviews
// also asks the Tenant whether each reviewer may be asked (1). The front
// resolves branches to oids before POST /pulls and PATCH's base: from this repository's refs in the
// same object, read by the handler (0), or for a fork's head, by the front's call to the fork's
// object, counted on the front's route. A new line comment's diff hunk is the engine's, asked here
// (pulls-hunks.ts): those three routes take 2 more.
import {
  anonymous,
  FRONTS,
  job,
  mod,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";
import { LIST_ROWS } from "../issues/issues-routes.ts";

/** A front (api, mcp, web) calling for the caller on its seal: S(front, "collab"). */
const COLLAB = service(FRONTS, "collab");

const read = [anonymous, principal, job, COLLAB];
const write = [principal, job, COLLAB];

/** What a mod's run may call too (`$.fetch`, docs/using/mods.md): reads of the repository's own work. */
const readMods = [...read, mod];
/** The writes a mod's run may make. Each row that lists it was read by whoever owns access. */
const writeMods = [...write, mod];

/** The most line comments one review submits at once. */
const MAX_REVIEW_COMMENTS = 100;
/** Open pulls one branch may head (one per base): a push to it moves each, all in that push. */
const MAX_TRACKING = 100;
const PULLS_ROUTES: readonly Route[] = [
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls",
    accepts: readMods,
    subrequests: 3,
    summary:
      "A page of pull requests, with open and closed counts under the same filters (Issues.List): state, head (repoId and ref), base, numbers (these alone, at most 100), sort, direction, cursor, limit (at most 100). A base with more than LIST_WALK may answer a short page with a `next`, and counts that are lower bounds, as GET /issues. With `status=true`, at most 30 a page, each row's `status` too: the merge gate's state, its reviews' decision, auto-merge, checks as counts and each reviewer's standing review (whether they may still write, where a base's rule asks for reviews ≤1). Each row carries its head's checks (rolled up, and the failing ones, required first) to a caller with checks:read (1), else null.",
    // Rows: measured at most 269 R / 0 W past the floor (rows, system and api suites, 2026-12-20: api-1 6/0, api-2 269/0, system 37/0), and a quarter more.
    rows: { read: 350, written: 0, each: LIST_ROWS },
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/heads",
    accepts: read,
    subrequests: 1,
    summary:
      "The open pull requests from this repository's branches named in `refs` (comma-separated, at most 100), by branch then number, at most 100 in all: the branches page's one read. {items: Pulls.Stored[]}.",
    // Rows: 13 R / 0 W beside a few issues, 13 R / 0 W beside 120 with as many comments and labels (collab-http.test.ts), and a quarter more.
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls",
    movesRoots: true,
    accepts: write,
    subrequests: 3,
    summary:
      "Open a pull request (pulls:write, 1): its issue part takes the next number. Refused for a head the base's log shows it already holds (its tip now, or one it has only moved forward from), for the same head and base twice, and past 100 open pulls per head branch. A head in another repository must be in this one's fork network and readable by the caller, its branch there existing at the oid given (taken from it when none is): its head says so (forks/lend, 1), else 422, or 409 when the branch moved. Teams it mentions are expanded (1). 201 with Pulls.Opened: `site`: whether it changes a website, and whether nothing here puts that online.",
    // Rows: measured at most 151 R / 42 W past the floor (rows, system and api suites, 2026-12-20: api-1 89/35, api-2 151/42, api-3 96/39, rows 86/35, system 85/35), and a quarter more.
    rows: { read: 200, written: 55 },
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number(\\d+)",
    accepts: readMods,
    subrequests: 3,
    summary:
      "A pull request (Pulls.Val): its issue part, sessions, its auto-merge, and whether its base merges through a queue (its entry once the queue lands). An agent's auto-merge or place in a merge queue, once it's stopped, is put down first (its home asked, ≤2).",
    // `each`: an auto-merge or queue place put down, its timeline event, versions and whom it tells.
    rows: {
      read: 20,
      written: 0,
      each: { read: 60, written: 14, most: 2 },
    },
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number(\\d+)/view",
    accepts: read,
    subrequests: 5,
    summary:
      "A pull request as an API client's one look reads it (Pulls.View, pulls:read, 1): the pull as GET /pulls/:n answers it, its first 100 reviews, its first and last 100 comments, its head's checks rolled up with a page of contexts from `checks_cursor` (Ci.Rollup; null without checks:read, 1), its base branch's required contexts, and how it stands (whether its reviewers may still write ≤1). An agent's auto-merge or place in a merge queue, once it's stopped, is put down first (its home asked, ≤2).",
    // Rows: measured at most 740 R / 0 W past the floor (rows, system and api suites, 2026-12-20: api-2 740/0), and a quarter more.
    rows: { read: 940, written: 0 },
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number(\\d+)/page",
    accepts: read,
    // One more than its own for whose sessions the reader may open (acts-sessions.ts), and with `placed`, one for a
    // fork head's loan and one for the engine, only until a push's comments are placed.
    subrequests: 6,
    summary:
      "The pull page's one read (Pulls.PageRead): the pull, the viewer's allowances (the issue's and the review controls'), the issue part's timeline window with the reviews it names (`timeline_from` for a middle slice), each reviewer's standing review (≤100, newest first, with the total), the first threads, the caller's own pending review, and the label and milestone pickers. An agent's auto-merge or place in a merge queue, once it's stopped, is put down first (its home asked, ≤2). With `placed=1`, the threads say where their lines are at the head, though a push has just moved it (≤2). With `asked_as=owner/name` (this repository), an open one also says what it was asked for: the issues here its description closes, in their words, with what whoever opened each has added (issues:read).",
    // An issue's newest 50 comments are looked through for each of three requests.
    rows: { read: 300, written: 0 },
  },
  {
    aspect: "pulls",
    method: "PATCH",
    path: "/pulls/:number(\\d+)",
    movesRoots: true,
    accepts: writeMods,
    subrequests: 4,
    summary:
      "Edit: title, body and state through the issue part's rules; base and draft for the author or write. maintainerCanModify: the author alone turns it on, and only where the head's fork says the branch can take it (forks/lend, 1: this repository's own fork, not an organization's, and not its default branch), else it stays off; the author, the fork's owner or write turns it off. Prior values are kept. Teams a new body newly mentions are expanded (1). Reopening one from a fork asks the fork where its branch is (forks/lend, 1): 422 once that's deleted, and one that moved is followed.",
    // Rows: measured at most 222 R / 49 W past the floor (rows, system and api suites, 2026-12-20: api-2 222/49, rows 167/23, system 118/30), and a quarter more.
    rows: { read: 290, written: 64 },
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/:number(\\d+)/requested_reviewers",
    accepts: writeMods,
    subrequests: 2,
    summary:
      "Request reviews from accounts and teams (the author or triage; at most 15 at once; never the author).",
    // Rows: measured at most 132 R / 29 W past the floor (rows, system and api suites, 2026-12-20: api-2 132/29), and a quarter more.
    rows: { read: 180, written: 39 },
  },
  {
    aspect: "pulls",
    method: "DELETE",
    path: "/pulls/:number(\\d+)/requested_reviewers",
    accepts: write,
    subrequests: 1,
    summary: "Withdraw review requests. The prior set is kept.",
    // Rows: measured at most 127 R / 24 W past the floor (rows, system and api suites, 2026-12-20: api-2 127/24), and a quarter more.
    rows: { read: 170, written: 32 },
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number(\\d+)/reviews",
    accepts: readMods,
    subrequests: 1,
    summary:
      "A page of submitted reviews, oldest first, or newest first with ?order=desc. Never a pending one.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/:number(\\d+)/reviews",
    accepts: write,
    subrequests: 4,
    summary:
      "Review (pulls:judge): with an event, submitted with its line comments; without, the caller's pending review. An author can't approve or request changes on their own. can() 1, then for its line comments' diff hunks a fork head's loan ≤1 and the engine ≤1. Teams it mentions are expanded (1).",
    // Rows: 106 R / 20 W with no line comment, 130 R / 25 W with one and 1,335 R / 325 W with 31,
    // the same beside a few issues and beside 120 (collab-http.test.ts); at most 143 R / 34 W past
    // the floor in the rows and system suites (2026-12-20), and a quarter more. A line
    // comment is an item: about 40 R / 10 W each, its own event, subscriptions and acts besides
    // its row and thread.
    rows: {
      read: 180,
      written: 43,
      each: { read: 55, written: 14, most: MAX_REVIEW_COMMENTS },
    },
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number(\\d+)/reviews/pending",
    accepts: [principal, COLLAB],
    // One more than its own for a fork head's loan, and one for the engine, both only with `placed_at`.
    subrequests: 3,
    summary:
      "The caller's own pending review and its draft comments, or 404. With `placed_at` (the head a page draws), each line draft written on an earlier commit says where its lines are there (`at`; null where they changed).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/:number(\\d+)/reviews/pending/comments",
    accepts: [principal, COLLAB],
    subrequests: 3,
    summary:
      "Add a draft comment to the caller's pending review, with its diff hunk (can() 1, a fork head's loan ≤1, the engine 1): one alone, once for its `sentId`, starting the review where there's none, 201 {commentId}; or {comments, review?}, 1 to 100 to a review already there, Pulls.PendingReviewVal.",
    // Rows: measured at most 8 R / 3 W past the floor (rows, system and api suites, 2026-12-20: api-2 8/3), and a quarter more.
    // One that starts the review writes its row and number too, and a send's id its own.
    rows: { read: 30, written: 14 },
  },
  {
    aspect: "pulls",
    method: "PATCH",
    path: "/pulls/:number(\\d+)/reviews/pending/comments/:commentId(\\d+)",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "Change a draft comment's body ({body}) in the caller's pending review; 404 for one that isn't in it. Pulls.PendingReviewVal.",
    // Rows: 9 R / 2 W beside a few issues, 9 R / 2 W beside 120 with as many comments and labels (collab-http.test.ts), and a quarter more.
    rows: { read: 20, written: 10 },
  },
  {
    aspect: "pulls",
    method: "DELETE",
    path: "/pulls/:number(\\d+)/reviews/pending/comments/:commentId(\\d+)",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "Remove a draft comment from the caller's pending review; 404 for one that isn't in it. Pulls.PendingReviewVal.",
    // Rows: 8 R / 2 W beside a few issues, 8 R / 2 W beside 120 with as many comments and labels (collab-http.test.ts), and a quarter more.
    rows: { read: 10, written: 10 },
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/:number(\\d+)/suggestions",
    movesRoots: true,
    accepts: [principal, COLLAB],
    subrequests: 14,
    summary:
      "Apply review comments' suggestion blocks ({comments: [ids, ≤50], commit_message?}) as one commit on the head branch by the caller (contents:write on it), the suggesters co-authors. 201 {sha, applied, revision}; 409 the head moved, the comment's lines changed since or its suggestion is in already; 422 an old-side (or starting there) or suggestion-less comment, overlapping lines, a commit_message over 10,000 characters. An empty block deletes the lines; a CRLF file keeps CRLF. The pull follows its head as on a push. For a head in a fork, whoever may read the pull is answered 201 {elsewhere: {repoId, commit}, applied, revision}: the commit to ask the fork for (POST /commits) as the same caller, and nothing changes here (the head's loan 1). can() 1, the engine's blobs ≤4, the directory 1, then commitFiles' reserve 1, login ≤1 and one try's ≤5 (a head that moved meanwhile refuses a second).",
    // Rows: measured at most 324 R / 66 W past the floor (rows, system and api suites, 2026-12-20: api-2 324/66), and a quarter more.
    // And each of up to 50 comments marked with the commit.
    rows: { read: 420 + 50 * 4, written: 85 + 50 },
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/:number(\\d+)/reviews/pending/events",
    accepts: [principal, COLLAB],
    subrequests: 2,
    summary:
      "Submit the caller's pending review with an event; it and its comments keep their ids. Once for its `sentId`. Teams it mentions are expanded (1).",
    // Rows: measured at most 156 R / 35 W past the floor (rows, system and api suites, 2026-12-20: api-2 156/35), and a quarter more.
    // A send's id writes its own row.
    rows: { read: 212, written: 49 },
  },
  {
    aspect: "pulls",
    method: "DELETE",
    path: "/pulls/:number(\\d+)/reviews/pending",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "Discard the caller's pending review: kept for the window, restorable by them only. 204.",
    // Rows: measured at most 3 R / 8 W past the floor (rows, system and api suites, 2026-12-20: api-2 3/8), and a quarter more.
    rows: { read: 20, written: 12 },
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number(\\d+)/reviews/:reviewId(\\d+)",
    accepts: read,
    subrequests: 1,
    summary:
      "A submitted review, or the caller's own pending one; 404 for another's pending.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number(\\d+)/reviews/:reviewId(\\d+)/comments",
    accepts: read,
    subrequests: 1,
    summary:
      "A page of a submitted review's live line comments, oldest first; the caller's own pending review's drafts, all of them.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "pulls",
    method: "PUT",
    path: "/pulls/:number(\\d+)/reviews/:reviewId(\\d+)",
    accepts: write,
    subrequests: 1,
    summary:
      "Edit a review's body (its author), a pending one's too. A submitted one's prior body is kept.",
    // Rows: measured at most 32 R / 8 W past the floor (rows, system and api suites, 2026-12-20: api-2 0/0, system 32/8), and a quarter more.
    rows: { read: 50, written: 12 },
  },
  {
    aspect: "pulls",
    method: "PUT",
    path: "/pulls/:number(\\d+)/reviews/:reviewId(\\d+)/dismissals",
    accepts: write,
    subrequests: 1,
    summary:
      "Dismiss an approval or change request, with a message (write). The decision is recomputed; restorable.",
    // Rows: measured at most 100 R / 15 W past the floor (rows, system and api suites, 2026-12-20: api-2 100/15), and a quarter more.
    rows: { read: 140, written: 21 },
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number(\\d+)/comments",
    accepts: read,
    subrequests: 1,
    summary:
      "A page of the pull's review comments, by `sort=created|updated` and `direction=asc|desc`, oldest first unless asked (`since`: changed at or after, epoch ms).",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/:number(\\d+)/comments",
    accepts: write,
    subrequests: 4,
    summary:
      "A line comment at the head, or a reply (`inReplyTo`) in a thread, outside a review. 201; 409 when `commitOid` (the head the diff was read at) isn't the head now. Stored with its diff hunk: can() 1, a fork head's loan ≤1, the engine 1. Teams it mentions are expanded (1).",
    // Rows: measured at most 89 R / 18 W past the floor (rows, system and api suites, 2026-12-20: api-2 89/18, rows 70/12, system 82/18), and a quarter more.
    rows: { read: 130, written: 26 },
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number(\\d+)/threads",
    accepts: read,
    // One more than its own for whose sessions the reader may open (acts-sessions.ts), and with `placed_at`, one for a
    // fork head's loan and one for the engine, only until a push's comments are placed.
    subrequests: 4,
    summary:
      "A page of the pull's threads, each with its live comments (at most 100), resolution and whether it's outdated; oldest first, or newest first with ?order=desc. With `placed_at` (the head a page draws), each where its lines are there, though a push has just moved it.",
    rows: { read: 30, written: 0 },
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/:number(\\d+)/threads/:threadId(\\d+)",
    accepts: read,
    subrequests: 1,
    summary:
      "One thread with its live comments (at most 100); 404 when it isn't this pull's or has none left.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/comments",
    accepts: read,
    subrequests: 1,
    summary:
      "A page of the repository's live review comments, every pull's, by `sort=created|updated` and `direction=asc|desc`, oldest first unless asked (`since`: changed at or after, epoch ms).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/comments/:commentId(\\d+)",
    accepts: read,
    subrequests: 1,
    summary: "One live review comment, or the caller's own draft.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "pulls",
    method: "PATCH",
    path: "/pulls/comments/:commentId(\\d+)",
    accepts: write,
    subrequests: 1,
    summary:
      "Edit a review comment (its author or triage). The prior body is kept. The caller's own draft too.",
    // Rows: measured at most 0 R / 1 W past the floor (rows, system and api suites, 2026-12-20: api-2 0/1), and a quarter more.
    rows: { read: 10, written: 16 },
  },
  {
    aspect: "pulls",
    method: "DELETE",
    path: "/pulls/comments/:commentId(\\d+)",
    accepts: write,
    subrequests: 1,
    summary:
      "Delete a review comment (its author or triage): hidden at once, restorable for the window; the caller's own draft is removed. 204.",
    // Rows: measured at most 52 R / 16 W past the floor (rows, system and api suites, 2026-12-20: api-2 0/1, system 52/16), and a quarter more.
    rows: { read: 80, written: 23 },
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/comments/:commentId(\\d+)/reactions",
    accepts: read,
    subrequests: 1,
    summary: "A page of a review comment's reactions.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/comments/:commentId(\\d+)/reactions",
    accepts: write,
    subrequests: 1,
    summary:
      "React to a review comment: 201 when new, 200 when already there. A locked conversation takes reactions from write up.",
    // Rows: 24 R / 5 W beside a few issues, 24 R / 5 W beside 120 with as many comments and labels (collab-http.test.ts), and a quarter more; one more row written since for reactions_by_content.
    rows: { read: 30, written: 12 },
  },
  {
    aspect: "pulls",
    method: "DELETE",
    path: "/pulls/comments/:commentId(\\d+)/reactions/:content",
    accepts: write,
    subrequests: 1,
    summary: "Remove the caller's own reaction to a review comment. 204.",
    // Rows: 24 R / 5 W beside a few issues, 24 R / 5 W beside 120 with as many comments and labels (collab-http.test.ts), and a quarter more; one more row written since for reactions_by_content.
    rows: { read: 30, written: 12 },
  },
  {
    aspect: "pulls",
    method: "PUT",
    path: "/pulls/comments/:commentId(\\d+)/resolution",
    accepts: write,
    subrequests: 1,
    summary:
      "Resolve or unresolve (`{resolved}`) the thread a comment is in: the pull's author or write. 204.",
    // Rows: measured at most 40 R / 15 W past the floor (rows, system and api suites, 2026-12-20: api-2 40/13, rows 38/15, system 33/13), and a quarter more.
    rows: { read: 60, written: 21 },
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/commits/:oid/pulls",
    accepts: read,
    subrequests: 1,
    summary:
      "The pull requests a commit was a head of or merged as: the commit page's list (at most 100).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "pulls",
    method: "GET",
    path: "/pulls/versions",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "A thing's prior versions, newest first (`thing`: review/40, review-comment/7, thread/7, pending/41, pull/3/base…). A discarded pending review's versions show only to its author.",
    // Rows: 3 R / 0 W beside a few issues, 3 R / 0 W beside 120 with as many comments and labels (collab-http.test.ts), and a quarter more.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/versions/restore",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "Restore `{thingId, version}` under the same rules as the change it undoes; a new version, never a rewrite.",
    // Rows: 43 R / 8 W beside a few issues, 43 R / 8 W beside 120 with as many comments and labels (collab-http.test.ts), and a quarter more.
    rows: { read: 60, written: 10 },
  },
  {
    aspect: "pulls",
    method: "POST",
    path: "/pulls/versions/delete",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "Delete `{thingId, version}` from the thing's history, as GitHub's \"Delete revision from history\": for text that shouldn't stay readable there. Who may is who may read the history. 204; 404 for a thing or version they can't reach.",
    // Rows: 24 R / 4 W beside a few issues and beside 120 with as many comments (collab-http.test.ts): who
    // may, the version, the stored bytes and the event that records it, on the repository. And a quarter more.
    rows: { read: 30, written: 8 },
  },
];

export { MAX_REVIEW_COMMENTS, MAX_TRACKING, PULLS_ROUTES };

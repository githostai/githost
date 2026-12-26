// The watches aspect's routes, within the repository's object `r<repoId>`. Each is can() once (one
// subrequest), then local SQL; a write's Inbox copy follows on the outbox stream, in its transaction,
// so nothing here calls out. Readers may watch (contents:read); a watch is always
// the caller's own.
import {
  FRONTS,
  principal,
  type Route,
  service,
} from "@githost/lib/route-table";

/**
 * The most watches one account has here: Watches.REPO_GLOBS (a glob each at least) and
 * Watches.ONCE_EACH on a thing. A number, as config reads this table (watches.test.ts holds it).
 */
const ONES_MOST = 1_050;

/** The caller's own seal, or a front's call on it (mcp's watch tools): can() checks the caller either way. */
const mine = [principal, service(FRONTS, "collab")];

const WATCHES_ROUTES: readonly Route[] = [
  {
    aspect: "watches",
    method: "GET",
    path: "/watches",
    accepts: mine,
    subrequests: 1,
    summary:
      "The caller's watches on this repository, by id (contents:read). Watches.Page.",
    // Theirs alone, at most ONES_MOST however many others watch: measured 3 R for one.
    rows: { read: 10 + ONES_MOST, written: 0 },
  },
  {
    aspect: "watches",
    method: "GET",
    path: "/watches/:watchId",
    accepts: mine,
    subrequests: 1,
    summary: "One of the caller's watches (contents:read). Watches.Val.",
    // Measured 2 R, beside 5 watchers and 150.
    rows: { read: 5, written: 0 },
  },
  {
    aspect: "watches",
    method: "PUT",
    path: "/watches/:watchId",
    accepts: mine,
    subrequests: 1,
    summary:
      "Create or replace the caller's watch (contents:read): {ref?: branch or full ref, null the default branch; paths: ≤10 globs}. A push by someone else that changes a matching path rings it once, then it holds until its thread is read. A replaced watch is kept as a version. ≤1,000 globs a repository (422). Watches.PutAnswer, 201 when created.",
    // Measured 80 R / 58 W replacing ten globs with ten (the most a watch holds), its version kept and
    // the repository's glob count kept by triggers, beside 5 watchers and 150.
    rows: { read: 100, written: 75 },
  },
  {
    aspect: "watches",
    method: "PUT",
    path: "/watches/:watchId/once",
    accepts: mine,
    // can() (2 for a commit to go out, whose answer is read as a commit's), and the engine's comparison for that one.
    subrequests: 3,
    summary:
      "Create or replace the caller's watch on one thing: {thing: run/41, commit/<sha>, issue/12, pull/7, or live/<environment, percent-encoded; empty for production>/<sha>; why: their reason, ≤500 characters}. They're told once when it's done, or after 30 days, and the watch is gone. Takes the thing's own read permission (builds: actions and checks; a commit to go out: deployments too, and 422 where nothing was ever deployed there). ≤50 an account (422). Watches.OnceAnswer: 201 with the watch, or 200 with what happened when it's done already.",
    // Measured 20 R / 8 W beside 5 watchers and 150: the repository's cap is one counted row. The
    // caller's own cap counts their watches, at most ONES_MOST.
    rows: { read: 230 + ONES_MOST, written: 10 },
  },
  {
    aspect: "watches",
    method: "DELETE",
    path: "/watches/:watchId",
    accepts: mine,
    subrequests: 1,
    summary:
      "Remove the caller's watch (contents:read); it's kept as a version, restorable. 204; 404 when there's none.",
    // Measured 58 R / 28 W for one of ten globs, beside 5 watchers and 150.
    rows: { read: 75, written: 35 },
  },
  {
    aspect: "watches",
    method: "GET",
    path: "/watches/:watchId/versions",
    accepts: mine,
    subrequests: 1,
    summary:
      "The caller's watch's prior versions, newest first (?before, limit ≤100), a removed one's too.",
    // A page: measured 101 R at limit 100.
    rows: { read: 110, written: 0 },
  },
  {
    aspect: "watches",
    method: "POST",
    path: "/watches/:watchId/versions/restore",
    accepts: mine,
    subrequests: 1,
    summary:
      "Put the caller's watch back as {version} kept it, also after a removal; what it replaces is kept in turn. Watches.PutAnswer.",
    // As a replace: measured 81 R / 58 W for ten globs, beside 5 watchers and 150.
    rows: { read: 100, written: 75 },
  },
];

export { ONES_MOST, WATCHES_ROUTES };

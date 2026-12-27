// The merge aspect's routes, within the repository's object `r<repoId>`, under the pulls segment
// (the Domain sends a path this table knows here, the rest to pulls-routes.ts). Bounds as
// issues-routes.ts: can() once (1), then the gate over the Domain's own rows and one transaction.
//
// PUT /pulls/:number/merge is MergePath (merge-path.ts): the engine's merge and the ref update.
import { MAX_NAMED } from "../lfs/lfs-routes.ts";
import { MAX_CHECKS } from "../protection/protection.ts";
import {
  anonymous,
  FRONTS,
  job,
  mod,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/**
 * The most commits a rebase replays: the engine's REBASE_LIMIT (merge.rs), a longer one refused. A
 * number here, not an import, so config reaches no engine code (config/config-reach.ts);
 * update-branch.test.ts holds the two equal.
 */
const REBASE_COMMITS = 5_000;

const read = [anonymous, principal, job, service(FRONTS, "collab")];
/** The fronts' merge (mcp's merge_pull_request and cancel_merge, the web's merge button) on the caller's seal. */
const merging = [principal, job, service(FRONTS, "collab")];

const MERGE_ROUTES: readonly Route[] = [
  {
    aspect: "merge",
    method: "GET",
    path: "/pulls/:number(\\d+)/merge",
    // A mod's run too: reading a pull request through the API asks for this beside the pull (githost#877).
    accepts: [...read, mod],
    subrequests: 4,
    summary:
      "The merge box for the caller (Merge.MergeBox): the gate (blockers, each with its reason and hint, the mergeable state, the methods), the methods the repository allows, auto-merge if on, and whether the caller may merge or turn on auto-merge. An agent's auto-merge or place in a merge queue, once it's stopped, is put down first (its home asked, ≤2). Whether the reviewers may still write, where the rule asks for reviews ≤1.",
    // The api suite's costliest read 114: the pull and its check read before the call that asks whether
    // its reviewers may write, and again after it, since a review may have changed meanwhile.
    // `each`: an auto-merge or queue place put down, as GET /pulls/:number has it.
    rows: {
      read: 115,
      written: 0,
      each: { read: 60, written: 14, most: 2 },
    },
  },
  {
    aspect: "merge",
    method: "PUT",
    path: "/pulls/:number(\\d+)/merge",
    movesRoots: true,
    accepts: merging,
    subrequests: 18,
    summary:
      "Merge the pull (MergePath, merge-path.ts): {method?, commitTitle?, commitMessage?, sha?}. 200 Merge.Done; 405 not mergeable (blockers, conflicts), 409 the head or base moved, 403 path grants or the payer's plan, 422/503 the engine (422 too for a fork's head past the object limit). can() 1, whether the pull's reviewers may still write ≤1 (503 when their Tenant doesn't answer), a fork head's loan of its packs 1 (forks/lend, once for every call below), the compute ≤3 when stale, the paths' dry run ≤1, the Tenant's reserve 1, the directory's logins 1, the engine's merge 1 (carrying a fork head's objects), and when it finds a githost token the refusal's owner login and leaked-queue send (2: repo/leaked.ts). A call the engine died with is made once more (repo/engine-cut.ts): ≤5. Where something went out to production, whether they may read deployments 1, before it's named.",
    // Rows: measured at most 838 R / 117 W past the floor (rows, system and api suites, 2026-12-20: api-1 380/98, api-2 838/117, api-3 423/101, system 337/91), and a quarter more.
    // `each`: a commit a rebase replays, its provenance looked up and written (2 R / 2 W, measured
    // through update-branch's same recordRewrites in update-branch.test.ts) and its pull kept (1 R / 1 W),
    // and a quarter more.
    rows: {
      read: 1060,
      written: 149,
      // Or a file in Git LFS that a fork's commits, carried here, name (6 / 4).
      each: { read: 6, written: 4, most: REBASE_COMMITS + MAX_NAMED },
    },
  },
  {
    aspect: "merge",
    method: "PUT",
    path: "/pulls/:number(\\d+)/update-branch",
    movesRoots: true,
    accepts: merging,
    subrequests: 27,
    summary:
      "Bring the base's tip into the head branch (UpdateBranch, update-branch.ts): {method?: merge|rebase, expected?}, by the caller and judged as their push of it (contents:write on the head branch, a rebase's as a force push; path grants; linear history; push protection; the push hooks). 200 {oid, method}; 422 a head that isn't `expected`, nothing new on the base, a conflict, a closed pull; 409 the branch moved meanwhile. A head in a fork is the fork's to move: whoever may read the pull is answered {elsewhere: {repoId, update}}, what to ask it for (POST /forks/update-branch) as the same caller, and nothing changes here. can() ≤2, the paths' dry run ≤1, the Tenant's reserve 1, the login ≤1, the engine's merge 1, the hooks ≤3; into a public repository push protection's ≤18.",
    // Rows: 156 R / 58 W merging, 166 R / 73 W rebasing one commit, and 2 R / 2 W more for each
    // commit a rebase replays, its provenance looked up and written (update-branch.test.ts), and a
    // quarter more. Or a check the head branch's rule requires, looked up at the new commit (4 / 0).
    rows: {
      read: 210,
      written: 100,
      each: { read: 4, written: 3, most: REBASE_COMMITS + MAX_CHECKS },
    },
  },
  {
    aspect: "merge",
    method: "PUT",
    path: "/pulls/:number(\\d+)/auto-merge",
    accepts: merging,
    subrequests: 1,
    summary:
      "Turn on auto-merge (pulls:write; the repository allows it, the pull is open): {method, commitTitle?, commitMessage?}. It merges when the gate passes. 200 with Pulls.AutoMerge.",
    // Rows: measured at most 95 R / 28 W past the floor (rows, system and api suites, 2026-12-20: api-2 95/28), and a quarter more.
    rows: { read: 130, written: 37 },
  },
  {
    aspect: "merge",
    method: "DELETE",
    path: "/pulls/:number(\\d+)/auto-merge",
    movesRoots: true,
    accepts: merging,
    subrequests: 1,
    summary:
      "Turn off auto-merge (its enabler, or pulls:write), and take the pull out of the merge queue it entered (MANUAL). 204, also when it was off.",
    // Rows: measured at most 80 R / 20 W past the floor (rows, system and api suites, 2026-12-20: api-2 80/20), and a
    // quarter more; and leaving the queue besides, as DELETE /pulls/:n/queue declares it.
    rows: { read: 280, written: 69 },
  },
];

export { MERGE_ROUTES, REBASE_COMMITS };

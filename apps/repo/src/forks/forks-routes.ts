// The forks aspect's routes. Object routes are within the Repo DO: the parent's snapshot
// and refs page (repo's own calls) and its list. The service route is RepoService's create.
import {
  anonymous,
  FRONTS,
  job,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";
import { MAX_NAMED } from "../lfs/lfs-routes.ts";
import { REBASE_COMMITS } from "../merge/merge-routes.ts";
import { MAX_CHECKS } from "../protection/protection-routes.ts";
import { MAX_TRACKING } from "../pulls/pulls-routes.ts";

/** Most refs a snapshot or a copy step carries; `forks/copy-refs` pages the rest. */
const MAX_REFS_PAGE = 1000;
/** Most packs a snapshot lends (the ledger's call bound). A repack keeps a live list far smaller. */
const MAX_LENT_PACKS = 1000;
/** Pulls a base marks in one call: one transaction each, no subrequest. */
const HEAD_GONE_STEP = 100;
/** The most of a fork's pull requests looked through for those that let maintainers push. */
const MAX_ALLOWING = 100;

/** A front creating for its caller, on the caller's seal (RepoService passes it on to the parent). */
const CREATE = service(["api", "mcp", "web"], "create");
/** repo's own call to a parent, for a fork's copy step. */
const FORK = service(["repo"], "fork");
const COLLAB = service(FRONTS, "collab");
/** Its owner's Tenant, as it tells a repository of a role that changed. */
const TENANT = service(["repo"], "roles");

const FORKS_ROUTES: readonly Route[] = [
  {
    aspect: "forks",
    method: "POST",
    path: "/forks/snapshot",
    accepts: [CREATE],
    subrequests: 1,
    // One row read for each ref and pack it lists: 45 read at 10 refs and 10 packs, 2,024 at 1,005
    // refs and 1,000 packs; 11 written at both (forks.test.ts, "snapshots a parent").
    rows: {
      read: 50,
      written: 15,
      each: { read: 1, written: 0, most: MAX_REFS_PAGE + MAX_LENT_PACKS },
    },
    summary:
      "In the parent, for RepoService's create: the caller may read it (can()); joins the network, records the fork and repo.forked, answers {networkId, parentId, defaultBranch, description, visibility, refs, after, packs}: the first 1000 heads and tags (or the default branch alone), the live packs, and the visibility the fork takes. 409 over 1000 live packs.",
  },
  {
    aspect: "forks",
    method: "GET",
    path: "/forks/above",
    accepts: [service(["repo"], "codespace-use")],
    subrequests: 0,
    summary:
      "For the owner's Tenant (org-codespaces): {above}, the repository this one was forked from and the one its forks all come from (≤2, each once); none for one that's no fork.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "forks",
    method: "GET",
    path: "/forks/refs",
    accepts: [FORK],
    subrequests: 0,
    summary:
      "In the parent, for a fork's copy step (?fork=<id>&after=<ref>&visibility=<the fork's>): ≤ 1000 refs after `after` (heads and tags kept), the last name looked at (null: no more), and the live packs. 404 for a repository it never forked; 403 when the fork is more widely read than this repository now (made private mid-copy).",
    // The snapshot's page past `after`: the same reads (refsAfter, then the live packs), a row for
    // each ref and pack it lists, as measured for /forks/snapshot (2,024 read at both caps).
    rows: {
      read: 30,
      written: 0,
      each: { read: 1, written: 0, most: MAX_REFS_PAGE + MAX_LENT_PACKS },
    },
  },
  {
    aspect: "forks",
    method: "POST",
    path: "/forks/lend",
    accepts: [FORK],
    subrequests: 2,
    summary:
      "In a pull's head repository (or a fork's parent), for the other's read ({base, networkId, visibility, reader, track?, ref?} → {keys, tip?, packs?}): its live pack keys, for one grant over both. 403 when it isn't in that network; 422 when the borrower's visibility is wider than its own (a loan never shows objects to more readers). Checked on every loan, never cached, and only while `reader` (merge-upstream's caller, or a pull's author) reads it here: can() for them, the Tenant's role 1 and an agent's home grant 1; 403 `unreadable` otherwise. `track`: a branch the base opens or reopens a pull from; its pushes then tell the base (forks/sync-outgoing), and `tipBy` answers who last moved it. `ref`: a branch whose tip it answers, with its packs whole (merge-upstream).",
    // Its live packs, a row each, ≤ MAX_LENT_PACKS (409 past it); a tracked branch is one row written.
    rows: {
      read: 20,
      written: 4,
      each: { read: 1, written: 0, most: MAX_LENT_PACKS },
    },
  },
  {
    aspect: "forks",
    method: "POST",
    path: "/forks/readers",
    accepts: [FORK],
    subrequests: 1,
    summary:
      "In a pull's head repository, for a base following its push ({readers: [{accountId, ownerId}] ≤ 64, branch?} → {readers, tip?}): those who read it here now, and `branch`'s tip here now (null: gone), so the base never follows a push its branch has since moved past. Everyone for a public repository; the owner and the owner's agents; else the Tenant's roles 1. A pull follows its head only while its author reads it (hardening M1).",
    // The readers' roles are the Tenant's (one call), and a branch's tip one row: nothing grows here.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "forks",
    method: "POST",
    path: "/forks/maintained",
    accepts: [FORK],
    subrequests: 2,
    summary:
      "In a fork's parent, for a push to the fork by someone with no write there ({fork, branch, caller} → {pull: {number, act} | null}, Forks.Maintained): the open pull request from that branch whose author lets this repository's maintainers push to it, and the act that let them, when the caller may write all of this one: can(contents:write) ≤2 on the caller's own claims, with no limit to some branches or folders. Null otherwise, whatever the reason. Asked at each write and never kept.",
    // The fork's row, the rules, the branch's pulls with their issues, newest first to the first that lets
    // them, and its act.
    rows: { read: 40, written: 0 },
  },
  {
    aspect: "forks",
    method: "GET",
    path: "/forks/allowed",
    accepts: [FORK],
    subrequests: 0,
    summary:
      "In a fork's parent, for the fork (?fork=<id> → Forks.Allowed): the open pull requests whose author lets this repository's maintainers push to their branch there, by number, newest first, of the newest 100 that ever did. None for a repository it never forked.",
    // An index row, its pull and its issue for each of the 101 looked through.
    rows: { read: 10 + 3 * (MAX_ALLOWING + 1), written: 0 },
  },
  {
    aspect: "forks",
    method: "GET",
    path: "/forks/allowing",
    accepts: [principal, COLLAB],
    subrequests: 3,
    rows: { read: 20, written: 0 },
    summary:
      "In a fork, for its administrators (→ Forks.Allowed): the open pull requests that let its parent's maintainers push to a branch here (can.ts throughPull). can(members:admin) ≤2, then its parent asked, 1, each time and kept nowhere. None for a repository that isn't a fork, or whose parent is gone.",
  },
  {
    aspect: "forks",
    method: "GET",
    path: "/forks/upstream",
    accepts: [anonymous, principal, job, COLLAB],
    subrequests: 4,
    // can()'s roles and grants, the network row, the branch's ref, and the grant's live packs
    // (kept few by repacking): nothing written.
    rows: { read: 30, written: 0 },
    summary:
      "In a fork (?branch= → {parentId, branch, counts: {ahead, behind} | null}): how the branch stands against its parent's. can(contents:read) ≤2, the parent's loan of its keys and tip 1 (only while the caller reads the parent), the engine's compare 1 (none when the tips are the same). `counts` null where the caller can't read the parent or is signed out, or either has no such branch; 422 not a fork.",
  },
  {
    aspect: "forks",
    method: "POST",
    path: "/forks/merge-upstream",
    movesRoots: true,
    accepts: [principal, COLLAB],
    subrequests: 11,
    // It reads the fork's pack list as a push does: once cold and once after its own listing writes
    // packs (the kept list, packs-sql.ts selectPacks), about 2 rows a listed pack for a fast-forward
    // and 3 for a merge commit's pack, which repacks keep few. Each pack the parent lends that the
    // fork doesn't list yet is listed and held, ≤ MAX_LENT_PACKS. Measured (forks-upstream-rows.test.ts):
    // 101 read / 51 written a fast-forward with 2 listed and 1 new, 499 / 55 with 200 listed, 6,089 /
    // 5,041 with 2 listed and 999 new; a merge commit 116 / 54 with 2 listed, 712 / 54 with 200.
    rows: {
      read: 800,
      written: 70,
      // Or a file in Git LFS that the commits carried name, or a check the branch's rule requires.
      each: {
        read: 7,
        written: 6,
        most: MAX_LENT_PACKS + MAX_NAMED + MAX_CHECKS,
      },
    },
    summary:
      "In a fork ({branch} → {mergeType, branch, parentId}), GitHub's merge-upstream: bring the branch up to its parent's. can(contents:write on the branch) ≤2, the parent's loan of its keys and tip 1 (only while the caller reads the parent), the ledger's borrow of packs not listed yet 1, a path-limited writer's dry run of the change's paths ≤1 (and for a branch it creates, where that leaves the default branch 1), the payer's reserve 1, the engine's merge 1, the push hooks' ≤3. A branch that requires linear history takes no merge commit (409). \"none\" when it has them, \"fast-forward\" when it moved or was created there (the fork had no such branch), \"merge\" when it had diverged and a merge commit joins them; 409 on conflicts (nothing changes) or a branch that moved meanwhile, 422 not a fork or no such branch upstream.",
  },
  {
    aspect: "forks",
    method: "POST",
    path: "/forks/update-branch",
    movesRoots: true,
    accepts: [principal, COLLAB],
    subrequests: 33,
    // merge-upstream's reads of the fork's pack list, and update-branch's landing. `each`: a pack the base
    // lends that the fork doesn't list yet (merge-upstream's), a commit a rebase replays (3 / 3), or a check the branch's rule requires (4 / 0).
    rows: {
      read: 800,
      written: 100,
      each: {
        read: 7,
        written: 6,
        most: MAX_LENT_PACKS + REBASE_COMMITS + MAX_NAMED + MAX_CHECKS,
      },
    },
    summary:
      "In a pull's head repository, a fork ({branch, base: {repoId, branch}, method?: merge|rebase, expected?} → {oid, method}): what the base's PUT /pulls/:n/update-branch answers a front to ask for here, as the same caller. The base's branch brought into this one, judged as the caller's push of it, as update-branch is; nothing the base said is taken as fact. can(contents:write on the branch, a rebase's as a force push) ≤5 (someone a pull request lets push there: its parent asked 1, its author's access ≤2), the base's loan of its keys and its branch's tip 1 (only in the network, while the caller reads the base, and never to a repository more widely read), the ledger's borrow of packs not listed yet ≤1, a path-limited writer's second dry run ≤1 (what the base brings is held to their paths too), then update-branch's own ≤25. 403 someone who can't push here or can't read the base; 422 a head that isn't `expected`, nothing new on the base, a conflict, a base outside the network; 409 the branch moved, or this repository's visibility changed, meanwhile.",
  },
  {
    aspect: "forks",
    method: "POST",
    path: "/forks/synchronized",
    accepts: [FORK],
    subrequests: 0,
    summary:
      "In a base, from a head repository whose branch moved ({head, ref, before, after, forced, act} → {open}): its open pulls from that branch follow it in one queued forks/follow, each while its author still reads the head (hardening M1), as a push here would move them (the outdate and the compute queued). A deleted branch (`after` all zeros) closes them, in merge/head-gone. `open` 0 tells the head to forget this base.",
    // The open pulls from the branch (≤ MAX_TRACKING), a pull and its issue read each, then one
    // queued forks/follow: 10 read and 6 written with one in repo's suite.
    rows: {
      read: 10,
      written: 10,
      each: { read: 2, written: 0, most: MAX_TRACKING },
    },
  },
  {
    aspect: "forks",
    method: "POST",
    path: "/forks/head-gone",
    accepts: [FORK],
    subrequests: 0,
    summary:
      "In a base, from a head repository that was deleted, or restored ({head, live, seq, packs, by} → {marked, more}; `by`, who did it, is named on each pull's head_ref_deleted or head_ref_restored; `seq` is its own event that did it, and one older than the last heard changes nothing). Its pulls are marked head-gone (pulls.head_deleted) or cleared (pulls.head_restored), ≤ 100 a call; `more` asks the head to call again. Once a deleted one's last pull is marked, forks/adopt borrows `packs` in the ledger, stores, a pull a step, only what each head reaches beyond this repository and within a copy's limits, then releases them: none is listed here. A restored one's pulls ask for a copy of what isn't stored.",
    // Each pull marked (or cleared) writes its mark, its event and its act: about 49 read and 14
    // written for one pull past the floor in repo's suite, taken as each pull's, ≤ HEAD_GONE_STEP a call.
    rows: {
      read: 40,
      written: 10,
      each: { read: 50, written: 15, most: HEAD_GONE_STEP },
    },
  },
  {
    aspect: "forks",
    method: "POST",
    path: "/forks/parent-told",
    accepts: [FORK],
    subrequests: 1,
    summary:
      "In a fork, deleted or not, from the repository it was forked from, which isn't public and was deleted, restored or purged ({parentId, ownerId, name, stands, seq, until, org?: {id, by}} → {goes}). A public fork stays. A live private one is deleted before this answers, restorable only with its parent; forks/with-parent brings it back, or purges it, and tells its people. `goes`: whether it goes for good if its parent does. `org`: its organization was, with who deleted it, and a fork inside that organization is left to its own Tenant. `seq` numbers the parent's tellings, and one no newer than the last heard changes nothing. Who has work open here and reads it, the Tenant's roles 1. 404 once it's gone, or before it's made.",
    // The newest 200 open issues and pull requests, for whose they are, then what a delete writes.
    rows: { read: 700, written: 60 },
  },
  {
    aspect: "forks",
    method: "POST",
    path: "/forks/owner-stands",
    accepts: [TENANT],
    subrequests: 0,
    summary:
      "From its organization's Tenant, as the organization is deleted or restored ({org, at, deletion: {by, until} | null}): its private forks outside the organization go with it, or come back, through forks/tell-forks. `at` no newer than the last heard changes nothing. The repository itself stays as it is. 204.",
    rows: { read: 20, written: 8 },
  },
  {
    aspect: "forks",
    method: "GET",
    path: "/forks/going",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Of a deleted repository, for whoever may restore it: {count, more, first, visibility}, the private forks that go for good if it does, and the first 3 by id; and its own visibility. can(members:admin) ≤2.",
    // Its forks, a row each, at most 1,001.
    rows: { read: 1_030, written: 0 },
  },
  {
    aspect: "forks",
    method: "GET",
    path: "/forks",
    accepts: [anonymous, principal, job, COLLAB],
    subrequests: 2,
    summary:
      "The direct forks the caller may see (public, or its own; every one, with `every`, for a private repository's owner as themselves, whom its organization's Tenant names), newest first: ?per_page (≤ 100), ?cursor from the last page's `next`. Keyset on (created_at, repo id). allows(contents:read).",
    rows: { read: 10, written: 0 },
  },
];

const FORKS_SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "forks",
    method: "POST",
    path: "/forks",
    accepts: [CREATE],
    subrequests: 6,
    summary:
      "Fork ({parent: {id}, owner: {id}, name, defaultBranchOnly?} → 202 {repoId, name, owner, parentId, networkId}, with its parent's visibility): D1 claims the name, the payer's Tenant reserves the slot, the parent snapshots (on the caller's seal), the network's ledger borrows its packs, the fork's RepoDomain constructs with them, D1 settles. The refs past the first 1000 copy by themselves. 422 name taken, told only to a caller the owner's Tenant lets create there; 403 another's account or over the limit, 404 no such owner or parent.",
  },
];

export {
  FORK,
  FORKS_ROUTES,
  FORKS_SERVICE_ROUTES,
  HEAD_GONE_STEP,
  MAX_ALLOWING,
  MAX_LENT_PACKS,
  MAX_REFS_PAGE,
};

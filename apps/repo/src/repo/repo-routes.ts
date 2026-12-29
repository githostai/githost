// Every route the Repo Domain serves. Paths are within the
// repository's object, `r<repoId>`. The edge reads the claims once and checks `aud`; then a Repo not
// constructed, or deleting, answers 404 to everything but `POST /`.
//
// Bounds: can() asks the payer's Tenant once (`GET /reach/role`) for anyone but a person who owns the
// repository and an anonymous reader; an agent's grant version is read inside that call. So a route
// that authorizes a principal counts 1. The sagas a route starts run later, from the alarm, one
// message per pass, each within its own bound (repo-actor.ts).
import {
  anonymous,
  FRONTS,
  job,
  mod,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";
import { MAX_CHECKS } from "../protection/protection.ts";

/** A front (api, mcp, web) calling for the caller on its seal: S(front, "collab"). */
const COLLAB = service(FRONTS, "collab");

/** A program's start, from its person's Account, acting for them (repo/program.ts): S(auth, program). */
const PROGRAM = service(["auth"], "program");

/** RepoService's `/repos`: no Domain addressed until the repository exists. */
const REPO_SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "repo",
    method: "GET",
    path: "/-/vis/:owner/:name",
    accepts: [anonymous],
    subrequests: 1,
    summary:
      'The visibility beacon ({public: true, repoId} or {public: false}): forwarded to the cache-enabled Beacon entrypoint (1), whose own invocation makes BEACON_SUBREQUESTS on a miss. Only "public" is kept (max-age 60, tag repo:<id>); anything else is no-store.',
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/repos",
    accepts: [
      service(["api", "mcp", "web"], "create"),
      service(["api"], "acceptance"),
      service(["api"], "admin"),
      PROGRAM,
    ],
    subrequests: 5,
    summary:
      "Create ({owner: {id}, name, visibility?, description?, template?} → 201 {repoId, name, owner}): a template, when one is named, is asked first, as the caller (1), so its refusal (404, 422) takes no name; D1 claims the name, the payer's Tenant reserves the slot, RepoDomain constructs (and queues the slot's settle), D1 settles the row. 422 name taken, 409 a deleted repository holds it (restorable_until), each told only to a caller the owner's Tenant lets create there (1, in place of the reserve); 403 a caller the owner's Tenant doesn't let create there (an org's members may; it checks in the reserve, no call of its own) or over the limit, 404 no such owner. From a program's start, `cause` is its person's press, which the audit entry joins.",
  },
];

const REPO_ROUTES: readonly Route[] = [
  // repo
  {
    aspect: "repo",
    method: "POST",
    path: "/",
    accepts: [service(["repo"], "construct")],
    subrequests: 1,
    summary:
      "Construct (RepoService's create, after the Tenant reserved and D1 claimed the name). 201, or 409 once constructed. The body must name this object. Its facts reach the owner's Tenant before the 201 (1), so the repository reads at once.",
    // Measured in the package's own tests (GITHOST_ROW_METER=1, tests/system/rows-from-units.ts).
    rows: { read: 10, written: 5 },
  },
  {
    aspect: "repo",
    method: "GET",
    path: "/made",
    accepts: [service(["repo"], "construct")],
    subrequests: 0,
    summary:
      "Whether the act ?act= made this repository (RepoService's create, where a program's start asks again for a name that's taken): {made}, from the entry its making left in the audit log.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/roles/forget",
    accepts: [service(["repo"], "roles")],
    subrequests: 0,
    summary:
      "The owner's Tenant, when a role there changes: the answers held from it go, so a removal or a lowered role holds on the next read. 204.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/roles/changed",
    accepts: [service(["repo"], "roles")],
    subrequests: 0,
    summary:
      "The owner's Tenant, when a collaborator was added, changed or removed here ({accountId, from, to, by, at}): the event `members.added`, `.edited` or `.removed`, which the repository's webhooks and hooks hear and no feed shows. Once for each change, so a retry says nothing more. 204.",
    // The newest 100 events, for one told before, then the event's own write and its queued sends.
    rows: { read: 150, written: 8 },
  },
  {
    aspect: "repo",
    method: "GET",
    path: "/agent-work/:agentId(\\d+)",
    accepts: [service(["repo"], "agent-work")],
    subrequests: 0,
    // 20 read beside a few (rows-from-units, comment 1374 on #220). It reads every pull request the agent
    // armed and every queue entry it made, which tests/system/rows.json's `grows` says.
    rows: { read: 40, written: 0 },
    summary:
      "For an agent's home, whose page says what a stopped agent had going: {merging, pulls, running, runs}: the pull requests it has set to merge by themselves (auto-merge, or a place in a merge queue) and the CI runs it started that haven't finished, at most 20 of each named.",
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/hand-back",
    accepts: [service(["auth"], "retire")],
    subrequests: 1,
    summary:
      "auth's retire saga, for a retired agent ({agentId, ownerId, to: {accountId, ownerId, chain}, above?}): its assignments, review requests and its open pull requests go to `to`, its creator, at most 25 of each, each event naming the agent (handedFrom), done with the role the Tenant gives `to` here (1). Where `to` may not be assigned here, `above`, the person at the head of its chain, takes them; where neither may, the agent is only taken off. {handed, above, unreached, more}: visit again while more.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "repo",
    method: "GET",
    path: "/",
    accepts: [anonymous, principal, job, mod, COLLAB],
    subrequests: 3,
    summary:
      "The repository and the caller's permission, whether they're inside, whether they watch it, whether it keeps a record, how many forks the caller's list shows (forks_count: the public ones, one row, and the caller's own private ones, ≤ 100 by index; or every private one for a private repository's owner, among its newest 100, which may ask the organization's Tenant who owns it), how many watch it (one row), the copy of a GitHub repository's issues made here if there is one (one row, and who began it), and for an administrator the payer's usage. Not-found for a caller who can't read it.",
    rows: { read: 214, written: 0 },
  },
  {
    aspect: "repo",
    method: "PATCH",
    path: "/",
    accepts: [principal, COLLAB],
    subrequests: 6,
    summary:
      "Edit the name, description, homepage, default branch, visibility or settings (admin; the description, homepage, topics and how pull requests merge alone, maintain, unless it's archived; or the description, homepage and topics alone, by the owner's agent that made it, writing there, while the owner's Tenant says it's still its own, 1). A rename claims the name in D1's directory first: 422 when the owner already has a repository by it. Hidden from some who could read it (a narrower visibility, its wiki off, or its statuses for its people again), the owner's Tenant is told before the answer (1), so no listing or search shows them what it hid. Made private or internal, its wiki is told before the answer: 503 with Retry-After if it couldn't be (the edit holds, and the wiki hears within seconds). A new default branch's .githost/mods/ is registered as a push of it would be (the engine and the hooks leaf): 422 when one doesn't load.",
    // Most 33 R and 23 W past its request's floor (2026-12-19), and a fifth: an administrator's rare
    // change, none of it growing. 9 W are the repository's row and its audit entries; the rest its
    // event, its act, and the steps it queues.
    rows: { read: 40, written: 28 },
  },
  {
    aspect: "repo",
    method: "DELETE",
    path: "/",
    accepts: [principal, COLLAB],
    subrequests: 4,
    summary:
      "Delete (admin; or the owner's agent that made it, writing there, while the owner's Tenant says it's still its own, 1): 204 at once, its wiki told first (503 with Retry-After if it couldn't be), and the owner's Tenant (1), so no listing or search shows it after. Restorable for 90 days (POST /restore), then purged; the name stays held meanwhile.",
    // Measured in the package's own tests (GITHOST_ROW_METER=1, tests/system/rows-from-units.ts).
    rows: { read: 60, written: 40 },
  },
  {
    aspect: "repo",
    method: "DELETE",
    path: "/own",
    accepts: [principal, COLLAB],
    subrequests: 4,
    summary:
      "Delete, as `DELETE /` does, only as the agent that made it, while it's still its own: 403 for anyone else who may read it, an administrator too. MCP's delete_repository.",
    rows: { read: 60, written: 40 },
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/restore",
    accepts: [principal, COLLAB],
    subrequests: 4,
    summary:
      "Restore a deleted repository within its window (its owner, an owner of its organization, or whoever deleted it while they're still an admin of it): the payer reserves its slot, then it's live again, and its owner's Tenant (1) and the directory (1) hear it before it answers, so it reads at once. 409 while the delete is still settling; 404 once purged.",
    // Measured in the package's own tests (GITHOST_ROW_METER=1, tests/system/rows-from-units.ts).
    rows: { read: 90, written: 40 },
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/purge",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Purge a deleted repository before its window ends (its owner or its organization's, themselves, signed in, on a full-access token or in an app they connected: 403 `sign-in-required` for an agent or a fine-grained token). `{name}`, when given, is what its caller confirmed: 409 when it names another. 202, recorded as repo.purged; its name is freed when the purge's parts finish.",
    // Measured in the package's own tests (GITHOST_ROW_METER=1, tests/system/rows-from-units.ts).
    rows: { read: 60, written: 30 },
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/org-removed",
    accepts: [service(["auth"], "org-removed")],
    subrequests: 1,
    summary:
      "From the Account of the organization that pays for it, once nobody can restore that organization ({org, at} → {answer: going | not-its}): deleted if it's live, and its purge begun, in one act by nobody. Its own Tenant has to say that the deletion at `at` stands and is over (1), or it's 409 and nothing changes. not-its: another account pays for it now. 404 once it's gone.",
    rows: { read: 90, written: 60 },
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/pitr",
    accepts: [service(["api"], "admin")],
    subrequests: 0,
    summary:
      "{at} | {bookmark}: point-in-time recovery (a site administrator, through api): the next session starts at that moment. 200 {bookmark, undo, was}, `was` what it is now, for /pitr/ended; 422 when the storage refuses the moment (no history, past 30 days) or it changed hands since; 503 pitr-waiting for a time asked while the audit log's last entries are on their way to its owner's Tenant, for at most 5 minutes. Served whatever the repository's state.",
    // Measured in the package's own tests (GITHOST_ROW_METER=1, tests/system/rows-from-units.ts).
    // Its counters are read whole, a row for each table that numbers its own: about 45. Then at most 100 each of
    // its forks, its branches heading pulls elsewhere (the branch too) and its Projects: 531, measured.
    rows: { read: 700, written: 5 },
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/pitr/restart",
    accepts: [service(["api"], "admin")],
    subrequests: 0,
    summary:
      "End this session after /pitr, so the next request opens the recovered one. The call always fails.",
    // Declared from reading, not measured: it ends its own object, so no test can count what comes
    // back. It reads only what its guard does (the repository's row) and writes nothing.
    rows: { read: 5, written: 0 },
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/pitr/ended",
    accepts: [service(["api"], "admin")],
    subrequests: 1,
    summary:
      "{at, ownerId, name, was}: after /pitr/restart, on the recovered repository: it takes the name the directory has, is read by no more people than `was` (from POST /pitr) or its owner's Tenant (1) has it, and starts its streams over, telling its owner's lists all of itself again, and its forks, the repositories with pulls from it and its Projects (as `was` names them) how it stands, with nothing it numbers next under a number it had given. 200 {keptNarrower}; again for the same recovery, it changes nothing. 422 changed-hands where it had another owner then, 404 where it wasn't there: undo the recovery.",
    // Each counter is raised by its name, which nothing indexes: at most about 45 tables by 45 rows, and
    // the schema's own to find them. Then each fork, branch and Project `was` names, at most 100 of each: 1,950
    // read and 1,262 written with them all, measured. It doesn't grow with the repository.
    rows: { read: 3400, written: 1400 },
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/transfer",
    accepts: [
      principal,
      service(["api", "mcp", "web"], "transfer"),
      service(["auth"], "retire"),
    ],
    subrequests: 7,
    summary:
      "Transfer to a new owner: a person who administers it, to an account they may create repositories in (judged here, with the new payer's reserve), or auth's retire hand-back. Reserves at the new payer when it changes, then moves the directory row: 409 when the new owner has a repository by this name or isn't a live account, or while workflow runs are unfinished. " +
      "A retire hand-back that collides is renamed `<name>-<agent>` (then -2 to -10) first: 4 more directory calls. A move from an owner it no longer has is a no-op.",
    // Measured in the package's own tests (GITHOST_ROW_METER=1, tests/system/rows-from-units.ts).
    rows: { read: 130, written: 92 },
  },
  {
    aspect: "repo",
    method: "GET",
    path: "/transfer",
    accepts: [principal],
    subrequests: 1,
    summary:
      "What a person's move would leave behind here, for its confirmation: webhooks, Actions secrets and variables, and branch rules anyone may skip by name (members:admin).",
    // Counts over each table at its limit: MAX_HOOKS 20, MAX_SECRETS 100, MAX_VARIABLES 500, MAX_RULES 100; and the role's.
    rows: { read: 20 + 100 + 500 + 100 + 10, written: 0 },
  },
  // events
  {
    aspect: "events",
    method: "GET",
    path: "/events",
    accepts: [principal],
    subrequests: 1,
    summary:
      "The repository's events after `after`, oldest first, as recorded (contents:write).",
    // Measured in the package's own tests (GITHOST_ROW_METER=1, tests/system/rows-from-units.ts).
    rows: { read: 10, written: 0 },
  },
  // refs
  {
    aspect: "refs",
    method: "GET",
    path: "/log",
    accepts: [
      anonymous,
      principal,
      job,
      service(["api"], "acceptance"),
      COLLAB,
    ],
    subrequests: 3,
    summary:
      "The ref log: `?before=` newest first (contents:read; `?until=` starts at a moment in ms, found by halves; `&actor=`, `&move=` and `&since=` keep only some, looking through 1,000 at most), `?after=` oldest first, or `?format=acceptance` (api's acceptance claim only): the whole log as the acceptance interface's JSON array, streamed in pages, whatever its size. What a later deletion or forced update took back has null ids for a reader who can't write (contents:write, asked when a page holds any: 1). In a public repository, saved work (ended/) is left out for a caller who can't write there: asked when there is any (1).",
    // An update is its row and whether its tip is kept, its act, and the pull request at its commit (2).
    // A moment is found in at most 54 rows.
    rows: { read: 75, written: 0, each: { read: 5, written: 0, most: 1000 } },
  },
  {
    aspect: "refs",
    method: "GET",
    path: "/refs",
    accepts: [anonymous, principal, job, COLLAB],
    subrequests: 2,
    summary:
      "Refs under `prefix`, by name, paged by `after` (contents:read), `contains=` only those whose name has it, `count=1` with how many in all; or, with `leads=<path>`, the branches and tags whose name the path starts with. In a public repository, saved work (ended/) is left out for a caller who can't write there: asked when there is any (1).",
    rows: { read: 50, written: 0 },
  },
  {
    aspect: "refs",
    method: "DELETE",
    path: "/refs",
    movesRoots: true,
    accepts: [principal, COLLAB],
    subrequests: 5,
    summary:
      "Delete `?ref=`, a branch or tag (contents:write, checked as a push of its deletion: protection's allow_deletions; a protected one asks the role first, then the rule: 2), then the push hooks as git's deletion (judgeWrite: ≤ 1 engine call and ≤ 2 hooks calls, none when no hook covers the ref). 422 for the default branch, for a ref that doesn't exist, and \"Cannot delete this protected branch\" for one a rule keeps; 409 when it moved meanwhile. The tip is kept, so POST /refs/kept/:seq/restore undoes it. 200 `{ref, oid, kept}`.",
    // Measured in the package's own tests (GITHOST_ROW_METER=1, tests/system/rows-from-units.ts).
    rows: { read: 70, written: 40 },
  },
  {
    aspect: "refs",
    method: "GET",
    path: "/refs/branches",
    accepts: [anonymous, principal, job, COLLAB],
    subrequests: 2,
    summary:
      "GitHub's branches, by name, each with whether a protection rule covers it (contents:read): `?name=` one (404 Branch not found), else a page `?page=&per_page=` (≤100) and whether another follows (`more`), `?protected=true|false` only those. In a public repository, saved work (ended/) is left out for a caller who can't write there: asked when there is any (1).",
    // A branch a row, and one more to know whether another page follows.
    rows: { read: 10, written: 0, each: { read: 1, written: 0, most: 100 } },
  },
  {
    aspect: "refs",
    method: "GET",
    path: "/refs/counts",
    accepts: [anonymous, principal, job, COLLAB],
    subrequests: 2,
    summary:
      "How many branches and tags (contents:read). In a public repository, saved work (ended/) is left out for a caller who can't write there: asked when there is any (1).",
    // Measured in the package's own tests (GITHOST_ROW_METER=1, tests/system/rows-from-units.ts).
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "refs",
    method: "GET",
    path: "/refs/kept",
    accepts: [anonymous, principal, job, COLLAB],
    subrequests: 1,
    summary:
      "Kept tips, newest first: what deletions and force pushes replaced, for 90 days. `?ref=` one ref's, `?deleted=1` deleted refs only; paged by `before` (contents:write: it lists what was taken back).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "refs",
    method: "GET",
    path: "/refs/kept/removed",
    accepts: [anonymous, principal, job, COLLAB],
    subrequests: 1,
    summary:
      "Removals of kept tips before they expired, newest first: who, when, and which ref's (null: every one's), never the ids. Paged by `before` (contents:write).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "refs",
    method: "POST",
    path: "/refs/kept/removals",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "Remove a commit for good, by the repository's administrator (members:admin): `{commit}`, its full id. 202 the removal, looking: a look at what's in the way follows as the repository's pack job. 409 while another is under way.",
    rows: { read: 10, written: 7 },
  },
  {
    aspect: "refs",
    method: "GET",
    path: "/refs/kept/removals/:id",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "A removal's state (members:admin): looking, shown (what's in the way, named), counting, ready (what confirming lets go of, named), confirmed, stopped, removing, refused or failed. 404 for no such removal.",
    rows: { read: 40, written: 0 },
  },
  {
    aspect: "refs",
    method: "POST",
    path: "/refs/kept/removals/:id/confirm",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "Confirm a ready removal, by the repository's administrator (members:admin), recorded with who: rounds let go of every kept tip, closed or merged pull and made object that holds the commit, then it's removed with the kept tips removed for good. 202; 409 unless ready.",
    rows: { read: 10, written: 7 },
  },
  {
    aspect: "refs",
    method: "DELETE",
    path: "/refs/kept",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "Every kept tip removed for good, by the repository's administrator (members:admin, 1): on the expiry pass, now, with reclaim due. 202 `{removed}`.",
    // 13 and 10, then up to four of a clone's covers dropped with the tips (CoverOps.dropAll: one ready and one
    // building, of each kind), at about 13 and 8 each: the system suite read 39 and wrote 25, by its rows two covers.
    rows: { read: 65, written: 42 },
  },
  {
    aspect: "refs",
    method: "DELETE",
    path: "/refs/kept/:seq(\\d+)",
    movesRoots: true,
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "One kept tip removed for good, by the repository's administrator (members:admin, 1), with reclaim due now: its commits are served by SHA until the packs are rewritten without them. `?name=` is its whole name; another for its seq is 404. 202 `{removed: 1}`.",
    // 13 and 10, then up to four of a clone's covers dropped with the tips (CoverOps.dropAll: one ready and one
    // building, of each kind), at about 13 and 8 each: the system suite read 39 and wrote 25, by its rows two covers.
    rows: { read: 65, written: 42 },
  },
  {
    aspect: "replication",
    method: "POST",
    path: "/retell",
    accepts: [service(["api"], "retell")],
    subrequests: 0,
    summary:
      "An administrator's ask, through api's `retell` seal once auth says they're a site administrator: the payer's Tenant is told every label, milestone, issue and pull request again as they stand, a page at a time from the queue (replication/retell). It's how a field new to the Tenant's lists and search is filled for what it already held. No event is recorded, so nobody is notified and nothing else changes; asked again while one waits, there's still one. 202 `{telling: true}`.",
    rows: { read: 10, written: 6 },
  },
  {
    aspect: "replication",
    method: "GET",
    path: "/retell",
    accepts: [service(["api"], "retell")],
    subrequests: 0,
    summary:
      "Whether the payer's Tenant is still being told, through api's `retell` seal: a page of a retell queued, or anything on the log it hasn't taken. 200 `{telling}`, false once it has taken everything.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "refs",
    method: "POST",
    path: "/refs/kept/expire",
    accepts: [service(["api"], "kept-expire")],
    subrequests: 0,
    summary:
      "`{before?}` (ms, at most now): an administrator's expiry, through api's `kept-expire` seal once auth says they're a site administrator. Every kept tip kept at or before it goes on the next pass, at once, and reclaim's scan is due now, so packs only they reached are released. 202 `{before, kept}`, kept counting the kept tips now.",
    // Measured in the package's own tests (GITHOST_ROW_METER=1, tests/system/rows-from-units.ts).
    rows: { read: 20, written: 15 },
  },
  {
    aspect: "refs",
    method: "POST",
    path: "/refs/kept/:seq(\\d+)/restore",
    movesRoots: true,
    accepts: [principal, COLLAB],
    subrequests: 13,
    summary:
      "Put a kept tip back at its ref (replacing what's there), or at a new `ref` (contents:write, checked as a push): can (1), a path-limited writer's only to a new ref and only a commit that has been a branch's or tag's tip here (403), then the push hooks as a push of that tip (pushhooks-write.ts judgeWrite: ≤ 1 engine call and ≤ 2 hooks calls, none when no hook covers the ref and it isn't the default branch). `name` is the kept tip's whole name; another for its seq is 404. 422 with the hooks' refusal.",
    rows: {
      read: 38,
      written: 22,
      // A check the branch's rule requires, looked up at the tip put back.
      each: { read: 4, written: 0, most: MAX_CHECKS },
    },
  },
];

export { REPO_ROUTES, REPO_SERVICE_ROUTES };

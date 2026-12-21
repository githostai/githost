// The pack jobs' route table entries (lib's route-table shape): RepoDomain's report route, and the
// githost-pack-jobs consumer that calls it. Only repo's own pack-jobs claim is accepted.
import { service, type Consumer, type Route } from "@githost/lib/route-table";

/** The service claim repo's consumer sends a report under: repo's own, for this purpose only. */
const PACK_JOBS = { iss: ["repo"], purpose: "pack-jobs" } as const;

/** An administrator's read of reclaim's state: api's, once auth has said they're a site administrator. */
const RECLAIM_STATE = { iss: ["api"], purpose: "reclaim-state" } as const;

/** An administrator's ask for reclaim's next scan: api's, once auth has said they're a site administrator. */
const RECLAIM_DUE = { iss: ["api"], purpose: "reclaim-due" } as const;

/** An administrator's connectivity check: api's, once auth has said they're a site administrator. */
const CHECK = { iss: ["api"], purpose: "check" } as const;

/** RepoDomain's `/packs/jobs/:job_id`, `/packs/reclaim` and `/packs/check`. */
const PACKS_OBJECT_ROUTES: readonly Route[] = [
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/jobs/:job_id",
    accepts: [service(PACK_JOBS.iss, PACK_JOBS.purpose)],
    subrequests: 0,
    summary:
      "A Container job's report (PackJobReport → {job_id, state}), from repo's githost-pack-jobs consumer: recorded on a running job, with packs/swap enqueued; a repeat or a late report answers the state it finds. 404 a job this repository never started.",
    rows: { read: 10, written: 9 },
  },
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/reach-changed",
    accepts: [service(PACK_JOBS.iss, PACK_JOBS.purpose)],
    subrequests: 0,
    summary:
      "The engine found the reachable set it was given changed since its scan stored it (ReachChanged → {scans}), from repo's githost-pack-jobs consumer: a scan is due, once for a set in force, and a repeat or an older set changes nothing.",
    rows: { read: 8, written: 4 },
  },
  {
    aspect: "packs",
    method: "GET",
    path: "/packs/reclaim",
    accepts: [service(RECLAIM_STATE.iss, RECLAIM_STATE.purpose)],
    subrequests: 0,
    summary:
      "Reclaim's state (Packs.ReclaimState): the first 200 listed packs with what the last scan found in each, the totals, when the next step is due, the job under way, and why reclaim does what it does next or nothing. An administrator's, through api's `reclaim-state` seal.",
    // About 3 rows for each listed pack (tests/system/rows.json's `grows`): 130 holds about 35,
    // what merges keep a busy repository's list near.
    rows: { read: 130, written: 0 },
  },
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/reclaim",
    accepts: [service(RECLAIM_DUE.iss, RECLAIM_DUE.purpose)],
    subrequests: 0,
    summary:
      "An administrator's ask for reclaim's next step now, through api's `reclaim-due` seal: it marks reclaim due and changes nothing else, so the next scan looks at every pack, and a rewrite follows when the scan finds one due. 202 with reclaim's state (Packs.ReclaimState) as it then stands.",
    // Its mark, then reclaim's state: 14 read with 3 packs listed, and 3 more for each listed pack
    // (storage-rows.test.ts; tests/system/rows.json's `grows`), so 130 holds about 35.
    rows: { read: 130, written: 10 },
  },
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/check",
    accepts: [service(CHECK.iss, CHECK.purpose)],
    subrequests: 0,
    summary:
      "An administrator's connectivity check, through api's `check` seal: recorded as the repository's pack job and its start enqueued (packs/check). 202 {id, running}; 200 {id: null, empty} for a repository that stores nothing; 409 while another pack job runs or the repository is being deleted.",
    // Whether any pack is listed, the job running, and the job and its two messages written: 7 read
    // and 9 written however many are listed (storage-rows.test.ts).
    rows: { read: 15, written: 15 },
  },
  {
    aspect: "packs",
    method: "GET",
    path: "/packs/check/:id",
    accepts: [service(CHECK.iss, CHECK.purpose)],
    subrequests: 0,
    summary:
      "A check's state (Packs.CheckState): 202 {id, running} until its report swaps, then 200 with the engine's answer {objects, roots, missing_total, complete, missing, set_apart_total, set_apart, names}, names counting the walked trees' entries a push is now refused for, by kind (dot_git, linked_gitmodules, too_long, other), never a name,, or {id, error}. 404 for an id that isn't a check of this repository.",
    // The job's row: 2 read (storage-rows.test.ts).
    rows: { read: 5, written: 0 },
  },
];

/** The githost-pack-jobs consumer: one RepoDomain call per report, beside a stored one's get and delete. */
const PACKS_CONSUMERS: readonly Consumer[] = [
  {
    queue: "githost-pack-jobs",
    maxBatchSize: 10,
    subrequestsPerMessage: 3,
    summary:
      "The engine's pack-job reports: each to its repository's RepoDomain, POST /packs/jobs/:job_id; one too large for a message read back from R2 first and deleted once delivered. And a reachable set found changed (ReachChanged): POST /packs/reach-changed, one call.",
  },
];

/**
 * The most packs listed that a use reading the whole list is budgeted for: a push's start and commit
 * and a code read (their grants name the packs), a job's swap and the steps that plan one. The list
 * grows a pack a push and shrinks a merge at a time, and nothing holds it under this but merges: past
 * JobsOps.MAX_MERGE packs a merge goes ahead of any other job (noteRepack). So a use over its rows
 * with a list longer than this says merges fell behind, not that the use costs too much. Measured at
 * 85 at most beside four people pushing without a stop and a removal going (commit-removed's system
 * test, githost/githost#651); before merges went ahead, 1,370.
 */
const LISTED_MOST = 128;

/**
 * The most packs one merge takes, visible or hidden: the oldest of its plan first, and the next
 * merge takes the rest. Each is an index the engine opens and three rows its swap writes
 * (packs-actor.ts's rows for packs/swap), so a repository that piled up hundreds can't make one
 * job, or one swap, as large as its pile. Here, with LISTED_MOST, so the route tables can name it.
 */
const MAX_MERGE = 64;

export {
  CHECK,
  LISTED_MOST,
  MAX_MERGE,
  PACK_JOBS,
  PACKS_CONSUMERS,
  PACKS_OBJECT_ROUTES,
  RECLAIM_DUE,
  RECLAIM_STATE,
};

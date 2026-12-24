// The lfs aspect's routes: within the repository's object (LFS_ROUTES), and RepoService's
// (LFS_SERVICE_ROUTES), which the git Worker calls for git-lfs by the repository's name, and a surface
// calls to show a file. A caller is
// who git's own requests are (git-service.ts): the claims, the refusals and what a missing repository
// answers are the same, so git-lfs can learn nothing here that git couldn't.
import {
  FRONTS,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** The most files one batch may name; past it, 413, on which git-lfs asks for fewer (it asks for 100). */
const MAX_BATCH = 500;

/** The most missing files one push names (crates/engine lfs.rs MAX_NAMED). */
const MAX_NAMED = 10_000;

/** The most files one repository lends another in a call: the ledger's most in one borrow. */
const MAX_LENT = 1000;

const FETCH = service(["git"], "fetch");
const PUSH = service(["git"], "push");
/** A surface showing a file, on the claim it reads the repository's code with. */
const CODE = service(FRONTS, "code");
/** repo's own call from another repository in a fork network. */
const FORK = service(["repo"], "fork");

/** A front calling for the caller on its seal. */
const COLLAB = service(FRONTS, "collab");

const REFUSED = " A refusal is an answer, as git's are (Refused).";

/** A file's path within the object, by its SHA-256. */
const FILE_PATH = "/lfs/files/:oid";

const LFS_ROUTES: readonly Route[] = [
  {
    aspect: "lfs",
    method: "GET",
    path: FILE_PATH,
    accepts: [principal, COLLAB],
    subrequests: 2,
    summary:
      "How a file stands, for somebody who may write (contents:write, 1): {here: true, use: {branch, files, paths}}, where the default branch uses it (the engine's tree 1), `files` absent when githost couldn't tell; or {here: false, removed?: {at, by}}, who removed it.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "lfs",
    method: "DELETE",
    path: FILE_PATH,
    accepts: [principal, COLLAB],
    subrequests: 2,
    summary:
      "An administrator removes a file for good (members:admin, 1), recorded with who. 409 lfs-in-use, naming where, when the default branch uses it or githost couldn't tell (the engine's tree 1), unless ?in_use=true. Then 204, and nothing here answers with it from now. Its bytes are uncounted at once, and deleted from R2 once no address signed for it works, within a day, except while a fork still has it. 404 for one that isn't here.",
    rows: { read: 20, written: 15 },
  },
  {
    aspect: "lfs",
    method: "POST",
    path: "/lfs/batch",
    whileStopped: true,
    accepts: [FETCH, PUSH, CODE],
    subrequests: 7,
    summary:
      "{operation, files, ref?} → for each file (≤ 500, else 413) whether it's here, and for an upload the R2 key one that isn't goes to. An upload needs what a push does (can()'s calls: the Tenant's role, and for someone a pull request lets push to a fork's one branch, its parent asked 1 and its author's access ≤ 2), then its new bytes reserved together (1); a download needs read (1)." +
      REFUSED,
    rows: {
      read: 40,
      written: 12,
      each: { read: 7, written: 3, most: MAX_BATCH },
    },
  },
  {
    aspect: "lfs",
    method: "POST",
    path: "/lfs/verify",
    whileStopped: true,
    accepts: [PUSH],
    subrequests: 7,
    summary:
      "{oid, bytes, ref?} → {here}: a file git-lfs says it sent is looked for in R2 (1) and is here once it's found, whole. Needs what a push does." +
      REFUSED,
    rows: { read: 30, written: 6 },
  },
  {
    aspect: "lfs",
    method: "POST",
    path: "/lfs/read",
    accepts: [FETCH, CODE],
    subrequests: 2,
    summary:
      "{oid} → {key, bytes} of a file that's here, for RepoService to stream where R2 can't be read directly. Needs read; 404 for one that isn't here." +
      REFUSED,
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "lfs",
    method: "POST",
    path: "/lfs/write",
    whileStopped: true,
    accepts: [PUSH],
    subrequests: 6,
    summary:
      "{oid, ref?} → {key, bytes} of a file that's expected, for RepoService to write where R2 can't be written directly. Needs what a push does; 404 for one that isn't expected." +
      REFUSED,
    rows: { read: 30, written: 0 },
  },
  {
    aspect: "lfs",
    method: "POST",
    path: "/lfs/lent",
    accepts: [FORK],
    subrequests: 0,
    summary:
      "For another repository in its fork network ({networkId, borrower: {repoId, visibility}, ask: {named} | {since: {at, oid}}} → {files}): which of the files it names are here (≤ 1,000), or the next 1,000 that came after `since`, each with its key, for it to borrow. A deleted repository answers the first while it can be restored: a pull request from it keeps its files. 403 outside the network, or for a repository more widely read than this one.",
    rows: {
      read: 20,
      written: 0,
      each: { read: 2, written: 0, most: MAX_LENT },
    },
  },
];

const LFS_SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "lfs",
    method: "POST",
    path: "/lfs/batch",
    whileStopped: true,
    accepts: [FETCH, PUSH, CODE],
    subrequests: 3,
    summary:
      "git-lfs's batch, by the repository's name: the directory D1, RepoDomain /lfs/batch, and beside it who may know of the repository (1). Each file's address is signed here, with no call.",
  },
  {
    aspect: "lfs",
    method: "POST",
    path: "/lfs/verify",
    whileStopped: true,
    accepts: [PUSH],
    subrequests: 3,
    summary: "git-lfs's verify, by the repository's name: as /lfs/batch.",
  },
  {
    aspect: "lfs",
    method: "GET",
    path: "/lfs/file",
    accepts: [FETCH, CODE],
    subrequests: 4,
    summary:
      "?owner&name&oid: a file's bytes, where this instance can't sign an address in R2: as /lfs/batch, then R2's get (1).",
  },
  {
    aspect: "lfs",
    method: "PUT",
    path: "/lfs/file",
    whileStopped: true,
    accepts: [PUSH],
    subrequests: 4,
    summary:
      "?owner&name&oid&ref: a file's bytes sent through githost (≤ 100 MB), where this instance can't sign an address in R2: as /lfs/batch, then R2's put (1), which checks their SHA-256.",
  },
];

export {
  FILE_PATH,
  LFS_ROUTES,
  LFS_SERVICE_ROUTES,
  MAX_BATCH,
  MAX_NAMED,
  MAX_LENT,
};

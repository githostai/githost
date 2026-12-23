// The git aspect's route table entries (lib's route-table shape): RepoService's, which git calls,
// and RepoDomain's, which RepoService forwards to. Only git's service claims are accepted, for
// fetch or push.
import { COVER_UNFOLLOWED, FOLLOW_SUBREQUESTS } from "@githost/engine/flights";
import { service, type Route } from "@githost/lib/route-table";
import { MAX_NAMED } from "../lfs/lfs-routes.ts";
import { LISTED_MOST, MAX_MERGE } from "../packs/jobs-table.ts";

const GIT_FOLLOW = service(["repo"], "git-follow");
const GIT_ANY = [service(["git"], "fetch"), service(["git"], "push")];

/** RepoService's `/git/*`: the D1 resolve, then the repository's RepoDomain. */
const GIT_SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "git",
    method: "POST",
    path: "/git/refs",
    whileStopped: true,
    accepts: GIT_ANY,
    subrequests: 3,
    summary:
      "The advertisement (RefsRequest → RefsResult | Refused): the directory D1, then RepoDomain /git/refs, and beside it who may know of the repository (1: the facts, or its owner's Tenant).",
  },
  {
    aspect: "git",
    method: "POST",
    path: "/git/fetch",
    whileStopped: true,
    accepts: [service(["git"], "fetch")],
    subrequests: 5 + COVER_UNFOLLOWED + FOLLOW_SUBREQUESTS,
    summary:
      "A fetch (framed FetchHead → NDJSON FetchLines, then the pack): the directory D1, RepoDomain /git/fetch's plan, and beside it who may know of the repository (1); for a clone that waits for its cover, the cover's flight followed until its first byte (COVER_UNFOLLOWED: its opens, its R2 looks, part 0 and the part fetched ahead) and, when it ends before that byte, RepoDomain's plan again (1); then the engine: EngineService concat of the stored packs (1), which, with a clone's tail beyond its cover (EngineService asks EngineDomain for it), may fail or miss its deadline before its first byte and leave the clone to the build below; or, with no tail to be had or none planned, the build's head on a reader or EngineDomain, its spill to the second reader and its tries after a cut together (HEAD_CALLS), then the flight followed: the follow's opens (FOLLOW_OPENS), its reader asked of RepoDomain's /git/still-reads at each of READ_CHECKS_MS, one R2 GET a part (PARTS_MAX) and R2 HEADs once the engine forgets it (PART_LOOKS). Fixed in @githost/engine/flights, whatever the pack.",
  },
  {
    aspect: "git",
    method: "POST",
    path: "/git/receive",
    whileStopped: true,
    accepts: [service(["git"], "push")],
    subrequests: 44,
    summary:
      "A push (framed ReceiveHead, then the pack → one ReceiveLine): the directory D1 (1), RepoDomain /git/receive/start (1), and beside it who may know of the repository (1); a pack of at most 256 KiB is held, a larger one staged: RepoDomain /git/receive/stage (1), its 5 MiB parts to R2 (at most 20 under git's 100 MB body cap, MAX_PUSH_BODY) and the complete, or the abort (1); EngineDomain receive-pack, up to 3 times after a cut (3); push hooks, the leaf's /register and /push (≤ 2); RepoDomain /git/receive/commit (1). When a pack it was checked against was rewritten meanwhile, the engine, the hooks and the commit again (6), at most twice (RECEIVE_CHECKS). 44 at most, whatever the repository.",
  },
];

/** RepoDomain's `/git/*`: can()'s reach is the one call. */
const GIT_OBJECT_ROUTES: readonly Route[] = [
  {
    aspect: "git",
    method: "POST",
    path: "/git/refs",
    whileStopped: true,
    accepts: GIT_ANY,
    subrequests: 2,
    summary:
      "The refs a client sees, HEAD and repo's capabilities: read for upload-pack, write for receive-pack. In a public repository, saved work (ended/) is left out for a caller who can't write there: asked when there is any (1).",
    // A push reads a row for each earlier tip it's told of (selectEarlierTips): 23 past a thousand
    // moves of the default branch, some 45 at the most.
    rows: { read: 60, written: 4 },
  },
  {
    aspect: "git",
    method: "POST",
    path: "/git/fetch",
    whileStopped: true,
    accepts: [service(["git"], "fetch")],
    subrequests: 9,
    summary:
      "A fetch's plan and its pack grant (FetchHead → FetchPlan): stored packs to stream, the engine's call, or a refusal. Read is required. 1 call (can()'s reach), and a loan from each fork pull's head repository whose head it wants (≤ 8, git-fetch.ts MAX_LENT); except a fork pull's own run's: the engine asked whether this repository holds the wants no ref is at (1), the head's loan (1), and when that's refused, whether this repository holds the run's commit (1).",
    // What a stored pack answers reads 9 and writes nothing. The rest is a clone nothing stored can
    // serve: it asks for the cover the clones after it stream, its row, its heads' (a row for every
    // 20,000, cover-sql.ts HEADS_PER_PART) and the two messages that build it, once for each cover
    // however many clones wait. The most past the floor: 68 read, 8 written in the api suite, 46 and
    // 8 in the git suite; a quarter again for what varies.
    rows: { read: 100, written: 12 },
  },
  {
    aspect: "git",
    method: "POST",
    path: "/git/still-reads",
    whileStopped: true,
    accepts: [GIT_FOLLOW],
    subrequests: 2,
    summary:
      "Whether the reader a clone was planned for may still read ({reader} → {reads}): RepoService asks while it follows a long clone's pack. The Tenant's role (1), and an agent's grant at its home (1).",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "git",
    method: "POST",
    path: "/git/receive/start",
    whileStopped: true,
    accepts: [service(["git"], "push")],
    subrequests: 5,
    summary:
      "A push's start (ReceiveStart → ReceiveStarted): write and each ref authorized (the Tenant's role once; for someone a pull request lets push to a fork's one branch, its parent asked 1 and its author's access ≤2), the bytes reserved, the receive opened (and a page of expired ones swept), and the push granted.",
    // The grant names every pack listed, read once since the last write to the list.
    rows: { read: 10 + LISTED_MOST, written: 9 },
  },
  {
    aspect: "git",
    method: "POST",
    path: "/git/receive/stage",
    whileStopped: true,
    accepts: [service(["git"], "push")],
    subrequests: 1,
    summary:
      "A push's pack outgrew what RepoService holds (ReceiveStage → {uploadId}): its R2 multipart upload made, and recorded on the receive, which owns it until the commit (its expiry aborts it). 410 once the receive has ended.",
    // Its receive's key read and its upload recorded: 4 read, 1 written (storage-rows.test.ts).
    rows: { read: 10, written: 5 },
  },
  {
    aspect: "git",
    method: "POST",
    path: "/git/receive/commit",
    movesRoots: true,
    whileStopped: true,
    accepts: [service(["git"], "push")],
    subrequests: 7,
    summary:
      "A push's commit (ReceiveCommit → {report}, or {again}: a pack it was checked against was rewritten, nothing applied, and a grant to check it once more): when the engine found githost credentials, the owner's login (the directory, 1) and their hashes on githost-credential-leaked (one sendBatch, 1); the rest of the bytes reserved when the pack is bigger than its start reserved (the Tenant, ≤1); then the engine's answer checked, the refs applied with their CAS, the pack recorded and the settle enqueued, in one transaction. A push that put a register.ts in place whose hooks start named agents then asks whether each would start now (the directory 1, each owner's home ≤ 3), for a line on each that wouldn't. A refusal for githost tokens writes instead a placeholder for each (≤ 32, each with its 2 index entries: 96) and prunes expired ones (≤ 32, 96).",
    // A push to a branch with an open pull request reads the most: the pull, its revision, its issue
    // event and who follows it, on top of a plain push's 100 or so; measured at 178, and 252 beside
    // 144 branches and 48 pull requests, where the packs table it reads whole is longer.
    // And the pack list, read before the push's pack is listed and again after, to plan a merge (2
    // LISTED_MOST); a forced push or delete marks the hidden packs unknown, a scan of the list, which
    // nothing indexes (markUnknown, 1); and the merge's plan reads a row of pack_live for each merged
    // pack that kept duplicates (asPlanned's selectScanned, 1). The plan judges which side of the
    // reachable set each of its keys is on, about 4 rows a key, at most MAX_MERGE keys, and twice
    // where a hidden merge is planned first (nextMerge → unmixed → selectMergeSides). Measured at 590
    // with about 60 listed, in commit-removed's system test (githost/githost#651).
    // Its items are the files kept in Git LFS that the push names: each looked for, and missing or not.
    rows: {
      read: 280 + 4 * LISTED_MOST + 2 * 4 * MAX_MERGE,
      written: 200,
      each: { read: 2, written: 1, most: MAX_NAMED },
    },
  },
];

export { GIT_OBJECT_ROUTES, GIT_SERVICE_ROUTES };

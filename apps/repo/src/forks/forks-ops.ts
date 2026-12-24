// The forks aspect's operations.
//
// A fork is made in RepoService's `POST /forks` (forks-service.ts): the parent's snapshot (this
// module's snapshot, in the parent), the ledger's borrow, then construction with initFork (in the
// fork). Refs past the snapshot's first page come by `forks/copy-refs`, one page a step; a step
// that meets a pack the fork doesn't list yet borrows it first, so every ref it writes has its
// objects. No R2 object is copied.
import { failureLine } from "@githost/lib/failure-line";
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import { isAgentId } from "@githost/directory/read";
import type { Principal } from "@githost/lib/claims";
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { countItems } from "@githost/lib/row-meter-part";
import * as RecordEvent from "../events/record.ts";
import { storageKey } from "../git/git-fetch.ts";
import * as JobsOps from "../packs/jobs-ops.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../merge-queue/merge-queue-path.ts";
import * as PullsOps from "../pulls/pulls-ops.ts";
import { MAX_TRACKING } from "../pulls/pulls-ops.ts";
import * as EventsSql from "../events/events-sql.ts";
import * as PullsApplied from "../pulls/pulls-applied.ts";
import * as MergeHeadGone from "../merge/merge-head-gone.ts";
import * as LfsBorrow from "../lfs/lfs-borrow.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import { isStray } from "../packs/plan.ts";
import type * as Refs from "../refs/refs.ts";
import { recorded } from "../repo/acting.ts";
import { isEnded, ZERO_OID } from "../refs/refs.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as SavedOps from "../refs/saved-ops.ts";
import { allows, can, canAsCaller, canStill, subjectOf } from "../repo/can.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import { personOwner } from "../repo/person-owner.ts";
import type * as Pulls from "../pulls/pulls.ts";
import type * as Repo from "../repo/repo.ts";
import * as Forks from "./forks.ts";
import * as ForksAdopt from "./forks-adopt.ts";
import * as ForksCopy from "./forks-copy.ts";
import * as ForksSql from "./forks-sql.ts";

const HEADS = "refs/heads/";
const TAGS = "refs/tags/";

const invalid = (field: string, message: string): never => {
  throw new HttpError({
    status: 422,
    type: "validation",
    message: field + ": " + message,
  });
};

/**
 * A page of heads and tags after `after`: ≤ MAX_REFS_PAGE names looked at, and the last of them. Never
 * saved work: it stays where it was saved, and a fork would show it as its own. Nor a hidden pack no ref
 * reaches into (unmarked): the fork has no root for what it holds, and it would only stop its clones'
 * streams until a scan.
 */
function refsAfter(sql: SqlStorage, after: string): Forks.RefsPage {
  const rows = RefsSql.selectMany(sql, {
    prefix: "refs/",
    after,
    limit: Forks.MAX_REFS_PAGE,
    hideSaved: true,
  });
  const refs = rows.filter(
    (r) => r.name.startsWith(HEADS) || r.name.startsWith(TAGS),
  );
  const last = rows.at(-1)?.name;
  return {
    refs: refs.map((r) => ({ name: r.name, oid: r.oid, peeled: r.peeled })),
    after:
      rows.length === Forks.MAX_REFS_PAGE && last !== undefined ? last : null,
    packs: lent(sql, false),
  };
}

/**
 * The live packs a fork borrows: 409 past MAX_LENT_PACKS (a repack brings it down). `apart`: the hidden
 * ones no ref reaches into too, for a pull's read, which may be of a kept tip or saved work.
 */
function lent(sql: SqlStorage, apart: boolean): Forks.Pack[] {
  const packs = PacksSql.select(sql).filter(
    (p) => apart || !p.hidden || isStray(p),
  );
  if (packs.length > Forks.MAX_LENT_PACKS)
    throw new HttpError({
      status: 409,
      type: "conflict",
      message:
        "the repository has too many packs to fork until its next repack: try again shortly",
      retryAfter: 60,
    });
  return packs.map((p) => ({
    key: p.key,
    objects: p.objects,
    bytes: p.bytes,
    duplicates: p.duplicates,
    // A hidden pack holds what the fork has no root for: lent, it's never streamed.
    stray: p.stray !== undefined || p.hidden,
  }));
}

/**
 * POST /forks/snapshot, in the parent: the caller may read it; a private parent's fork isn't
 * public. One transaction joins a network (this repository's own id names it, the first time),
 * records the fork and its event, and reads the first refs page (or the default branch alone) and
 * the live packs. ≤ 1 subrequest: can().
 */
async function snapshot(
  access: Repo.ContextAccess,
  req: Forks.SnapshotRequest,
  now: number,
): Promise<Forks.Snapshot> {
  const answer = await can(access, "contents:read");
  // A fork is recorded here, as its maker's: not a visitor's to do.
  if (answer.visitor === true)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "this credential doesn't include the repository to fork",
    });
  const { context } = access;
  if (req.fork.repoId === context.entity.repoId)
    return invalid("parent", "a repository can't fork itself");
  const subject = subjectOf(access);
  return context.storage.transactionSync(() => {
    const entity = context.entity;
    const networkId = ForksSql.setNetwork(context.sql, entity.repoId);
    ForksSql.insertFork(
      context.sql,
      {
        repoId: req.fork.repoId,
        ownerId: req.fork.ownerId,
        name: req.fork.name,
        visibility: entity.visibility,
        createdAt: now,
      },
      subject.accountId,
    );
    RecordEvent.event(
      context,
      {
        type: "repo.forked",
        actor:
          subject.accountId === null
            ? null
            : { accountId: subject.accountId, ownerId: subject.ownerId },
        subject: { kind: "repo", id: String(entity.repoId) },
        payload: {
          forkId: req.fork.repoId,
          ownerId: req.fork.ownerId,
          name: req.fork.name,
        },
      },
      now,
      { act: ActsSql.put(context.sql, answer.act) },
    );
    const page: Forks.RefsPage = req.defaultBranchOnly
      ? defaultOnly(context.sql, entity.defaultBranch)
      : withDefault(
          refsAfter(context.sql, ""),
          defaultOnly(context.sql, entity.defaultBranch),
        );
    // Each ref and pack listed is a row read: the route's `each`, ≤ MAX_REFS_PAGE + MAX_LENT_PACKS.
    countItems(page.refs.length + page.packs.length);
    return {
      ...page,
      networkId,
      parentId: entity.repoId,
      defaultBranch: entity.defaultBranch,
      description: entity.description,
      visibility: entity.visibility,
    };
  });
}

function defaultOnly(sql: SqlStorage, branch: string): Forks.RefsPage {
  const ref = RefsSql.select(sql, HEADS + branch);
  return {
    refs:
      ref === undefined
        ? []
        : [{ name: ref.name, oid: ref.oid, peeled: ref.peeled }],
    after: null,
    packs: lent(sql, false),
  };
}

/** The first page with the default branch in it, wherever it sorts: a fork has it from the start. */
function withDefault(
  page: Forks.RefsPage,
  branch: Forks.RefsPage,
): Forks.RefsPage {
  const missing = branch.refs.filter(
    (b) => !page.refs.some((r) => r.name === b.name),
  );
  return missing.length === 0
    ? page
    : { ...page, refs: [...missing, ...page.refs] };
}

/**
 * `GET /forks/above`: the repository it was forked from, and the one its network started from, which
 * names it (snapshot), each once; none for one that's no fork.
 */
function above({ sql, entity }: Repo.Context): readonly number[] {
  const all = [ForksSql.selectNetwork(sql), entity.parentId];
  return [...new Set(all)].filter(
    (id): id is number =>
      id !== undefined && id !== null && id !== entity.repoId,
  );
}

/**
 * GET /forks/refs, in the parent, for one of its forks' copy steps: 404 for a repository it never
 * forked; 403 when the fork (`visibility`) is more widely read than this repository is now, which
 * a parent made private mid-copy is: its packs are lent to no wider audience.
 */
function refsPage(
  context: Repo.Context,
  forkId: number,
  after: string,
  visibility: Repo.Visibility,
): Forks.RefsPage {
  if (!ForksSql.hasFork(context.sql, forkId))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "not a fork of this repository",
    });
  const own = context.entity.visibility;
  if (Forks.REACH[visibility] > Forks.REACH[own])
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: `this ${own} repository's refs can't be copied to a ${visibility} fork`,
    });
  const page = refsAfter(context.sql, after);
  // Each ref and pack listed is a row read: the route's `each`, ≤ MAX_REFS_PAGE + MAX_LENT_PACKS.
  countItems(page.refs.length + page.packs.length);
  return page;
}

/**
 * POST /forks/lend, in a pull's head: its live keys for base `base`, which says it's in network
 * `networkId`. The call is repo's own (S(repo, "fork")), so the claim is taken; the check is that
 * this repository is in the same network. 403 otherwise.
 */
async function lend(
  access: Repo.ContextAccess,
  loan: Forks.Loan,
): Promise<Forks.Lent> {
  const { context } = access;
  const { base, networkId, track, ref } = loan;
  if (
    base === context.entity.repoId ||
    ForksSql.selectNetwork(context.sql) !== networkId
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "not in that fork network",
    });
  // A loan never shows objects to more readers than their own repository does: a fork keeps its
  // parent's visibility, but a parent's can change after.
  const own = context.entity.visibility;
  if (Forks.REACH[loan.visibility] > Forks.REACH[own])
    return invalid(
      "visibility",
      `this ${own} repository's objects can't be lent to a ${loan.visibility} one`,
    );
  // Only to someone who reads it here (the Tenant's role, 1; an agent's home grant, 1): a removed
  // collaborator's fork, or a pull they opened, borrows nothing more from it. The caller, with the
  // claims it presented (its token, grant version and chain); a pull's author read later, as its
  // account stands, within what it opened the pull with.
  let hidden = false;
  let byOrg = false;
  try {
    const answer =
      loan.caller !== null
        ? await canAsCaller(access, loan.caller, "contents:read")
        : await canStill(access, loan.reader, "contents:read");
    hidden =
      ref !== null &&
      isEnded(HEADS + ref) &&
      !SavedOps.shownTo(context, answer);
    byOrg = answer.byOrg;
  } catch (e) {
    // An agent whose grant has expired since it opened the pull (401) is an author who can't read it, said of the pull: whoever asks isn't the one to sign in again.
    if (
      e instanceof HttpError &&
      (e.status === 403 ||
        e.status === 404 ||
        (e.status === 401 && loan.caller === null))
    )
      throw new HttpError({
        status: 403,
        type: "unreadable",
        message: "the reader can't read this repository",
      });
    throw e;
  }
  // A pull opening from `track`: this repository's pushes to it tell the base (synchronize).
  if (track !== null)
    context.storage.transactionSync(() =>
      ForksSql.trackOutgoing(context.sql, track, base),
    );
  const packs = lent(context.sql, true);
  // Each pack lent is a row read: the route's `each`, ≤ MAX_LENT_PACKS.
  countItems(packs.length);
  const keys = packs.map((p) => p.key);
  if (ref === null) return { keys };
  // Saved work this reader isn't shown is a branch that isn't here.
  const tip = hidden
    ? null
    : (RefsSql.select(context.sql, HEADS + ref)?.oid ?? null);
  const move =
    track === null || tip === null
      ? undefined
      : RefsSql.selectLastMove(context.sql, HEADS + ref, tip);
  return {
    keys,
    tip,
    ...(move === undefined
      ? {}
      : {
          tipBy: ActsSql.tell(
            context.sql,
            ActsSql.select(context.sql, move.act),
          ),
        }),
    packs,
    ...(track === null
      ? {}
      : {
          takesMaintainers:
            !byOrg &&
            base === context.entity.parentId &&
            track !== context.entity.defaultBranch,
        }),
  };
}

/**
 * POST /forks/maintained, in a fork's parent: the pull request that lets `asked.caller` push to the fork's
 * branch, or null (#800). The fork asks; what's said here is what's here to know: that there's such a
 * pull, still open, whose author let them, and that the caller may write the whole of this
 * repository. One held to some branches or folders of it has no such limit in the fork, so they're
 * no maintainer there. The fork judges the author, and the caller's credential again, itself.
 */
async function maintained(
  access: Repo.ContextAccess,
  asked: Forks.MaintainedAsk,
): Promise<Forks.Maintained> {
  const { sql } = access.context;
  const none: Forks.Maintained = { pull: null };
  if (!ForksSql.hasFork(sql, asked.fork)) return none;
  try {
    const answer = await canAsCaller(access, asked.caller, "contents:write");
    if (
      answer.refs.length > 0 ||
      // What a token may not change (workflows, say) the fork holds it to as well.
      answer.paths.scopes.some((s) => s.except !== true)
    )
      return none;
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) return none;
    throw error;
  }
  const pull = PullsSql.selectMaintained(sql, asked.fork, asked.branch);
  if (pull === undefined) return none;
  const { id: _id, ...act } = ActsSql.select(sql, pull.act);
  return { pull: { number: pull.number, act } };
}

/** GET /forks/allowed, in a fork's parent: the pulls that let maintainers push to fork `forkId`. */
function allowed({ sql }: Repo.Context, forkId: number): Forks.Allowed {
  if (!ForksSql.hasFork(sql, forkId)) return { pulls: [], more: false };
  return PullsSql.selectAllowing(sql, forkId, Forks.MAX_ALLOWING);
}

/** GET /forks/allowing, in a fork: its parent's answer, for whoever administers this one. */
async function allowing(access: Repo.ContextAccess): Promise<Forks.Allowed> {
  await can(access, "members:admin");
  const { entity, ports } = access.context;
  const said =
    entity.parentId === null
      ? "gone"
      : await ports.forks.allowed(entity.parentId, entity.repoId);
  return said === "gone" ? { pulls: [], more: false } : said;
}

/**
 * The head's keys a read of pull `number` borrows, for its grant: none when all it reads (`reading`;
 * null: not known) is stored here (forks-copy.ts), else the head's loan (1 subrequest). When the
 * head no longer lends, the read goes on with what's stored here; 422 when that isn't the pull's
 * head and the read is of it.
 */
async function borrowedFor(
  context: Repo.Context,
  number: number | null,
  reading: readonly Repo.Oid[] | null = null,
): Promise<readonly string[]> {
  if (number === null) return [];
  const pull = PullsSql.selectRow(context.sql, number);
  // A deleted head lends nothing: the pull reads what this repository holds of it.
  if (
    pull === undefined ||
    pull.headRepoId === context.entity.repoId ||
    pull.headGoneAt !== null
  )
    return [];
  const { sql } = context;
  const held = ForksSql.selectPullHead(sql, number)?.heldOid ?? null;
  const stored = new Set([
    held,
    pull.baseOid,
    RefsSql.select(sql, HEADS + pull.baseRef)?.oid,
  ]);
  if (reading?.every((oid) => stored.has(oid)) === true) return [];
  const keys = await loanFor(context, pull);
  if (keys !== null) return keys;
  if (
    held === pull.headOid ||
    (held !== null && reading !== null && !reading.includes(pull.headOid))
  )
    return [];
  return invalid("head", "the pull's author can't read the head repository");
}

/**
 * The live keys of the fork `pull`'s head is in, lent for the pull's author, who offered the head to
 * this repository's readers: null once they can't read the fork, or it isn't lent to this
 * repository (another network, or less widely read). 1 subrequest.
 */
async function loanFor(
  context: Repo.Context,
  pull: PullsSql.PullRow,
): Promise<readonly string[] | null> {
  const { sql } = context;
  try {
    const lent = await headKeys(
      context,
      pull.headRepoId,
      null,
      ActsSql.select(sql, PullsSql.selectAct(sql, pull.number)),
      null,
    );
    return lent.keys;
  } catch (error) {
    if (error instanceof HttpError && error.status === 422) return null;
    throw error;
  }
}

/**
 * Head repository `headRepoId`'s live keys, lent to this one for `reader` (a pull's author); 422
 * outside this network or once the reader can't read the head. `track`: the branch a pull is
 * opening from, which the head records for its pushes to tell this repository, and whose tip the
 * loan carries (`tip`, null when the head has no such branch). `caller`: the reader's own claims
 * when the reader is this request's caller (opening a pull), so the head decides as them.
 */
async function headKeys(
  context: Repo.Context,
  headRepoId: number,
  track: string | null,
  reader: Acts.Def,
  caller: Principal | null,
): Promise<Forks.Lent> {
  const networkId = ForksSql.selectNetwork(context.sql);
  const keys =
    networkId === undefined
      ? "refused"
      : await context.ports.forks.lend(
          headRepoId,
          {
            repoId: context.entity.repoId,
            visibility: context.entity.visibility,
          },
          networkId,
          track,
          reader,
          caller,
        );
  if (keys === "unreadable")
    return invalid("head", "the pull's author can't read the head repository");
  if (keys === "refused")
    return invalid(
      "head",
      "the head repository isn't in this repository's fork network",
    );
  return keys;
}

/**
 * The lender's live packs (`packs`: all of them, as it lists them), those not listed yet: the
 * borrower's rows for them (no cut; a repack plans only its own). Each was counted against the
 * lender's, so a pack the borrower lists that the lender doesn't (its own push, or one the lender
 * has since merged into a pack listed here now) leaves the count open (insertPack).
 */
function addPacks(
  sql: SqlStorage,
  packs: readonly Forks.Pack[],
  now: number,
): void {
  const listed = new Set(PacksSql.select(sql).map((p) => p.key));
  const fresh = packs.filter((p) => !listed.has(p.key));
  // Every pack of the page is among those each was counted against: what's listed is read once.
  PacksSql.insertPacks(
    sql,
    fresh.map(({ key, objects, bytes, duplicates, stray }) => ({
      key,
      objects,
      bytes,
      duplicates,
      agent: "fork",
      cut: null,
      merged: null,
      stray: stray ? [PacksSql.UNKNOWN_TIP] : [],
    })),
    packs.map((p) => p.key),
    now,
  );
  if (fresh.length > 0) JobsOps.noteInsert(sql, now);
}

/** Write the copied refs: each a create, so a ref the fork has already (pushed since) is left as it is. */
function writeRefs(
  sql: SqlStorage,
  refs: readonly Forks.Ref[],
  write: Refs.Write,
  now: number,
): void {
  if (refs.length === 0) return;
  RefsSql.apply(
    sql,
    refs.map((r) => ({
      name: r.name,
      old: ZERO_OID,
      new: r.oid,
      peeled: r.peeled,
      forced: false,
    })),
    write,
    now,
    false,
  );
}

/** The fork's refs as written by whoever forked: recorded on each ref_log row. */
const forkWrite = (act: Acts.Def): Refs.Write => ({
  act,
  reason: "fork",
  session: null,
});

/**
 * Construction's part for a fork, inside its transaction: the network, the borrowed packs, the first
 * page of refs, and the copy of the rest queued.
 */
function initFork(
  sql: SqlStorage,
  parentId: number | null,
  init: Forks.Init,
  act: Acts.Def,
  now: number,
): void {
  ForksSql.setNetwork(sql, init.networkId);
  addPacks(sql, init.packs, now);
  writeRefs(sql, init.refs, forkWrite(act), now);
  if (init.after !== null) enqueueCopy(sql, init.after, ActsSql.put(sql, act));
  if (parentId !== null) LfsBorrow.follow(sql, parentId);
}

interface ForksCopyRefsMessage {
  readonly type: "forks/copy-refs";
  readonly after: string;
  /** Whoever forked (acts). */
  readonly act: Acts.Id;
}

function enqueueCopy(sql: SqlStorage, after: string, act: Acts.Id): void {
  const message: ForksCopyRefsMessage = { type: "forks/copy-refs", after, act };
  QueueSql.enqueue(sql, message, { priority: Queue.PRIORITY_BACKGROUND });
}

/**
 * forks/copy-refs: one page from the parent (1 subrequest); the ledger's borrow of packs the fork
 * doesn't list yet, when there are any (1). Then one transaction lists them and writes the page,
 * and queues the next. A parent gone (deleted, or it forgot the fork) ends the copy.
 */
async function copyRefsStep(
  context: Repo.Context,
  message: ForksCopyRefsMessage,
  now: number,
): Promise<void> {
  const parentId = context.entity.parentId;
  const networkId = ForksSql.selectNetwork(context.sql);
  if (parentId === null || networkId === undefined) return;
  const page = await context.ports.forks.refsPage(
    parentId,
    context.entity.repoId,
    message.after,
    context.entity.visibility,
  );
  // Gone, or made less widely read than this fork: the copy stops with what it has.
  if (page === "gone") return;
  // Each ref and pack the page carried is one of the step's items (forks-actor.ts's rows).
  countItems(page.refs.length + page.packs.length);
  const listed = new Set(PacksSql.select(context.sql).map((p) => p.key));
  const fresh = page.packs.filter((p) => !listed.has(p.key));
  if (fresh.length > 0)
    await context.ports.forks.borrow(
      networkId,
      context.entity.repoId,
      fresh.map((p) => p.key),
    );
  context.storage.transactionSync(() => {
    addPacks(context.sql, page.packs, now);
    writeRefs(
      context.sql,
      page.refs,
      forkWrite(ActsSql.select(context.sql, message.act)),
      now,
    );
    if (page.after !== null) enqueueCopy(context.sql, page.after, message.act);
  });
}

/**
 * Whether the caller sees every fork of this repository, private ones too: a private one's owner, as
 * themselves, since each is a copy of what they own. Seeing that a fork is there isn't reading it. Whoever
 * only administers it doesn't, nor an agent or a fine-grained token. At most 1 subrequest, and none where it
 * has no private fork.
 */
const seesEveryFork = async (access: Repo.ContextAccess): Promise<boolean> =>
  access.context.entity.visibility !== "public" &&
  ForksSql.selectPrivateForkCount(access.context.sql) > 0 &&
  (await personOwner(access)) === "owner";

/** GET /forks: the direct forks the caller may see, newest first (allows() and seesEveryFork: ≤ 2 subrequests). */
async function listForks(
  access: Repo.ContextAccess,
  cursor: string | null,
  perPage: number,
  skip: number,
): Promise<Forks.List> {
  const viewer = await allows(access, "contents:read");
  let before: ForksSql.Cursor | null = null;
  if (cursor !== null) {
    const parsed = ForksSql.parseCursor(cursor);
    if (parsed === undefined)
      throw new HttpError({
        status: 400,
        type: "contract",
        message: "cursor isn't one this list gave",
      });
    before = parsed;
  }
  const every = await seesEveryFork(access);
  return ForksSql.selectForks(
    access.context.sql,
    every ? "every" : viewer.accountId,
    before,
    Math.min(Math.max(perPage, 1), Forks.MAX_FORKS_PAGE),
    skip,
  );
}

/** How many bases one synchronize step tells: the rest go to the next step. */
const SYNC_STEP = 3;

interface ForksSyncOutgoingMessage {
  readonly type: "forks/sync-outgoing";
  readonly ref: string;
  readonly before: Repo.Oid;
  readonly after: Repo.Oid;
  readonly forced: boolean;
  /** Who moved it (acts). */
  readonly act: Acts.Id;
  /** The last base told: the step resumes after it. */
  readonly cursor: number;
  /** The comments whose suggestions `after` holds, told to their own base alone. */
  readonly applies?: Pulls.AppliesIn | undefined;
}

/**
 * A ref write moved branch `ref` here (RefsOps.apply, in its transaction): when bases have pulls
 * from it, one forks/sync-outgoing tells them. Synchronous, no subrequest. A deleted branch's close there.
 */
function headPushed(
  sql: SqlStorage,
  ref: string,
  push: {
    readonly before: Repo.Oid;
    readonly after: Repo.Oid;
    readonly forced: boolean;
  },
  act: Acts.Def,
  applies?: Pulls.AppliesIn,
): void {
  if (!ForksSql.hasOutgoing(sql, ref)) return;
  const message: ForksSyncOutgoingMessage = {
    type: "forks/sync-outgoing",
    ref,
    ...push,
    act: ActsSql.put(sql, act),
    cursor: 0,
    ...(applies === undefined ? {} : { applies }),
  };
  QueueSql.enqueue(sql, message, { priority: Queue.PRIORITY_BACKGROUND });
}

/**
 * forks/sync-outgoing: tell ≤ SYNC_STEP bases that `ref` moved (one call each), and queue the rest.
 * A base that answers no open pull (or is gone) is forgotten. A failed call throws, and the queue
 * retries the step: a base told twice finds its pulls already at the head and moves nothing.
 */
async function syncOutgoingStep(
  context: Repo.Context,
  message: ForksSyncOutgoingMessage,
): Promise<void> {
  const bases = ForksSql.selectOutgoing(
    context.sql,
    message.ref,
    message.cursor,
    SYNC_STEP + 1,
  );
  const now = bases.slice(0, SYNC_STEP);
  const done: number[] = [];
  const act = ActsSql.tell(
    context.sql,
    ActsSql.select(context.sql, message.act),
  );
  for (const base of now) {
    const answer = await context.ports.forks.synchronized(base, {
      head: context.entity.repoId,
      ref: message.ref,
      before: message.before,
      after: message.after,
      forced: message.forced,
      act,
      ...(message.applies?.repoId === base
        ? {
            applies: {
              number: message.applies.number,
              comments: message.applies.comments,
            },
          }
        : {}),
    });
    if (answer === "gone" || answer.open === 0) done.push(base);
  }
  context.storage.transactionSync(() => {
    for (const base of done)
      ForksSql.dropOutgoing(context.sql, message.ref, base);
    const last = now.at(-1);
    if (bases.length > SYNC_STEP && last !== undefined)
      QueueSql.enqueue(
        context.sql,
        { ...message, cursor: last },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
  });
}

/**
 * POST /forks/synchronized, in a base: head repository `body.head`'s branch moved. When it heads
 * open pulls here, one forks/follow is queued: each follows it while its author reads the head. Deleted,
 * they close (merge/head-gone).
 * No subrequest.
 */
function synchronized(
  access: Repo.ContextAccess,
  body: Forks.Synchronized,
): Forks.SynchronizedAnswer {
  const { context } = access;
  return context.storage.transactionSync(() => {
    const open = PullsSql.selectOpenPullsWithHead(
      context.sql,
      body.head,
      body.ref,
      MAX_TRACKING,
    ).length;
    // Each open pull found is its rows read: the route's `each`, ≤ MAX_TRACKING.
    countItems(open);
    const { act, ...push } = body;
    if (body.after === ZERO_OID)
      MergeHeadGone.headDeleted(
        context.sql,
        body.head,
        body.ref,
        ActsSql.hear(context.sql, act),
      );
    else if (open > 0)
      QueueSql.enqueue<ForksFollowMessage>(
        context.sql,
        {
          type: "forks/follow",
          ...push,
          act: ActsSql.put(context.sql, ActsSql.hear(context.sql, act)),
        },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
    return { open };
  });
}

/** A head repository's push, which this base's pulls from it follow (forks/follow). */
interface ForksFollowMessage extends Omit<Forks.Synchronized, "act"> {
  readonly type: "forks/follow";
  /** Who pushed it there (acts). */
  readonly act: Acts.Id;
}

/**
 * Whose role a head repository's pusher has here, where not its own: this repository's own Tenant
 * says (1 call), since a role in the fork is nobody's role here. Not asked for a person, or for an
 * agent a person made: each counts as itself. Without the agent's home, so nothing is asked of its
 * grant: it may have been revoked since it pushed, and its push still counts.
 */
async function pusherRoleFrom(
  context: Repo.Context,
  { accountId, chain }: Acts.Def,
): Promise<Acts.RoleFrom | null> {
  const maker = chain[0];
  if (accountId === null || maker === undefined || !isAgentId(maker))
    return null;
  const answer = await context.ports.tenant.role(context.entity.tenantId, {
    repoId: context.entity.repoId,
    accountId,
    chain,
    homeId: null,
  });
  return answer.countsAs;
}

/**
 * forks/follow, in a base: the open pulls headed at `m.ref` in `m.head` follow its push
 * (MergeQueueOps.pushedHead, as a push here does, as whoever pushed), each only while its author
 * reads the head now (the head's forks/readers, ≤ 2 calls: MAX_TRACKING authors, MAX_READERS a
 * call), as whom its Tenant says the pusher counts (≤ 1 more),
 * and only while the head's branch is still at `m.after`: a step retried after a later
 * push, or run after it, would move the pulls back to an older head (main's syncForkPulls skipped
 * a sync once the branch had moved again). The later push's own step carries them. Someone who opened a pull from a repository they could read then, and can't now, gets
 * none of its later commits (hardening M1). A failed call throws, and the queue retries the step.
 */
async function followStep(
  context: Repo.Context,
  m: ForksFollowMessage,
  now: number,
): Promise<void> {
  const numbers = PullsSql.selectOpenPullsWithHead(
    context.sql,
    m.head,
    m.ref,
    MAX_TRACKING,
  );
  const authorOf = new Map<number, Repo.AccountId>();
  const authors = new Map<Repo.AccountId, Repo.Actor>();
  for (const number of numbers) {
    const issue = IssuesSql.selectRow(context.sql, number);
    if (issue === undefined) continue;
    authorOf.set(number, issue.authorId);
    authors.set(issue.authorId, {
      accountId: issue.authorId,
      ownerId: issue.authorOwnerId,
    });
  }
  const asked = [...authors.values()];
  const reading = new Set<Repo.AccountId>();
  let moved = false;
  for (let i = 0; i < asked.length; i += Forks.MAX_READERS) {
    const answer = await context.ports.forks.readers(
      m.head,
      asked.slice(i, i + Forks.MAX_READERS),
      m.ref,
    );
    // A head deleted since: its head-gone marks the pulls.
    if (answer === "gone") return;
    moved ||= answer.tip !== m.after;
    for (const id of answer.readers) reading.add(id);
  }
  const follows = new Set(
    numbers.filter((n) => {
      const author = authorOf.get(n);
      return author !== undefined && reading.has(author);
    }),
  );
  // The suggestions it applied, even where the branch has moved since: the later push's step has none.
  const { applies } = m;
  if (applies !== undefined && follows.has(applies.number))
    context.storage.transactionSync(() => {
      PullsApplied.mark(
        context.sql,
        { repoId: m.head, ref: m.ref },
        applies,
        m.after,
      );
    });
  // Moved again since this push: the later push's step carries the pulls.
  if (moved || follows.size === 0) return;
  // Each pull that follows is one of the step's items (forks-actor.ts's rows): its head moves.
  countItems(follows.size);
  const pushed = ActsSql.select(context.sql, m.act);
  // It held no role here to push with: the one it had was the head repository's.
  const act: Acts.Def = {
    ...pushed,
    role: null,
    roleFrom: await pusherRoleFrom(context, pushed),
  };
  const actor = Acts.actorOf(act);
  context.storage.transactionSync(() => {
    MergeQueueOps.pushedHead(
      { context, claims: undefined, iss: undefined },
      MergeQueuePath.domainPath,
      actor === null
        ? null
        : recorded({ actor, act, role: null, relation: "contributor" }),
      {
        branch: m.ref,
        before: m.before,
        after: m.after,
        forced: m.forced,
        act,
      },
      now,
      m.head,
      follows,
    );
    for (const number of follows) ForksCopy.askCopy(context, number, now);
  });
}

/** Where a fork's branch is, and who last moved it there: a required review asks who pushed last, so it's never left out. */
interface Moved {
  readonly tip: Repo.Oid;
  readonly by: Acts.Told;
}

/**
 * Pull `number` is about to be reopened: its fork's branch now, asked as the pull's author (≤ 1 call), which
 * the fork also records again, to tell this repository of its pushes. Undefined where there's nothing to
 * follow, or nobody said to have moved it: a branch here, an open or merged pull, a fork that's deleted, or one its author can't read now. 422 when
 * the branch is gone.
 */
async function reopening(
  context: Repo.Context,
  number: number,
): Promise<Moved | undefined> {
  const { sql } = context;
  const pull = PullsSql.selectRow(sql, number);
  if (
    pull === undefined ||
    pull.mergedAt !== null ||
    pull.topic !== null ||
    pull.headGoneAt !== null ||
    pull.headRepoId === context.entity.repoId ||
    IssuesSql.selectRow(sql, number)?.state !== "closed"
  )
    return undefined;
  let lent: Forks.Lent;
  try {
    lent = await headKeys(
      context,
      pull.headRepoId,
      pull.headRef,
      ActsSql.select(sql, PullsSql.selectAct(sql, number)),
      null,
    );
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 422 || error.status === 404)
    )
      return undefined;
    throw error;
  }
  const { tip, tipBy } = lent;
  if (tip === null)
    throw new HttpError({
      status: 422,
      type: "validation",
      message:
        pull.headRef +
        " was deleted from the fork: push it again before reopening this pull request",
    });
  return tip === undefined || tipBy === undefined
    ? undefined
    : { tip, by: tipBy };
}

/** Pull `number` was reopened, its fork's branch moved so (reopening): it follows it there, as from that push. */
function reopened(
  context: Repo.Context,
  number: number,
  moved: Moved | undefined,
): void {
  const pull = PullsSql.selectRow(context.sql, number);
  if (moved === undefined || pull === undefined || pull.headOid === moved.tip)
    return;
  QueueSql.enqueue<ForksFollowMessage>(
    context.sql,
    {
      type: "forks/follow",
      head: pull.headRepoId,
      ref: pull.headRef,
      before: pull.headOid,
      after: moved.tip,
      forced: true,
      act: ActsSql.put(context.sql, ActsSql.hear(context.sql, moved.by)),
    },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * POST /forks/readers, in a head: of `readers`, those who read this repository now. Everyone for
 * a public one; the owner and the owner's agents; else whoever the Tenant answers a role for (1).
 * With `branch`, its tip here now too (null when it's gone).
 */
async function readersOf(
  context: Repo.Context,
  readers: readonly Repo.Actor[],
  branch?: string,
): Promise<Forks.ReadersAnswer> {
  const repo = context.entity;
  if (repo.state !== "live")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const tip =
    branch === undefined
      ? {}
      : {
          tip: RefsSql.select(context.sql, "refs/heads/" + branch)?.oid ?? null,
        };
  if (repo.visibility === "public")
    return { readers: readers.map((r) => r.accountId), ...tip };
  const owned = (r: Repo.Actor): boolean =>
    r.accountId === repo.ownerId || r.ownerId === repo.ownerId;
  const rest = readers.filter((r) => !owned(r)).map((r) => r.accountId);
  const roles =
    rest.length === 0
      ? []
      : (
          await context.ports.tenant.roles(repo.tenantId, {
            repos: [repo.repoId],
            accounts: rest,
          })
        ).roles;
  const roled = new Set(
    roles.filter((r) => r.repoId === repo.repoId).map((r) => r.accountId),
  );
  return {
    readers: readers
      .filter((r) => owned(r) || roled.has(r.accountId))
      .map((r) => r.accountId),
    ...tip,
  };
}

/**
 * A repository deleted or restored telling the bases its branches head pulls in, one a step: each
 * marks its pulls from here, and stores of the deleted one's packs what those pulls reach. A fork's
 * parent is told too, in the same walk and under the same seq, so its forks row and forks_count follow;
 * a parent with no pulls from here is told only that (`pulls: false`).
 */
interface ForksHeadGoneMessage {
  readonly type: "forks/head-gone";
  /** The last base done: the step resumes after it. */
  readonly cursor: number;
  /**
   * Who deleted or restored this repository: each base's head_ref_deleted or head_ref_restored names
   * them, as GitHub's does.
   */
  readonly by: Repo.Actor | null;
  /** It's back: restored. Absent: deleted. */
  readonly live?: true | undefined;
  /** The event that did it. */
  readonly seq: number;
}

/**
 * This repository is being deleted, or restored (`live`), by event `seq` (RepoOps, in its
 * transaction): when its branches head pulls elsewhere, queue telling those bases.
 */
function tellBases(
  context: Repo.Context,
  by: Repo.Actor | null,
  seq: number,
  live: boolean,
): void {
  if (nextTold(context, 0) === undefined) return;
  QueueSql.enqueue<ForksHeadGoneMessage>(
    context.sql,
    {
      type: "forks/head-gone",
      cursor: 0,
      by,
      seq,
      ...(live ? { live } : {}),
    },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** The most forks, and the most branches heading pulls elsewhere, a recovery carries over. */
const MAX_CARRIED = 100;

/** What it knows of its forks and of pulls elsewhere from here, for Pitr.Was. */
function standing(sql: SqlStorage): Forks.Known {
  const forks = ForksSql.selectForksHeld(sql, MAX_CARRIED + 1);
  const heads = ForksSql.selectOutgoingHeld(sql, MAX_CARRIED + 1);
  return {
    network: ForksSql.selectNetwork(sql) ?? null,
    forks: forks.slice(0, MAX_CARRIED),
    heads: heads.slice(0, MAX_CARRIED).map((h) => ({
      ...h,
      tip: RefsSql.select(sql, HEADS + h.ref)?.oid ?? null,
    })),
    cut: forks.length > MAX_CARRIED || heads.length > MAX_CARRIED,
  };
}

/**
 * This repository went back to an earlier moment (pitr-ops.ts startOver), in its transaction. The forks
 * and the pulls elsewhere made since are still there, so it knows them again; and each base with a pull
 * from a branch that stands elsewhere now hears where, as from a push. All are told that it's here, by
 * `seq`: one that had only heard it was deleted, or was still to hear it was restored, would hear no more.
 * `was`: standing's, just before; null where nobody can say.
 */
function recovered(
  context: Repo.Context,
  was: Forks.Known | null,
  seq: number,
  now: number,
): void {
  const { sql, entity } = context;
  // Its forks may borrow its packs: they're deleted only as the network's ledger says (collect-ops.ts).
  // Where nobody can say whether it had one, it's asked all the same.
  const network = was === null ? entity.repoId : was.network;
  if (network !== null) ForksSql.setNetwork(sql, network);
  for (const { madeBy, gone, ...fork } of was?.forks ?? []) {
    ForksSql.insertFork(sql, fork, madeBy);
    ForksSql.markForkGone(sql, fork.repoId, gone);
  }
  const heads = was?.heads ?? ForksSql.selectOutgoingHeld(sql, MAX_CARRIED);
  const moved = new Map<
    string,
    Pick<ForksSyncOutgoingMessage, "before" | "after">
  >();
  for (const head of heads) {
    ForksSql.trackOutgoing(sql, head.ref, head.base);
    const after = RefsSql.select(sql, HEADS + head.ref)?.oid;
    const before = "tip" in head ? head.tip : null;
    if (after !== undefined && after !== before)
      moved.set(head.ref, { before: before ?? after, after });
  }
  for (const [ref, move] of moved)
    QueueSql.enqueue<ForksSyncOutgoingMessage>(
      sql,
      {
        type: "forks/sync-outgoing",
        ref,
        ...move,
        forced: true,
        act: Acts.NOBODY,
        cursor: 0,
      },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
  if (entity.state !== "live") return;
  tellBases(context, null, seq, true);
  tellForks(context, { stands: "restored", seq, until: now });
}

/**
 * The next repository past `cursor` (by id) to tell of this one's deletion or restoring: a base its
 * branches head pulls in, or its parent; `pulls` false for a parent that's no base. One row.
 */
function nextTold(
  context: Repo.Context,
  cursor: number,
): { readonly id: number; readonly pulls: boolean } | undefined {
  const [base] = ForksSql.selectOutgoingBases(context.sql, cursor, 1);
  const parent = context.entity.parentId;
  if (
    parent !== null &&
    parent > cursor &&
    (base === undefined || parent < base)
  )
    return { id: parent, pulls: false };
  return base === undefined ? undefined : { id: base, pulls: true };
}

/**
 * Whether this deleted repository is still telling the bases its branches head pulls in
 * (forks/head-gone, held or not): its purge keeps its packs, and its storage, until it's done or
 * dropped. A head-gone that throws holds only its own lane, so the purge looks.
 */
function telling(context: Repo.Context): boolean {
  return (
    QueueSql.pending(context.sql, "forks/head-gone") ||
    QueueSql.pending(context.sql, "forks/tell-forks")
  );
}

/** How many forks one forks/tell-forks step tells: the rest go to the next step. */
const TELL_FORKS_STEP = 4;
/** A fork made this lately may not exist yet, its parent having recorded it first: it's told again. */
const MAKING_MS = 10 * 60_000;
/** A fork that couldn't be told is told again after this, doubling to TELL_AGAIN_MAX_MS. */
const TELL_AGAIN_MS = 5_000;
const TELL_AGAIN_MAX_MS = 3_600_000;
/** How often a whole step that reached no fork is tried again before its forks are each told apart. */
const TELL_STEP_TRIES = 5;
/** How long a purge's telling waits for the deletion's to end. */
const PURGED_AGAIN_MS = 2_000;

/** A repository that isn't public telling its forks that it was deleted, restored or purged. */
interface ForksTellForksMessage {
  readonly type: "forks/tell-forks";
  readonly stands: Forks.ParentStands;
  /** The last fork told: the step resumes after it. */
  readonly cursor: number;
  /** One fork the walk couldn't reach, told by itself so that no other waits for it. Absent: the walk. */
  readonly only?: number | undefined;
  /** How many tries reached nobody. */
  readonly attempt?: number | undefined;
  readonly seq: number;
  readonly until: number;
  /** Its organization, when that's what was deleted or restored. */
  readonly org?: Forks.ParentOrg | undefined;
}

/**
 * This repository is being deleted, restored or purged by event `seq`, or its organization is (`org`,
 * ownerStands), in the caller's transaction: its private forks go with it (forks-with-parent.ts), so each fork is told. Every one is, whatever its row
 * here says: that's its visibility when it was made. A public repository's forks stay as they are, as on GitHub.
 */
function tellForks(
  context: Repo.Context,
  told: Pick<ForksTellForksMessage, "stands" | "seq" | "until" | "org">,
): void {
  const { sql, entity } = context;
  if (entity.visibility === "public") return;
  if (ForksSql.selectForksAfter(sql, 0, 1).length === 0) return;
  // An organization's deletion is no event here, so a telling's number can be ahead of the log's.
  const last = ForksSql.selectTelling(sql);
  const seq = Math.max(told.seq, last.seq + 1);
  ForksSql.putTelling(sql, {
    ...last,
    seq,
    // Back by itself, as with the fork it was made from: its organization is back too, or it couldn't be.
    orgBy: told.stands === "restored" ? null : last.orgBy,
  });
  // Gone for good while its organization is deleted: that's why, and what its forks' people hear.
  const org =
    told.org ??
    (told.stands === "purged" && last.orgBy !== null
      ? // Its payer: an agent's repository is the agent's, and the organization pays for it.
        { id: entity.tenantId, by: last.orgBy }
      : undefined);
  QueueSql.enqueue<ForksTellForksMessage>(
    sql,
    {
      type: "forks/tell-forks",
      cursor: 0,
      ...told,
      seq,
      ...(org === undefined ? {} : { org }),
    },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * POST /forks/owner-stands: this repository's organization was deleted, or restored (githost/githost#862).
 * The repository itself stays as it is, since its Tenant answers nobody meanwhile, but its private forks are
 * others': they go with it and come back with it, as they do with it alone. No calls.
 */
function ownerStands(
  context: Repo.Context,
  owner: Forks.OwnerStands,
  now: number,
): void {
  context.storage.transactionSync(() => {
    const { sql } = context;
    const last = ForksSql.selectTelling(sql);
    if (last.orgAt >= owner.at) return;
    const { deletion } = owner;
    ForksSql.putTelling(sql, {
      seq: last.seq,
      orgAt: owner.at,
      orgBy: deletion?.by ?? null,
    });
    tellForks(context, {
      stands: deletion === null ? "restored" : "deleted",
      // Above every event so far, one that told them before this table kept count included.
      seq: EventsSql.lastSeq(sql) + 1,
      until: deletion?.until ?? now,
      org: { id: owner.org, by: deletion?.by ?? null },
    });
  });
}

/** What's still to be said to this repository's forks, beside `message`. */
interface Pending {
  /** A later deletion or restore is being told, so this one says nothing more. */
  readonly superseded: boolean;
  /** Before a purge's telling: whether forks are still hearing of the deletion, and which are told it apart. */
  readonly deleting: boolean;
  readonly apart: ReadonlySet<number>;
}

function pendingBeside(
  sql: SqlStorage,
  message: ForksTellForksMessage,
): Pending {
  const all = QueueSql.messages<ForksTellForksMessage>(sql, "forks/tell-forks");
  const before = all.filter(
    (m) => m.stands === "deleted" && m.seq < message.seq,
  );
  return {
    superseded: all.some(
      (m) =>
        m.stands !== "purged" &&
        m.seq > message.seq &&
        (m.only === undefined ||
          message.only === undefined ||
          m.only === message.only),
    ),
    deleting: before.some((m) => m.only === undefined),
    apart: new Set(before.flatMap((m) => m.only ?? [])),
  };
}

/**
 * One step of forks/tell-forks: the next TELL_FORKS_STEP forks by id, or the `only` one, one call each. It
 * goes on until every fork has heard, unless a later telling is queued to go to them all, and never by this
 * repository's own state: made public and deleted again, it queues none, and its forks still have to hear
 * that it was restored. A purge is told to a fork only once its deletion has been. It never throws, since that would hold
 * every telling after it: a fork that can't be reached is told again by itself.
 */
async function tellForksStep(
  context: Repo.Context,
  message: ForksTellForksMessage,
  now: number,
): Promise<void> {
  const { sql } = context;
  const { repoId, ownerId, name } = context.entity;
  const { stands, seq, until, only, org, attempt = 0 } = message;
  const again = (
    m: ForksTellForksMessage,
    delayMs: number,
    failing?: true,
  ): void => {
    QueueSql.enqueue(sql, m, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + delayMs,
      failing,
    });
  };
  const beside = pendingBeside(sql, message);
  if (beside.superseded) return;
  if (
    stands === "purged" &&
    (beside.deleting || (only !== undefined && beside.apart.has(only)))
  ) {
    again(message, PURGED_AGAIN_MS);
    return;
  }
  const forks =
    only === undefined
      ? ForksSql.selectForksAfter(sql, message.cursor, TELL_FORKS_STEP)
      : ForksSql.selectForksAfter(sql, only - 1, 1).filter(
          (f) => f.repoId === only,
        );
  const answers = await Promise.all(
    forks.map(async (f): Promise<Forks.ParentToldAnswer | "gone" | "again"> => {
      if (stands === "purged" && beside.apart.has(f.repoId)) return "again";
      try {
        const answer = await context.ports.forks.parentTold(f.repoId, {
          parentId: repoId,
          ownerId,
          name,
          stands,
          seq,
          until,
          ...(org === undefined ? {} : { org }),
        });
        return answer === "gone" && now - f.createdAt < MAKING_MS
          ? "again"
          : answer;
      } catch (error) {
        console.warn(
          failureLine(
            `forks/tell-forks r${String(repoId)}: r${String(f.repoId)} hears that it was ${stands} later`,
            error,
          ),
        );
        return "again";
      }
    }),
  );
  const wait = Math.min(TELL_AGAIN_MAX_MS, TELL_AGAIN_MS * 2 ** attempt);
  context.storage.transactionSync(() => {
    // Nobody reached: more likely a moment's trouble than every one of them, so the walk waits.
    if (
      only === undefined &&
      forks.length > 0 &&
      answers.every((a) => a === "again") &&
      attempt < TELL_STEP_TRIES
    ) {
      again({ ...message, attempt: attempt + 1 }, wait, true);
      return;
    }
    forks.forEach((f, i) => {
      const answer = answers[i];
      if (answer === undefined || answer === "again")
        again(
          {
            ...message,
            only: f.repoId,
            attempt: only === undefined ? 0 : attempt + 1,
          },
          only === undefined ? TELL_AGAIN_MS : wait,
          true,
        );
      else
        ForksSql.setForkGoes(sql, f.repoId, answer !== "gone" && answer.goes);
    });
    const last = forks.at(-1);
    if (
      only === undefined &&
      last !== undefined &&
      forks.length === TELL_FORKS_STEP
    )
      again({ ...message, cursor: last.repoId, attempt: 0 }, 0);
  });
}

/** How many of the forks that go with a deleted repository are named. */
const GOING_NAMED = 3;

/**
 * GET /forks/going, of a deleted repository, for whoever may restore it: the private forks that go for good
 * if it does, how many and the first few; and its visibility, which a restore brings back.
 */
async function going(access: Repo.ContextAccess): Promise<Forks.Going> {
  await can(access, "members:admin", { deleted: true });
  const { sql, entity } = access.context;
  return {
    ...ForksSql.selectGoing(sql, GOING_NAMED),
    visibility: entity.visibility,
  };
}

/**
 * The packs a base adopts a deleted head's pulls from: this repository's listed packs but the base's
 * own, or none past MAX_LENT_PACKS (a deleted repository never repacks; its pulls then keep only
 * what's stored in the base already, and the others say their head is gone).
 */
function keptBy(sql: SqlStorage, base: number): Forks.Pack[] {
  const packs = PacksSql.select(sql);
  if (packs.length > Forks.MAX_LENT_PACKS) return [];
  const own = storageKey(base) + "/";
  return packs
    .filter((p) => !p.key.startsWith(own))
    .map((p) => ({
      key: p.key,
      objects: p.objects,
      bytes: p.bytes,
      duplicates: p.duplicates,
      stray: p.stray !== undefined || p.hidden,
    }));
}

/**
 * One step of forks/head-gone, for one base: it marks its pulls from here, or clears their marks (1).
 * The packs are the base's to borrow (forks/adopt's first step), since it gives them back too:
 * borrowed from here, one could reach the ledger after its release and stay for good. A lost step
 * runs again whole, each part idempotent. A base with more pulls to mark is asked again. A telling
 * this repository has since undone says nothing more: the one queued after it goes to every base.
 * 1 subrequest.
 */
async function headGoneStep(
  context: Repo.Context,
  message: ForksHeadGoneMessage,
): Promise<void> {
  const live = message.live === true;
  if (live !== (context.entity.state === "live")) return;
  const told = nextTold(context, message.cursor);
  if (told === undefined) return;
  const base = told.id;
  const networkId = ForksSql.selectNetwork(context.sql);
  const answer = await context.ports.forks.headGone(base, {
    head: context.entity.repoId,
    live,
    seq: message.seq,
    packs:
      live || networkId === undefined || !told.pulls
        ? []
        : keptBy(context.sql, base),
    by: message.by,
    ...(told.pulls ? {} : { pulls: false }),
  });
  const cursor = answer !== "gone" && answer.more ? message.cursor : base;
  const more =
    cursor === message.cursor || nextTold(context, cursor) !== undefined;
  if (more)
    context.storage.transactionSync(() =>
      QueueSql.enqueue<ForksHeadGoneMessage>(
        context.sql,
        { ...message, cursor },
        { priority: Queue.PRIORITY_BACKGROUND },
      ),
    );
}

/**
 * POST /forks/head-gone, in a base: repository `told.head` was deleted, or is `live` again, by
 * `told.by` (null: not known). Its pulls here are marked head-gone, or their marks cleared, ≤
 * HEAD_GONE_STEP a call (`more` when others remain), each event naming who did it. Once every pull of
 * a deleted one is marked, each adopts its head from `told.packs` (forks/adopt); one restored asks for
 * a copy of whatever isn't stored here. A telling older than the last heard changes nothing. No subrequest.
 */
function headGone(
  access: Repo.ContextAccess,
  told: Forks.HeadGone,
  now: number,
): Forks.HeadGoneAnswer {
  const { context } = access;
  const { sql } = context;
  const { head, live, packs, by } = told;
  if (!ForksSql.hearHead(sql, head, told.seq))
    return { marked: 0, more: false };
  // A fork of this one: its row and forks_count follow, under the same seq.
  context.storage.transactionSync(() =>
    ForksSql.markForkGone(sql, head, !live),
  );
  // Told only as its parent: none of its branches head pulls here.
  if (told.pulls === false) return { marked: 0, more: false };
  const pulls = PullsSql.selectPullsHeadedIn(
    sql,
    head,
    live,
    Forks.HEAD_GONE_STEP + 1,
  );
  const marking = pulls.slice(0, Forks.HEAD_GONE_STEP);
  // Each pull marked or cleared is the route's `each`, ≤ HEAD_GONE_STEP.
  countItems(marking.length);
  for (const number of marking)
    if (live)
      context.storage.transactionSync(() => {
        PullsOps.markHeadBack(access, number, by, now);
        ForksCopy.askCopy(context, number, now);
      });
    else PullsOps.markHeadGone(access, number, by, now);
  const more = pulls.length > Forks.HEAD_GONE_STEP;
  if (!live && !more)
    context.storage.transactionSync(() =>
      ForksAdopt.enqueueAdopt(
        sql,
        head,
        packs.map((p) => p.key),
        now,
      ),
    );
  return { marked: marking.length, more };
}

export type {
  ForksHeadGoneMessage as HeadGoneMessage,
  ForksTellForksMessage as TellForksMessage,
  ForksCopyRefsMessage as CopyRefsMessage,
  ForksSyncOutgoingMessage as SyncOutgoingMessage,
  ForksFollowMessage as FollowMessage,
};
export {
  above,
  addPacks,
  borrowedFor,
  loanFor,
  copyRefsStep,
  standing,
  recovered,
  tellBases,
  tellForks,
  tellForksStep,
  ownerStands,
  going,
  telling,
  followStep,
  headGone,
  headGoneStep,
  headPushed,
  synchronized,
  reopened,
  reopening,
  syncOutgoingStep,
  headKeys,
  initFork,
  lend,
  allowed,
  allowing,
  maintained,
  listForks,
  seesEveryFork,
  readersOf,
  refsPage,
  snapshot,
};

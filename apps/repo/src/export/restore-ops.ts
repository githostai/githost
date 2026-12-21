// The restore's ops: an export's manifest, rows and
// objects staged into an empty repository, then committed in one transaction. Every route is the
// repository's admins' (members:admin) on api's S(api, export), as the export's are.
//
// - start: the manifest checked, and the staging made; an earlier restore's staging it
//   replaces has its open uploads aborted. At most MAX_OPEN_UPLOADS subrequests.
// - rows: a page staged with its ids rewritten; a `people` page resolves its logins here in
//   one directory batch.
// - objects: an upload started (one R2 call) or completed (one), or a whole object recorded; RepoService
//   carries the bytes. A restore holds at most MAX_OPEN_UPLOADS open.
// - commit: the bytes reserved at the payer (one Tenant call), then one transaction, then the
//   uploads never completed aborted (at most MAX_OPEN_UPLOADS).
// - drop, and export/restore-expire: the staging goes, its open uploads aborted (at most
//   MAX_OPEN_UPLOADS).
import { primaryReads } from "@githost/directory/d1";
import { isBuiltinBot } from "@githost/directory/read";
import * as Acts from "../acts/acts.ts";
import { HttpError } from "@githost/lib/http-error";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { R2UploadedPart } from "@cloudflare/workers-types";
import * as AuditActs from "../audit/audit-acts.ts";
import * as CiSql from "../ci/ci-sql.ts";
import * as EventsSql from "../events/events-sql.ts";
import * as RecordEvent from "../events/record.ts";
import { storageKey } from "../git/git-fetch.ts";
import * as MergeOps from "../merge/merge-ops.ts";
import * as OverlapsOps from "../overlaps/overlaps-ops.ts";
import * as MergeSql from "../merge/merge-sql.ts";
import * as CollectOps from "../packs/collect-ops.ts";
import * as ReclaimOps from "../packs/reclaim-ops.ts";
import * as StoredSql from "../stored/stored-sql.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import { MIGRATIONS } from "../repo/repo-domain.ts";
import { ACCEPTANCE_ORG_ID, enterWindow, liveRow } from "../repo/repo-ops.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as SubscriptionsSql from "../subscriptions/subscriptions-sql.ts";
import * as WatchesSql from "../watches/watches-sql.ts";
import type * as ExportActor from "./export-actor.ts";
import * as ExportOps from "./export-ops.ts";
import {
  EXPORT_FORMAT,
  KEEP_MS,
  PAGE_ROWS,
  PEOPLE,
  SEQUENCES,
  objectKey,
  type IdKind,
} from "./export.ts";
import { GHOST_ID, remapRow, type Remap } from "./restore-remap.ts";
import * as RestoreSegment from "./restore-segment.ts";
import * as RestoreSql from "./restore-sql.ts";
import { directoryPort } from "../repo/ports.ts";
import { overLimit } from "../repo/over-limit.ts";
import * as WikiIndexNote from "../wiki/wiki-index-note.ts";
import * as PushHooksSchedule from "../pushhooks/pushhooks-schedule.ts";
import * as PushHooksSql from "../pushhooks/pushhooks-sql.ts";

/** A part of a restored object sent in parts, as imports take theirs. */
const PART = 64 << 20;

const invalid = (status: number, message: string): never => {
  throw new HttpError({ status, type: "validation", message });
};

const noSuchRestore = (): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "no such restore: it may have expired or been replaced",
  });
};

/** The repository's admin, or a site administrator through api (export-ops.ts admin). */
const admin = ExportOps.admin;
const restorer = ExportOps.restorer;

function open(context: Repo.Context, id: string): RestoreSql.Manifest {
  return (RestoreSql.select(context.sql, id) ?? noSuchRestore()).manifest;
}

/** Restore `id`'s manifest while rows and objects may still come: 409 once its commit has begun. */
function staging(context: Repo.Context, id: string): RestoreSql.Manifest {
  const r = RestoreSql.select(context.sql, id) ?? noSuchRestore();
  return r.phase === "staged"
    ? r.manifest
    : invalid(
        409,
        "this restore's commit has begun: nothing more comes into it",
      );
}

/** Begin a restore of `body` (an export's manifest) into this repository, which must be empty. */
async function start(
  access: Repo.ContextAccess,
  body: unknown,
): Promise<{ id: string }> {
  restorer(access);
  const { context } = access;
  const m = RestoreSql.restorable(body, EXPORT_FORMAT);
  if (typeof m === "string") return invalid(400, m);
  const refused = RestoreSql.refusal(context.sql, m, MIGRATIONS);
  if (refused !== undefined) return invalid(409, refused);
  const id = crypto.randomUUID();
  const until = Date.now() + KEEP_MS;
  const replaced = context.storage.transactionSync(() => {
    const open = RestoreSql.selectOpenUploads(context.sql, MAX_OPEN_UPLOADS);
    RestoreSql.insert(context.sql, id, m, until);
    QueueSql.enqueue<ExportActor.Message>(
      context.sql,
      { type: "export/restore-expire", id },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: until },
    );
    return open;
  });
  await abortOpen(context, replaced);
  return { id };
}

/** Stage one page of `table`: {columns, rows}, its ids rewritten for this instance. */
async function rows(
  access: Repo.ContextAccess,
  id: string,
  table: string,
  columns: readonly string[],
  page: readonly (readonly unknown[])[],
): Promise<{ staged: number; unfound?: number | undefined }> {
  restorer(access);
  const { context } = access;
  const m = staging(context, id);
  const t = m.tables.find((x) => x.name === table);
  if (t === undefined)
    return invalid(404, "no such table in this restore's manifest");
  if (page.length > PAGE_ROWS * 2)
    return invalid(400, `a page is at most ${String(PAGE_ROWS * 2)} rows`);
  if (table === PEOPLE) {
    const at = (c: string): number => columns.indexOf(c);
    const pairs = page.flatMap((r) => {
      const source = r[at("id")];
      const login = r[at("login")];
      return typeof source === "number"
        ? [{ source, login: typeof login === "string" ? login : null }]
        : [];
    });
    const logins = pairs.flatMap((p) => (p.login === null ? [] : [p.login]));
    const ids =
      logins.length === 0
        ? new Map<string, number>()
        : // A restore resolves what its earlier requests made, which a replica may not have yet: the primary (#475).
          await directoryPort(
            context.env,
            primaryReads(context.env.directory),
          ).ids(logins, "retired-too");
    // Retired agents too: history names whoever acted. A login the target doesn't have is its ghost.
    const people = pairs.map((p): [number, number | undefined] => [
      p.source,
      p.login === null ? GHOST_ID : ids.get(p.login.toLowerCase()),
    ]);
    RestoreSql.insertPeople(
      context.sql,
      people.map(([source, target]) => [source, target ?? GHOST_ID]),
    );
    // Said, so the restore can tell its operator who it read as the ghost here (#475).
    return {
      staged: pairs.length,
      unfound: people.filter(([, target]) => target === undefined).length,
    };
  }
  const remap = remapOf(context, m);
  const kept: (readonly unknown[])[] = [];
  for (const r of page) {
    const row =
      table === SEQUENCES ? r : remapRow(remap, table, columns, t.ids, r);
    if (row !== undefined) kept.push(row);
  }
  RestoreSql.insertRows(context.sql, table, columns, kept);
  return { staged: kept.length };
}

/** How this restore reads the export's ids: its people map, and the two repositories' ids. */
function remapOf(context: Repo.Context, m: RestoreSql.Manifest): Remap {
  const people = RestoreSql.selectPeople(context.sql);
  return {
    // A CI job's is no account, and the same everywhere.
    account: (n) => (isBuiltinBot(n) ? n : (people.get(n) ?? GHOST_ID)),
    sourceRepo: m.repo.id,
    targetRepo: context.entity.repoId,
  };
}

/** The R2 key a restore's object path names in this repository, or a 400. */
function keyOf(access: Repo.ContextAccess, id: string, path: string): string {
  restorer(access);
  return (
    objectKey(
      staging(access.context, id),
      path,
      access.context.entity.repoId,
      "restore",
    ) ?? invalid(400, "path must be one of the export's packs or objects")
  );
}

/**
 * Where a whole object goes. Never a segment of the event log: its ids are the source's, so it goes
 * in only rewritten (segment), never as it came.
 */
async function key(
  access: Repo.ContextAccess,
  id: string,
  path: string,
): Promise<{ key: string }> {
  if (RestoreSegment.isSegmentPath(path))
    return invalid(
      400,
      "a segment of the event log is rewritten as it's restored: send it whole to …/object",
    );
  return { key: keyOf(access, id, path) };
}

/**
 * A segment of the event log, for RepoService to rewrite (restore-segment.ts): where it goes, what
 * each account it names is here (the ghost for one that isn't), and how repo_events' columns hold
 * ids. Only the accounts asked about, at most a segment's worth.
 */
async function segment(
  access: Repo.ContextAccess,
  id: string,
  path: string,
  accounts: readonly number[],
): Promise<RestoreSegmentMap> {
  if (!RestoreSegment.isSegmentPath(path))
    return invalid(400, "path must be a segment of the event log");
  const k = keyOf(access, id, path);
  const { context } = access;
  const m = staging(context, id);
  const events = m.tables.find((t) => t.name === "repo_events");
  if (events === undefined)
    return invalid(400, "this restore's export has no event log");
  const remap = remapOf(context, m);
  return {
    key: k,
    accounts: accounts.map((n): [number, number] => [n, remap.account(n)]),
    ids: events.ids,
    sourceRepo: remap.sourceRepo,
    targetRepo: remap.targetRepo,
  };
}

/** POST …/:id/segment's answer. */
interface RestoreSegmentMap {
  readonly key: string;
  /** Each account asked about: its id there, and here. */
  readonly accounts: readonly (readonly [number, number])[];
  readonly ids: Readonly<Record<string, IdKind>>;
  readonly sourceRepo: number;
  readonly targetRepo: number;
}

/** An object RepoService stored whole: its bytes counted toward the commit's reservation. */
async function stored(
  access: Repo.ContextAccess,
  id: string,
  path: string,
  bytes: number,
): Promise<void> {
  RestoreSql.insertObject(access.context.sql, keyOf(access, id, path), bytes);
}

/**
 * The most multipart uploads one restore holds open at once. Whatever ends the restore aborts
 * each one still open (abortOpen), one R2 call apiece, so the cap is what keeps that fixed.
 */
const MAX_OPEN_UPLOADS = 8;

/** A multipart upload begun for `path`, owned by this restore until it completes or ends. */
async function upload(
  access: Repo.ContextAccess,
  id: string,
  path: string,
): Promise<{ upload: string; partSize: number }> {
  const { key: k } = await key(access, id, path);
  const { context } = access;
  if (
    RestoreSql.selectOpenUploads(context.sql, MAX_OPEN_UPLOADS).length >=
    MAX_OPEN_UPLOADS
  )
    return invalid(
      409,
      `a restore holds at most ${String(MAX_OPEN_UPLOADS)} uploads open: complete one first`,
    );
  const r2 = await context.env.packs.createMultipartUpload(k);
  const handle = crypto.randomUUID();
  RestoreSql.insertUpload(context.sql, handle, r2.uploadId, k);
  return { upload: handle, partSize: PART };
}

/**
 * Abort the uploads a restore's staging held open as it ends: dropped, expired, committed, or
 * replaced by another restore's start. At most MAX_OPEN_UPLOADS R2 calls. One R2 refuses is
 * already gone, or left to the bucket's abort rule (docs/selfhost/deploy.md), the backstop.
 */
async function abortOpen(
  context: Repo.Context,
  uploads: readonly { readonly r2Upload: string; readonly key: string }[],
): Promise<void> {
  for (const u of uploads)
    await context.env.packs
      .resumeMultipartUpload(u.key, u.r2Upload)
      .abort()
      .catch((error: unknown) => {
        console.error(
          "restore: abort failed:",
          error instanceof Error ? error.message : String(error),
        );
      });
}

/** Where a part of this restore's upload `handle` goes; 404 for one it doesn't own. */
async function part(
  access: Repo.ContextAccess,
  id: string,
  handle: string,
): Promise<{ key: string; uploadId: string }> {
  restorer(access);
  staging(access.context, id);
  const u =
    RestoreSql.selectUpload(access.context.sql, handle) ??
    invalid(404, "no such upload in this restore");
  return { key: u.key, uploadId: u.r2Upload };
}

/** The upload `handle` completed from its parts, and its bytes counted. */
async function complete(
  access: Repo.ContextAccess,
  id: string,
  handle: string,
  parts: readonly R2UploadedPart[],
): Promise<{ size: number }> {
  const target = await part(access, id, handle);
  let size: number;
  try {
    size = (
      await access.context.env.packs
        .resumeMultipartUpload(target.key, target.uploadId)
        .complete([...parts])
    ).size;
  } catch (error) {
    return invalid(
      400,
      "the parts don't complete the upload: " +
        (error instanceof Error ? error.message : String(error)),
    );
  }
  RestoreSql.insertObject(access.context.sql, target.key, size, handle);
  return { size };
}

/**
 * What one call of the commit writes at most, whatever the repository's size: a call is one request,
 * and a Durable Object writes a request's changes at once, so a whole repository's in one outgrows it
 * (githost/githost's, on proof.githost.ai, Dec 19). Rows put in, or looked at by a derivation; and the
 * staged JSON's bytes, for rows that are large.
 */
const CALL: RestoreSql.Budget = { rows: 2_000, bytes: 4 << 20 };

/**
 * What an export leaves out as derived and no trigger keeps (export-tables.ts), or none kept yet in
 * the version that made the backup, built again by the
 * aspect each belongs to, a page at a time: each takes at most `limit` rows past `after` and answers
 * how many it took and the last; fewer than `limit` and it's done. Whether an open pull can merge
 * isn't exported either: its base is told it moved (merge/compute), a page of bases at a time.
 */
const DERIVED: readonly ((
  access: Repo.ContextAccess,
  after: string | null,
  limit: number,
  now: number,
) => { readonly taken: number; readonly last: string | number | undefined })[] =
  [
    (a, after, limit) =>
      CiSql.keepChecksLatestFrom(a.context.sql, Number(after ?? 0), limit),
    (a, after, limit) =>
      CiSql.keepStatusesLatestFrom(a.context.sql, Number(after ?? 0), limit),
    (a, after, limit) =>
      PullsSql.keepVerdictsFrom(a.context.sql, Number(after ?? 0), limit),
    (a, after, limit) => WatchesSql.putGlobsFrom(a.context.sql, after, limit),
    (a, after, limit) =>
      SubscriptionsSql.recountFrom(a.context.sql, after, limit),
    (a, after, limit) =>
      MergeSql.keepOpenFrom(a.context.sql, Number(after ?? 0), limit),
    (a, after, limit, now) => {
      const bases = MergeSql.selectOpenBases(a.context.sql, after ?? "", limit);
      for (const base of bases) MergeOps.baseMoved(a, base, null, now);
      return { taken: bases.length, last: bases.at(-1) };
    },
  ];

/**
 * Commit restore `id`, a bounded part at a time (restore-sql.ts): `done` once the repository is the
 * export's, and asked again then, answers the same. Each call goes on from where the last stopped,
 * so a call lost, or a Container started again, loses nothing; the client asks until it's done.
 *
 * The first call reserves the bytes stored at the payer (one Tenant call) and begins: the rebuilt
 * aspects are made at the export's migrations, and from then until it's done the repository is the
 * restore's (RepoDomain answers it alone, and holds its queue). Then the rows, the aspects brought
 * forward, and what's derived, each in steps of at most CALL. The last records `repo.edited`, so the
 * directory and the Tenant take the restored description, default branch and dates, settles the
 * reservation, and aborts the uploads never completed (at most MAX_OPEN_UPLOADS).
 */
async function commit(
  access: Repo.ContextAccess,
  id: string,
): Promise<{ done: boolean; rows: number }> {
  const subject = restorer(access);
  const { context } = access;
  const { sql } = context;
  const m = open(context, id);
  const begun = RestoreSql.progress(sql, id) ?? noSuchRestore();
  if (begun.phase === "done" || begun.phase === "held")
    return { done: true, rows: begun.rows };
  if (begun.phase === "undo")
    return invalid(
      409,
      "this restore ended before its commit did, which is being undone: begin another",
    );
  // Its protection rules come with it, as the restorer's (the audit log).
  const as = <T>(change: () => T): T =>
    AuditActs.byCaller(
      access,
      { now: Date.now(), from: { act: null, why: "restored" } },
      change,
    );
  if (begun.phase === "staged") {
    // A drain under way would go on into what the commit has half put in: after it.
    if (QueueSql.memory(sql).draining)
      throw new HttpError({
        status: 503,
        type: "busy",
        message: "the repository is busy: try the commit again",
      });
    const refused = RestoreSql.refusal(sql, m, MIGRATIONS);
    if (refused !== undefined) return invalid(409, refused);
    const repo = context.entity;
    const bytes = RestoreSql.selectBytes(sql);
    const held =
      bytes === 0
        ? undefined
        : await context.ports.tenant.reserve(repo.tenantId, {
            repoId: repo.repoId,
            bytes,
            use: "push",
          });
    if (held !== undefined && !held.ok) throw overLimit(held);
    const now = Date.now();
    as(() => {
      // Another call began it while this one waited for the payer: what this one held goes back.
      if (RestoreSql.progress(sql, id)?.phase !== "staged") {
        if (held !== undefined)
          PacksActor.enqueueSettleOf(sql, held.reservationId);
        return;
      }
      // The log it replaces may hold what this repository still owes others: kept to send.
      ReplicationOps.holdUnsent(context, now);
      RestoreSql.begin(context.storage, id, m, MIGRATIONS, {
        made: RestoreSql.madeByRestore(sql),
        reservation: held?.reservationId ?? null,
        bytes,
        // Its own time from here: one left unfinished is undone then (RepoDomain's alarm).
        until: now + KEEP_MS,
      });
      RefsSql.forget(sql);
    });
  }
  let rows = CALL.rows;
  let bytes = CALL.bytes;
  for (;;) {
    const p = RestoreSql.progress(sql, id) ?? noSuchRestore();
    const kept =
      p.kept ??
      ((): never => {
        throw new Error("restore: a commit begun keeps what it began from");
      })();
    if (p.phase === "rows") {
      if (rows <= 0 || bytes <= 0) return { done: false, rows: p.rows };
      const r = as(() => {
        const moved = RestoreSql.moveRows(
          sql,
          id,
          m,
          storageKey(context.entity.repoId),
          { rows, bytes },
        );
        if (moved.dangling !== undefined)
          return invalid(
            409,
            `a row of ${moved.dangling} references one the export doesn't have`,
          );
        if (!moved.left) RestoreSql.setPhase(sql, id, "forward");
        return moved;
      });
      rows -= r.moved;
      bytes -= r.bytes;
      RefsSql.forget(sql);
      continue;
    }
    if (p.phase === "forward") {
      as(() => RestoreSql.forward(context.storage, id, MIGRATIONS, kept));
      RefsSql.forget(sql);
      continue;
    }
    if (p.phase !== "derive") return noSuchRestore();
    const derive = DERIVED[p.step];
    if (derive !== undefined) {
      if (rows <= 0) return { done: false, rows: p.rows };
      const limit = rows;
      const taken = as(() => {
        const page = derive(access, p.after, limit, Date.now());
        if (page.taken < limit)
          RestoreSql.setPhase(sql, id, "derive", p.step + 1);
        else RestoreSql.setPhase(sql, id, "derive", p.step, String(page.last));
        return page.taken;
      });
      // A page that found nothing still looked: at least one.
      rows -= Math.max(1, taken);
      continue;
    }
    // The last: what stays bounded however large the repository.
    const now = Date.now();
    const uploads = as(() => {
      const open = RestoreSql.selectOpenUploads(sql, MAX_OPEN_UPLOADS);
      // Its schedule hooks, from the registration, with their tick: the queue isn't restored.
      PushHooksSchedule.plan(sql, PushHooksSql.selectRegistration(sql), now);
      // The other branches' overlap rows, a page per step.
      OverlapsOps.requestSweep(context, now);
      const after = RepoSql.select(sql) ?? noSuchRestore();
      context.entity = after;
      if (after.wikiOf !== null) WikiIndexNote.noteTip(sql, now);
      // The rows went in by table, so nothing counted them: what they store is summed here, once.
      StoredSql.recount(sql);
      StoredSql.queueSettle(sql, 0);
      // The packs it brought may supersede none, but collection's mark wasn't exported: arm it.
      CollectOps.rearm(sql, now);
      // Nor was the last scan's reachable set (export-tables.ts pack_reach): until one is taken here,
      // a read by id reads every pack it brought whole, what nothing reaches in them included. So a
      // scan is due at once.
      ReclaimOps.markReclaim(sql, now);
      // Deleted in the backup: it tells nobody of itself, which its undelete does, and stays shut until
      // markDeleted.
      if (m.deleted !== null) {
        RestoreSql.hold(sql, id, now + KEEP_MS);
        return open;
      }
      if (p.reservation !== null)
        PacksActor.enqueueSettleOf(sql, p.reservation);
      RecordEvent.event(
        context,
        {
          type: "repo.edited",
          actor:
            subject.accountId === null
              ? null
              : { accountId: subject.accountId, ownerId: subject.ownerId },
          subject: { kind: "repo", id: String(after.repoId) },
          payload: {
            name: after.name,
            visibility: after.visibility,
            defaultBranch: after.defaultBranch,
            renamedFrom: null,
            visibilityFrom: null,
            // The log it brought replaced this repository's own, its creation included: this says who.
            restore: true,
            // What the backup says it was, for publish: it's private here, whatever that says. Not of
            // one its owner made and had private: that's theirs to change.
            ...(kept.made ? { visibilityWas: m.repo.visibility } : {}),
          },
        },
        now,
        { act: Acts.NOBODY },
      );
      // The log it brought was never its to send, and its owner's Tenant has nothing of its issues and
      // pulls, so those are told from the queue; a wiki's pages by its index, which shares them.
      ReplicationOps.retell(context);
      RestoreSql.finish(sql, id);
      return open;
    });
    RefsSql.forget(sql);
    await abortOpen(context, uploads);
    return { done: true, rows: p.rows };
  }
}

/**
 * `POST /export-restore/:id/deleted`: a repository the backup has as deleted, deleted here too, with the
 * time it had left, once everything that names it is back: its collaborators, teams and who is shut
 * out, its wiki, and the agents' grants. Until then its commit holds it, so nobody undeletes it before
 * who may read it is settled. Asked again, it changes nothing. No calls.
 */
async function markDeleted(
  access: Repo.ContextAccess,
  id: string,
): Promise<void> {
  restorer(access);
  const { context } = access;
  const { sql } = context;
  // Marked once already, it's deleted and still restorable, as only a mark leaves it: asked again,
  // its first answer lost, it changes nothing, even once its restore has ended. One whose restore
  // stopped first is deleted with no time left (endHeld), and isn't marked.
  const marked = (): boolean => {
    const d = RepoSql.selectDeletion(sql);
    return (
      RepoSql.select(sql)?.state === "deleted" &&
      d !== undefined &&
      d.restorableUntil > Date.now()
    );
  };
  const begun = RestoreSql.select(sql, id);
  if ((begun === undefined || begun.phase === "done") && marked()) return;
  const { deleted } = open(context, id);
  const { phase } = RestoreSql.progress(sql, id) ?? noSuchRestore();
  if (deleted === null)
    return invalid(409, "the backup doesn't have this repository deleted");
  if (phase === "done")
    return invalid(409, "this restore ended before it was marked deleted");
  if (phase !== "held")
    return invalid(409, "commit the restore first: nothing holds it yet");
  // Who deleted it as this restore's own people map has them, as every other row of it names its
  // people: never a login looked up again here, where it may be someone else's.
  const target =
    deleted.by_id === null
      ? undefined
      : RestoreSql.selectPeople(sql).get(deleted.by_id);
  const byId = target === undefined || target === GHOST_ID ? null : target;
  const now = Date.now();
  AuditActs.byCaller(
    access,
    { now, from: { act: null, why: "restored" } },
    () => {
      // Asked twice at once, or ended meanwhile.
      const p = RestoreSql.progress(sql, id);
      if (p?.phase === "done" && marked()) return;
      if (p?.phase !== "held")
        return invalid(409, "this restore ended before it was marked deleted");
      if (p.reservation !== null)
        PacksActor.enqueueSettleOf(sql, p.reservation);
      RestoreSql.finish(sql, id);
      ReplicationOps.recordDeleted(context, now);
      enterWindow(
        context,
        {
          byId,
          lastSeq: EventsSql.lastSeq(sql),
          restorableUntil: now + Math.min(deleted.left_ms, RESTORE_WINDOW_MS),
        },
        // Its last change is the backup's, its deletion, as the commit put it: not this restore's time.
        RepoSql.select(sql)?.updatedAt ?? now,
      );
    },
  );
}

/**
 * `POST /export-restore/publish`: a restored repository made public, as its backup had it. A restore
 * leaves it private, and an administrator restoring a whole instance has no role in it to make it
 * public with. So this goes no further than the restore did: 409 for one the backup didn't have
 * public, that its owner made, or that anyone has acted in since. Its wiki follows it.
 */
async function publish(
  access: Repo.ContextAccess,
): Promise<{ visibility: "public" }> {
  const subject = await admin(access);
  const { context } = access;
  if (context.entity.wikiOf !== null)
    return invalid(422, "a wiki is public when its repository is");
  const now = Date.now();
  const params = { now, from: { act: null, why: "restored" } } as const;
  return AuditActs.byCaller(access, params, () => {
    const current = liveRow(context);
    // As editRepo has it (repo-ops.ts): a fork keeps the visibility it was made with, and the
    // acceptance battery's repositories stay private.
    if (current.parentId !== null)
      return invalid(422, "a fork's visibility can't be changed");
    if (current.ownerId === ACCEPTANCE_ORG_ID)
      return invalid(422, "acceptance repositories are always private");
    if (current.visibility === "public") return { visibility: "public" };
    if (!RestoreSql.publishable(context.sql))
      return invalid(
        409,
        "not a repository a restore made from a backup that had it public, or someone has worked in it since: its owner can make it public",
      );
    const after = RepoSql.update(
      context.sql,
      current,
      { visibility: "public" },
      now,
    );
    context.entity = after;
    RecordEvent.event(
      context,
      {
        type: "repo.edited",
        actor:
          subject.accountId === null
            ? null
            : { accountId: subject.accountId, ownerId: subject.ownerId },
        subject: { kind: "repo", id: String(after.repoId) },
        payload: {
          name: after.name,
          visibility: after.visibility,
          defaultBranch: after.defaultBranch,
          renamedFrom: null,
          visibilityFrom: current.visibility,
        },
      },
      now,
      { act: Acts.NOBODY },
    );
    return { visibility: "public" };
  });
}

/** What a step of undoing takes out at most: a call's worth, as a commit's step puts in. */
const UNDO_ROWS = CALL.rows;

/**
 * Abandon restore `id`: its staging goes, and its uploads still open are aborted. Objects it stored
 * stay until the repository's own go. One whose commit has begun is undone instead, a step now and
 * the rest by RepoDomain's alarm (undo), since what it put in grows with the repository.
 */
async function drop(access: Repo.ContextAccess, id: string): Promise<void> {
  restorer(access);
  await end(access.context, id, true);
}

/**
 * export/restore-expire: restore `id`'s staging goes if it's still open and its time is up, and its
 * uploads still open are aborted; one whose commit has begun and not finished is undone. Never throws.
 */
async function expire(context: Repo.Context, id: string): Promise<void> {
  await end(context, id, false);
}

/** End restore `id`: now (`asked`), or if its time is up. */
async function end(
  context: Repo.Context,
  id: string,
  asked: boolean,
): Promise<void> {
  const open = context.storage.transactionSync(() => {
    const p = RestoreSql.progress(context.sql, id);
    if (p === undefined) return [];
    if (!asked && p.until > Date.now()) return [];
    if (p.phase === "done") {
      RestoreSql.drop(context.sql);
      return [];
    }
    const uploads = RestoreSql.selectOpenUploads(context.sql, MAX_OPEN_UPLOADS);
    if (p.phase === "staged") RestoreSql.drop(context.sql);
    else if (p.phase !== "held") RestoreSql.setPhase(context.sql, id, "undo");
    return uploads;
  });
  endHeld(context, id, asked);
  await abortOpen(context, open);
  await undo(context);
}

/**
 * A deleted repository's restore that stopped before marking it (markDeleted): deleted here with no
 * time left, so its purge takes it. Emptied and left up, it would be a live repository that whoever
 * the restore had already given access reaches, where the backup had a deleted one; and who may read
 * it isn't known to be settled, so it can't be offered for undelete either.
 */
function endHeld(context: Repo.Context, id: string, asked: boolean): void {
  const { sql } = context;
  const now = Date.now();
  AuditActs.byNobody(
    context,
    { now, from: { act: null, why: "restored" } },
    () => {
      // Read again in the act's own transaction: marked or ended meanwhile, it's not this one's.
      const p = RestoreSql.progress(sql, id);
      if (p?.phase !== "held" || (!asked && p.until > now)) return;
      if (p.reservation !== null)
        PacksActor.enqueueSettleOf(sql, p.reservation);
      RestoreSql.finish(sql, id);
      ReplicationOps.recordDeleted(context, now);
      enterWindow(
        context,
        { byId: null, lastSeq: EventsSql.lastSeq(sql), restorableUntil: now },
        now,
      );
    },
  );
}

/**
 * A step of undoing the commit that has the repository, if one is being undone: at most UNDO_ROWS of
 * what it put in taken out (restore-sql.ts undoStep), its reservation released once it's all out.
 * Whether there's more: RepoDomain's alarm comes back for it.
 */
async function undo(context: Repo.Context): Promise<boolean> {
  const at = RestoreSql.committing(context.sql);
  if (at?.phase !== "undo") return false;
  const p = RestoreSql.progress(context.sql, at.id);
  if (p === undefined) return false;
  return context.storage.transactionSync(() => {
    if (p.kept === null) {
      RestoreSql.drop(context.sql);
      return false;
    }
    if (!RestoreSql.undoStep(context.storage, MIGRATIONS, p.kept, UNDO_ROWS))
      return true;
    StoredSql.recount(context.sql);
    if (p.reservation !== null)
      PacksActor.enqueueSettleOf(context.sql, p.reservation);
    RefsSql.forget(context.sql);
    return false;
  });
}

export type { RestoreSegmentMap as SegmentMap };
export {
  MAX_OPEN_UPLOADS,
  PART,
  commit,
  segment,
  complete,
  drop,
  expire,
  undo,
  key,
  markDeleted,
  part,
  publish,
  rows,
  start,
  stored,
  upload,
};

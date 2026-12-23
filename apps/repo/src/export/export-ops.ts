// The export aspect's ops: a snapshot started, read a page at a time, and dropped (or expired).
// Every route is the repository's admins' (members:admin) on api's S(api, export). Each call
// is one SQL transaction and at most one directory read: the owner's login at the start, a
// page of `people`'s logins, or those of the people a table page's JSON names.
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { requireService } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { type Migration, migrationKeys } from "@githost/lib/migrate";
import { opened } from "../git/git.ts";
import * as CollectOps from "../packs/collect-ops.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import { can, subjectOf, type Subject } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import type * as ExportActor from "./export-actor.ts";
import { migrateUnderExport } from "./export-migrate.ts";
import { MIGRATIONS } from "../repo/repo-domain.ts";
import * as ExportSql from "./export-sql.ts";
import { NOT_EXPORTED } from "./export-tables.ts";
import {
  API_ADMIN,
  API_EXPORT,
  EXPORT_FORMAT,
  HOLD_MS,
  PEOPLE,
  PEOPLE_PAGE,
  isBackup,
  type Manifest,
  type Page,
  type Preparing,
} from "./export.ts";

/**
 * The other objects an export lists: CI logs, release assets, images in what people wrote, files
 * kept in Git LFS, and the event log's segments past its window (githost#197).
 */
const PREFIXES = [
  "ci/{key}/logs/",
  "releases/{id}/",
  "images/{id}/",
  "lfs/{key}/",
  "{key}/events/",
];

/** No snapshot by that id: it was dropped, replaced by a newer one, or expired. */
const noSuchExport = (): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "no such export: it may have expired",
  });
};

/**
 * Who exports: the repository's admin (members:admin) on api's S(api, export), or a site
 * administrator on S(api, admin), whom api has asked auth about.
 */
async function admin(access: Repo.ContextAccess): Promise<Subject> {
  const o = opened(access);
  if (o?.claims.kind === "service" && o.claims.purpose === API_ADMIN.purpose) {
    const c = requireService(o, API_ADMIN);
    if (c.acting.kind !== "for")
      throw new HttpError({
        status: 403,
        type: "service-refused",
        message: "An administrator's export acts for the administrator",
      });
    return subjectOf(access);
  }
  requireService(o, API_EXPORT);
  return (await can(access, "members:admin")).subject;
}

/** A pack's R2 key under packs/ with its storage key as `{key}`: a fork's lie under its network's. */
const packPath = (key: string): string => key.replace(/^[^/]+\//, "{key}/");

/** Deleted for good, or being: nothing of it is anyone's to copy any more. */
const noSuchRepository = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/**
 * Snapshot the repository and describe it; replaces any snapshot open. The start fixes the moment
 * and takes the first step of counting its rows (ExportSql.prepareStep): a repository whose rows
 * fit in it is answered its manifest, any other that it's preparing, and export/prepare takes a step
 * at a time from there (githost#662).
 */
async function start(
  access: Repo.ContextAccess,
): Promise<Manifest | Preparing> {
  await admin(access);
  const { context } = access;
  // A site administrator's copy holds whatever is there (admin(): a site administrator's claim).
  const o = opened(access);
  const carry = isBackup(o);
  const repo = context.entity;
  const asked = RepoSql.selectDeletion(context.sql)?.byId ?? null;
  const logins = await context.ports.directory.logins([
    repo.ownerId,
    ...(asked === null ? [] : [asked]),
  ]);
  const owner = logins.get(repo.ownerId) ?? String(repo.ownerId);
  const now = Date.now();
  return context.storage.transactionSync(() => {
    // After the await: it may have been deleted, undeleted or purged meanwhile.
    const { state } = RepoSql.select(context.sql) ?? noSuchRepository();
    if (state === "deleting") return noSuchRepository();
    const deletion =
      state === "live" ? undefined : RepoSql.selectDeletion(context.sql);
    if (deletion !== undefined && deletion.byId !== asked)
      throw new HttpError({
        status: 503,
        type: "busy",
        message: "the repository was just deleted: try again",
      });
    const { tables, tops, unlisted, people } = ExportSql.snapshot(
      context.sql,
      carry,
    );
    const m: Manifest = {
      format: EXPORT_FORMAT,
      id: crypto.randomUUID(),
      repo: {
        id: repo.repoId,
        full_name: owner + "/" + context.entity.name,
        visibility: context.entity.visibility,
        default_branch: context.entity.defaultBranch,
      },
      deleted:
        deletion === undefined
          ? null
          : {
              at: new Date(deletion.startedAt).toISOString(),
              by:
                deletion.byId === null
                  ? null
                  : (logins.get(deletion.byId) ?? null),
              by_id: deletion.byId,
              left_ms: Math.max(0, deletion.restorableUntil - now),
            },
      exported_at: new Date(now).toISOString(),
      migrations: migrationKeys(MIGRATIONS),
      tables,
      packs: PacksSql.select(context.sql).map((p) => ({
        key: packPath(p.key),
        r2: p.key,
        bytes: p.bytes,
        objects: p.objects,
      })),
      prefixes: PREFIXES,
      not_exported: NOT_EXPORTED,
      unlisted,
    };
    const until = now + HOLD_MS;
    const begun: ExportSql.Progress = {
      at: 0,
      after: "0",
      rows: tables.map(() => 0),
      people,
    };
    ExportSql.insert(context.sql, m, tops, until, begun);
    QueueSql.enqueue<ExportActor.Message>(
      context.sql,
      { type: "export/expire", id: m.id },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: until },
    );
    return step(context, m, tops, begun);
  });
}

/**
 * A step of the export `m`'s preparation from `p`, in the caller's transaction: its manifest once
 * it's prepared, else that it's preparing, with export/prepare queued for the next step.
 */
function step(
  context: Repo.Context,
  m: Manifest,
  tops: Readonly<Record<string, ExportSql.Top>>,
  p: ExportSql.Progress,
): Manifest | Preparing {
  const next = ExportSql.prepareStep(context.sql, m, tops, p);
  if ("manifest" in next) {
    ExportSql.update(context.sql, m.id, next.manifest, undefined);
    return next.manifest;
  }
  ExportSql.update(context.sql, m.id, m, next.progress);
  QueueSql.enqueue<ExportActor.Message>(
    context.sql,
    { type: "export/prepare", id: m.id },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
  return { id: m.id, preparing: true };
}

/**
 * export/prepare: the next step of the export `id`'s preparation, if it's open and still
 * preparing. One that ended, or was replaced, meanwhile is left: its own export/expire, or the
 * drop that ended it, took its triggers.
 */
function prepare(context: Repo.Context, id: string): void {
  context.storage.transactionSync(() => {
    const open = ExportSql.select(context.sql, id);
    if (open?.progress === undefined) return;
    step(context, open.manifest, open.tops, open.progress);
  });
}

/** Not until it's prepared: its pages and objects wait for its manifest. */
const stillPreparing = (): never => {
  throw new HttpError({
    status: 409,
    type: "conflict",
    message:
      "the export is still being prepared: read its manifest until it's ready",
  });
};

/** The open snapshot's manifest, if `id` names it. */
async function manifest(
  access: Repo.ContextAccess,
  id: string,
): Promise<Manifest | Preparing> {
  await admin(access);
  const open = ExportSql.select(access.context.sql, id) ?? noSuchExport();
  hold(access.context, id);
  return open.progress === undefined
    ? open.manifest
    : { id: open.manifest.id, preparing: true };
}

/** A read of the open export `id`: its client is there, so it's held HOLD_MS again. */
function hold(context: Repo.Context, id: string): void {
  ExportSql.hold(context.sql, id, Date.now() + HOLD_MS);
}

/** A page of `table` as it was at the snapshot's moment, after row `after`. */
async function page(
  access: Repo.ContextAccess,
  id: string,
  table: string,
  after: string,
): Promise<Page> {
  await admin(access);
  const { context } = access;
  const open = ExportSql.select(context.sql, id) ?? noSuchExport();
  hold(context, id);
  if (open.progress !== undefined) return stillPreparing();
  const t = open.manifest.tables.find((x) => x.name === table);
  if (t === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "no such table in this export",
    });
  // An upgrade in the middle kept the snapshot only if it left it whole (ExportOps.migrate).
  const top = open.tops[table];
  const from = ExportSql.parseAfter(top, after);
  if (from === undefined)
    throw new HttpError({
      status: 400,
      type: "validation",
      message:
        "after must be a page's next: a row number, or a table without rowids' key",
    });
  if (table === PEOPLE) {
    const ids = ExportSql.selectPeople(
      context.sql,
      typeof from === "number" ? from : 0,
      PEOPLE_PAGE,
    );
    const logins =
      ids.length === 0
        ? new Map<number, string>()
        : await context.ports.directory.logins(ids);
    return {
      columns: t.columns,
      // An id the directory no longer has is a login of null.
      rows: ids.map((n) => [n, logins.get(n) ?? null]),
      next: ids.length === PEOPLE_PAGE ? String(ids.at(-1) ?? 0) : null,
      people: [],
    };
  }
  if (top === undefined) return noSuchExport();
  const { named, ...rows } = ExportSql.selectPage(context.sql, t, top, from);
  const logins =
    named.length === 0
      ? new Map<number, string>()
      : await context.ports.directory.logins(named);
  return {
    ...rows,
    people: named.map((n) => [n, logins.get(n) ?? null] as const),
  };
}

/** End the snapshot `id`, if it's the one open: its triggers, saved rows and pins go. */
async function drop(access: Repo.ContextAccess, id: string): Promise<void> {
  await admin(access);
  const { context } = access;
  context.storage.transactionSync(() => {
    if (ExportSql.select(context.sql, id) !== undefined) end(context);
  });
}

/** Drop the snapshot, and arm collect for the packs it pinned: they're garbage it may take now. */
function end(context: Repo.Context): void {
  ExportSql.drop(context.sql);
  CollectOps.rearm(context.sql, Date.now());
}

/**
 * export/expire: the snapshot `id` is dropped if it's still open and unread for HOLD_MS; one read
 * since is looked at again when its hold ends. One message is waiting for each open export.
 */
function expire(context: Repo.Context, id: string): void {
  context.storage.transactionSync(() => {
    const open = ExportSql.select(context.sql, id);
    if (open === undefined) return;
    if (open.until <= Date.now()) end(context);
    else
      QueueSql.enqueue<ExportActor.Message>(
        context.sql,
        { type: "export/expire", id },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: open.until },
      );
  });
}

/** The repository's migrations under an open snapshot (export-migrate.ts), its packs collected again once it's dropped. */
function migrate(
  storage: DurableObjectStorage,
  list: readonly Migration[],
): void {
  migrateUnderExport(storage, list, () => {
    CollectOps.rearm(storage.sql, Date.now());
  });
}

export { admin, drop, expire, hold, manifest, migrate, page, prepare, start };

// The lfs aspect's ops (backend-ops): who may send a file here or read one, and the writes, each one
// transaction after its can().
// - Sending needs what a push needs: contents:write, or a pull request that lets a maintainer push to
//   the branch being pushed.
// - Reading needs what a clone needs: contents:read. A file is named by its SHA-256, which anybody may
//   have seen elsewhere, so a batch looks only at this repository's own rows, and never says that a
//   file is on githost but not here.
// - A file that's here is never signed for again: nobody is given an address that writes to it.
//
// Bounds: a batch makes can()'s calls and one reservation, however many files; a verify makes can()'s
// and one look in R2; the rest is rows, at most MAX_BATCH.
//
// Interleaving: can(), the reservation and R2 are awaited; each transaction after them reads its rows
// again.
import { countItems } from "@githost/lib/row-meter-part";
import { HttpError } from "@githost/lib/http-error";
import { directR2 } from "@githost/lib/presign";
import * as PacksActor from "../packs/packs-actor.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { authorOf } from "../repo/acting.ts";
import { allows, can, type Answer as CanAnswer } from "../repo/can.ts";
import { overLimitWords } from "../repo/over-limit.ts";
import type * as Repo from "../repo/repo.ts";
import { roleOnce } from "../git/git-receive.ts";
import * as LfsActor from "./lfs-actor.ts";
import * as LfsSql from "./lfs-sql.ts";
import type * as Lfs from "./lfs.ts";
import { MAX_BATCH, MAX_BYTES, MAX_THROUGH_BYTES, ownPrefix } from "./lfs.ts";

/** The most one file may be here: less where it passes through githost. */
const mostBytes = (context: Repo.Context): number =>
  directR2(context.env) === undefined ? MAX_THROUGH_BYTES : MAX_BYTES;

/**
 * Whether the caller may push here. Someone a pull request lets push to one branch of this fork is
 * asked about by that branch, which git-lfs names: without it, they're refused, since a yes with no
 * branch would let anybody store files on this owner's account.
 */
async function mayPush(
  access: Repo.ContextAccess,
  ref: string | undefined,
): Promise<CanAnswer> {
  const once = roleOnce(access);
  try {
    return await can(once, "contents:write", { namesRefs: true });
  } catch (error) {
    if (
      ref === undefined ||
      access.context.entity.parentId === null ||
      !(error instanceof HttpError) ||
      (error.status !== 403 && error.status !== 404)
    )
      throw error;
    try {
      return await can(once, "contents:write", {
        ref,
        create: RefsSql.select(access.context.sql, ref) === undefined,
        maintainers: true,
      });
    } catch (again) {
      if (again instanceof HttpError && again.status < 500) throw error;
      throw again;
    }
  }
}

/** `files` with each named once: a client may name one twice. The last size it gives stands. */
const once = (files: readonly Lfs.Asked[]): Lfs.Asked[] => [
  ...new Map(files.map((f) => [f.oid, f])).values(),
];

function tooMany(): never {
  throw new HttpError({
    status: 413,
    type: "too-large",
    message: "a batch names at most " + String(MAX_BATCH) + " files",
  });
}

/** A new batch's keys: a random id they share, so that R2 can list them together, then each its number. */
const newKeys = (repoId: number): (() => string) => {
  const prefix = ownPrefix(repoId) + crypto.randomUUID() + "/";
  let n = 0;
  return () => prefix + String(n++);
};

/** What of a file isn't counted here yet: all of it, or what a corrected size adds. */
const uncounted = (file: Lfs.Asked, held: Lfs.Val | undefined): number =>
  file.bytes - (held?.bytes ?? 0);

/** Whether a file is to be sent: it isn't here, and one may be that large. */
const isWanted = (
  file: Lfs.Asked,
  held: Lfs.Val | undefined,
  most: number,
): boolean => held?.state !== "here" && file.bytes <= most;

function answerOf(
  file: Lfs.Asked,
  held: Lfs.Val | undefined,
  most: number,
): Lfs.Answer {
  if (held?.state === "here")
    return held.bytes === file.bytes
      ? { ...file, is: "here", key: held.key }
      : { ...file, is: "other-size", held: held.bytes };
  if (file.bytes > most) return { ...file, is: "too-large" };
  return held === undefined
    ? { ...file, is: "missing" }
    : { ...file, is: "wanted", key: held.key };
}

/** The files a client is about to send: a row for each that isn't here, its storage reserved first. */
async function expectFiles(
  access: Repo.ContextAccess,
  batch: Lfs.Batch,
  now: number,
): Promise<Lfs.Batched> {
  const uploader = authorOf(await mayPush(access, batch.ref));
  const { context } = access;
  const { sql, entity } = context;
  const files = once(batch.files);
  const most = mostBytes(context);
  /** The bytes this batch adds, as the rows stand now. */
  const adds = (): number =>
    files.reduce((sum, file) => {
      const held = LfsSql.select(sql, file.oid);
      return isWanted(file, held, most) ? sum + uncounted(file, held) : sum;
    }, 0);
  const asked = adds();
  let reservationId = "";
  if (asked > 0) {
    const room = await context.ports.tenant.reserve(entity.tenantId, {
      repoId: entity.repoId,
      bytes: asked,
      use: "push",
    });
    if (!room.ok) return { overLimit: overLimitWords(room) };
    ({ reservationId } = room);
  }
  return context.storage.transactionSync(() => {
    const added = adds();
    const newKey = newKeys(entity.repoId);
    const answers = files.map((file) => {
      if (isWanted(file, LfsSql.select(sql, file.oid), most))
        LfsSql.expect(sql, file, newKey(), uploader, now);
      return answerOf(file, LfsSql.select(sql, file.oid), most);
    });
    if (added !== 0 || reservationId !== "")
      PacksActor.enqueueStored(sql, added, reservationId);
    if (answers.some((a) => a.is === "wanted"))
      LfsActor.ensureExpire(context, now);
    return { files: answers, most };
  });
}

/**
 * `POST /lfs/batch`: for each file, whether it's here, and for an upload, where one that isn't is to
 * be sent. `is: "wanted"` only ever answers an upload.
 */
async function batch(
  access: Repo.ContextAccess,
  asked: Lfs.Batch,
  now: number,
): Promise<Lfs.Batched> {
  if (asked.files.length > MAX_BATCH) tooMany();
  countItems(asked.files.length);
  if (asked.operation === "upload")
    return await expectFiles(access, asked, now);
  await allows(access, "contents:read");
  const { sql } = access.context;
  return {
    most: mostBytes(access.context),
    files: once(asked.files).map((file) => {
      const held = LfsSql.select(sql, file.oid);
      return answerOf(
        file,
        held?.state === "here" ? held : undefined,
        Number.MAX_SAFE_INTEGER,
      );
    }),
  };
}

const NOT_ASKED =
  "githost wasn't told to expect this file. Push it again with git lfs push.";
const NOT_ARRIVED =
  "This file didn't arrive whole. Push it again with git lfs push.";

/** `POST /lfs/verify`: git-lfs sent a file, so R2 is asked for it, and the file is here once it's found. */
async function verify(
  access: Repo.ContextAccess,
  asked: Lfs.Verify,
): Promise<Lfs.Verified> {
  await mayPush(access, asked.ref);
  const { context } = access;
  const held = LfsSql.select(context.sql, asked.oid);
  if (held === undefined || held.bytes !== asked.bytes)
    return { here: false, message: NOT_ASKED };
  if (held.state === "here") return { here: true };
  const object = await context.env.packs.head(held.key);
  if (object === null || !LfsActor.isFile(object, held))
    return { here: false, message: NOT_ARRIVED };
  const marked = context.storage.transactionSync(
    () =>
      // The moment it's marked, not the request's: files are handed to forks in the order they came.
      LfsSql.markHere(context.sql, held, Date.now()) ||
      LfsSql.select(context.sql, asked.oid)?.state === "here",
  );
  return marked ? { here: true } : { here: false, message: NOT_ASKED };
}

/** An HttpError's type for a file that isn't here, as against a repository the caller can't see. */
const NO_FILE = "lfs-no-file";

const notHere = (): never => {
  throw new HttpError({
    status: 404,
    type: NO_FILE,
    message: "This file isn't on githost",
  });
};

/** `POST /lfs/read {oid}`: where a file that's here is, for a caller who may read the repository. */
async function read(
  access: Repo.ContextAccess,
  oid: string,
): Promise<Lfs.Place> {
  await allows(access, "contents:read");
  const held = LfsSql.select(access.context.sql, oid);
  return held?.state === "here"
    ? { key: held.key, bytes: held.bytes }
    : notHere();
}

/** `POST /lfs/write {oid, ref?}`: where a file that's expected is to be written, for one who may push. */
async function write(
  access: Repo.ContextAccess,
  oid: string,
  ref: string | undefined,
): Promise<Lfs.Place> {
  await mayPush(access, ref);
  const held = LfsSql.select(access.context.sql, oid);
  return held?.state === "expected"
    ? { key: held.key, bytes: held.bytes }
    : notHere();
}

export { NO_FILE, batch, read, verify, write };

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
import * as RefsSql from "../refs/refs-sql.ts";
import { authorOf } from "../repo/acting.ts";
import { allows, can, type Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { roleOnce } from "../git/git-receive.ts";
import * as LfsActor from "./lfs-actor.ts";
import { answerOf, expectAll, once } from "./lfs-expect.ts";
import * as GithubFiles from "../github-import/github-files.ts";
import * as LfsSql from "./lfs-sql.ts";
import { useOf } from "./lfs-use.ts";
import type * as Lfs from "./lfs.ts";
import { MAX_BATCH, MAX_BYTES, MAX_THROUGH_BYTES } from "./lfs.ts";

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

function tooMany(): never {
  throw new HttpError({
    status: 413,
    type: "too-large",
    message: "a batch names at most " + String(MAX_BATCH) + " files",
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
  const { sql } = access.context;
  if (asked.operation === "upload") {
    const told = await expectAll(
      access.context,
      authorOf(await mayPush(access, asked.ref)),
      asked.files,
      mostBytes(access.context),
      now,
    );
    return "overLimit" in told
      ? told
      : {
          ...told,
          // git-lfs sends it again, as somebody asked it to. A save of a clone that still has it doesn't.
          files: told.files.map((file) =>
            file.is === "wanted"
              ? { ...file, removed: LfsSql.selectRemoved(sql, file.oid)?.at }
              : file,
          ),
        };
  }
  await allows(access, "contents:read");
  const isComing = GithubFiles.comingOf(sql);
  return {
    most: mostBytes(access.context),
    files: once(asked.files).map((file) => {
      const held = LfsSql.select(sql, file.oid);
      return held?.state === "here"
        ? answerOf(file, held, Number.MAX_SAFE_INTEGER)
        : {
            ...file,
            is: "missing",
            removed: LfsSql.selectRemoved(sql, file.oid)?.at,
            coming: isComing(file.oid) ? true : undefined,
          };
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

/**
 * `GET /lfs/files/:oid`: for somebody who may write, where the default branch uses a file that's here, and
 * who removed one that isn't.
 */
async function stand(
  access: Repo.ContextAccess,
  oid: string,
): Promise<Lfs.Stand> {
  await can(access, "contents:write", { namesRefs: true });
  const { context } = access;
  const held = LfsSql.select(context.sql, oid);
  return held?.state === "here"
    ? { here: true, use: await useOf(context, held) }
    : { here: false, removed: LfsSql.selectRemoved(context.sql, oid) };
}

/** An HttpError's type for a file the default branch uses, or may. */
const IN_USE = "lfs-in-use";

/** Refuse once, naming what uses the file: asked again with in_use=true, it's removed. */
function requireUnused(use: Lfs.Use): void {
  if (use.files === 0) return;
  const branch = use.branch ?? "the default branch";
  const others = (use.files ?? 0) - 1;
  throw new HttpError({
    status: 409,
    type: IN_USE,
    message:
      (use.files === undefined
        ? "githost couldn't tell whether " + branch + " uses this file. "
        : branch +
          " uses this file, as " +
          String(use.paths[0]) +
          (others > 0 ? " and " + String(others) + " more" : "") +
          ". A new clone won't have it. ") +
      "To remove it all the same, ask again with in_use=true.",
  });
}

/**
 * `DELETE /lfs/files/:oid`: an administrator removes a file for good, whoever sent it. The pointers in
 * the history stay, so it's missing from now, until somebody sends it again. `inUse`: they were told the
 * default branch uses it.
 */
async function remove(
  access: Repo.ContextAccess,
  oid: string,
  inUse: boolean,
  now: number,
): Promise<void> {
  const { accountId, ownerId } = (await can(access, "members:admin")).subject;
  if (accountId === null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "Removing a file is recorded with who did it: act as an account, not a service",
    });
  const { context } = access;
  const { sql } = context;
  const found = LfsSql.select(sql, oid);
  if (found?.state !== "here") return notHere();
  if (!inUse) requireUnused(await useOf(context, found));
  context.storage.transactionSync(() => {
    const held = LfsSql.select(sql, oid);
    if (held?.state !== "here") return notHere();
    LfsActor.letGo(context, [held], now);
    LfsSql.insertRemoved(sql, held, { accountId, ownerId }, now);
    if (held.standing !== "pull")
      LfsSql.noteMissing(sql, [[held.oid, held.bytes]]);
  });
}

export { IN_USE, NO_FILE, batch, read, remove, stand, verify, write };

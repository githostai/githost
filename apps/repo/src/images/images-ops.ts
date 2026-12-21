// The images aspect's ops (backend-ops): who may put an image here, read one and delete one, and
// the writes, each one transaction after its can().
// - Uploading needs what commenting needs: issues:write or pulls:write (a person with read on a
//   public repository, or a token's or an agent's grant with either permission). A CI job's token
//   and a credential that only reads here as a visitor are refused (actingOf), so an upload always
//   has an account to count against its cap.
// - Reading needs what reading the conversation needs: issues:read or pulls:read. Every refusal
//   answers exactly as a missing image does, so nobody can learn which images a repository holds.
// - Deleting is for the image's uploader, and for whoever may delete others' comments (triage).
//
// Bounds: the reserve makes at most 2 subrequests (can()'s Tenant call, asked once for both
// permissions, and the reserve at the image's payer); the download and the delete at most 1 (can()'s);
// the complete and the abort none. Bytes are counted and deleted after the transaction, by the
// actor queue (images-actor.ts).
//
// Interleaving: each write's can() awaits (the Tenant); its transaction re-reads the row.
import { HttpError } from "@githost/lib/http-error";
import { actingOf } from "../repo/acting.ts";
import type { Action } from "../repo/actions.ts";
import { rank } from "../repo/actions.ts";
import { allows, can, type Answer as CanAnswer } from "../repo/can.ts";
import { overLimit } from "../repo/over-limit.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Tenant from "../repo/tenant-port.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as ImagesActor from "./images-actor.ts";
import * as ImagesSql from "./images-sql.ts";
import type * as Images from "./images.ts";
import {
  MAX_DELETABLE,
  MAX_IMAGE_BYTES,
  MAX_UPLOADS_A_DAY,
  UPLOADS_WINDOW_MS,
  imageKey,
  isImageType,
  payerOf,
} from "./images.ts";

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

/** The one answer for an image that's missing, hidden, or not yet uploaded. */
const notFound = (): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "Image not found",
  });
};

/**
 * The owner's plan refusing an image from someone it let in: whose storage is full, and who can make
 * room. The plan's own words name the owner's largest repositories and what it has used, which aren't
 * for everyone who may read this one.
 */
function ownerFull(held: Tenant.OverLimit): HttpError {
  const owner = held.limit?.account ?? "its owner";
  return new HttpError({
    status: 403,
    type: "over-limit",
    message:
      "Images here count against the storage of " +
      owner +
      ", which is full. Deleting your own elsewhere won't help: ask " +
      owner +
      ", or an administrator of this repository, to free space or upgrade the plan.",
  });
}

/** Whether a can() refusal is one a caller who may read gets for a write (not a missing repository). */
const isRefusal = (e: unknown): boolean =>
  e instanceof HttpError && (e.status === 401 || e.status === 403);

/**
 * `access` with its Tenant's role asked at most once: the first answer serves every can() after it,
 * so asking for issues and then for pull requests is one subrequest.
 */
function askingOnce(access: Repo.ContextAccess): Repo.ContextAccess {
  const { ports } = access.context;
  let answer: ReturnType<Tenant.Port["role"]> | undefined;
  const tenant: Tenant.Port = {
    ...ports.tenant,
    role: (tenantId, q) => (answer ??= ports.tenant.role(tenantId, q)),
  };
  return {
    ...access,
    context: { ...access.context, ports: { ...ports, tenant } },
  };
}

/**
 * can() for `first`, or for `second` where `first` is refused to a caller who may read: an image
 * belongs to the conversation, whether it's on an issue or a pull request. The refusal is the
 * first's, which names issues.
 */
async function eitherOf(
  access: Repo.ContextAccess,
  first: Action,
  second: Action,
): Promise<CanAnswer> {
  const once = askingOnce(access);
  try {
    return await can(once, first);
  } catch (error) {
    if (!isRefusal(error)) throw error;
    try {
      return await can(once, second);
    } catch {
      throw error;
    }
  }
}

/** Whether the caller may read the conversation here: issues:read or pulls:read. */
async function mayRead(access: Repo.ContextAccess): Promise<boolean> {
  const once = askingOnce(access);
  for (const action of ["issues:read", "pulls:read"] as const)
    try {
      await allows(once, action);
      return true;
    } catch (error) {
      if (!(error instanceof HttpError) || error.status >= 500) throw error;
    }
  return false;
}

/**
 * `POST /images/reserve` (RepoService, on the caller's seal): a new `uploading` image and the R2 key
 * its bytes go to. 404 where the caller can't read the repository; 401 or 403 where they can but may
 * not comment; 429 past MAX_UPLOADS_A_DAY of theirs here; 422 bytes outside 1 to MAX_IMAGE_BYTES or
 * a type that isn't an image's; and 403 over-limit past the storage plan it counts against (payerOf).
 */
async function reserveImage(
  access: Repo.ContextAccess,
  reserve: Images.Reserve,
  now: number,
): Promise<Images.Reserved> {
  const { context } = access;
  if (
    !Number.isSafeInteger(reserve.bytes) ||
    reserve.bytes < 1 ||
    reserve.bytes > MAX_IMAGE_BYTES
  )
    invalid("an image is 1 byte to 10 MiB");
  if (!isImageType(reserve.type))
    invalid("an image is a PNG, JPEG, GIF or WebP");
  const acting = actingOf(
    access,
    await eitherOf(access, "issues:write", "pulls:write"),
  );
  const uploader = acting.actor;
  const capped = (): void => {
    if (
      ImagesSql.countRecent(
        context.sql,
        uploader.accountId,
        now - UPLOADS_WINDOW_MS,
        MAX_UPLOADS_A_DAY,
      ) >= MAX_UPLOADS_A_DAY
    )
      throw new HttpError({
        status: 429,
        type: "rate-limited",
        message:
          "you've put " +
          String(MAX_UPLOADS_A_DAY) +
          " images into this repository in the last day; try again later",
      });
  };
  // Refused before the storage plan is asked, and again in the transaction, which re-reads it.
  capped();
  const repo = context.entity;
  const payerId = payerOf(repo, uploader, acting.role);
  const held = await context.ports.tenant.reserve(payerId ?? repo.tenantId, {
    repoId: repo.repoId,
    bytes: reserve.bytes,
    use: "image",
    // An uploader's payer hears its images' total (images/count), so room is held only near its limit.
    ...(payerId === undefined ? {} : { counted: true }),
  });
  if (!held.ok) {
    const pays =
      (uploader.ownerId ?? uploader.accountId) === (payerId ?? repo.tenantId);
    throw pays || rank(acting.role) >= rank("admin")
      ? overLimit(held)
      : ownerFull(held);
  }
  const imageId = crypto.randomUUID();
  return context.storage.transactionSync(() => {
    capped();
    const image = ImagesSql.insertImage(context.sql, {
      repoId: repo.repoId,
      imageId,
      type: reserve.type,
      bytes: reserve.bytes,
      uploader,
      payerId,
      now,
    });
    ImagesActor.enqueueExpireUpload(context, imageId, now);
    // Counted while its row exists.
    if (payerId === undefined)
      PacksActor.enqueueSettleOf(
        context.sql,
        "image:" + String(repo.repoId) + ":" + imageId,
        held.reservationId,
        image.bytes,
      );
    else {
      ImagesSql.addPayerBytes(context.sql, payerId, image.bytes);
      ImagesActor.enqueueCount(context, payerId, held.reservationId, now);
    }
    return { image, key: imageKey(repo.repoId, imageId) };
  });
}

/**
 * `POST /images/:id/complete` (RepoService, for the uploader): the bytes are in R2, so the image is
 * `uploaded`. 422 when R2 holds another size than was reserved; completing twice answers the same.
 * No subrequest: the reserve checked the uploader, and only RepoService's claim gets here.
 */
function completeImage(
  access: Repo.ContextAccess,
  imageId: string,
  complete: Images.Complete,
  uploader: Repo.AccountId,
  now: number,
): Images.Val {
  const { context } = access;
  return context.storage.transactionSync(() => {
    const image = ImagesSql.selectImage(context.sql, imageId) ?? notFound();
    if (image.uploader.accountId !== uploader) notFound();
    if (complete.bytes !== image.bytes)
      invalid(
        "the upload has " +
          String(complete.bytes) +
          " bytes, not the " +
          String(image.bytes) +
          " reserved",
      );
    if (image.state === "uploaded") return image;
    return ImagesSql.markUploaded(context.sql, imageId, now) ?? notFound();
  });
}

/**
 * `POST /images/:id/abort` (RepoService, for the uploader): an upload that failed is removed now,
 * its bytes uncounted and its key deleted by the queue. An uploaded image, or one gone, is left.
 */
function abortImage(
  access: Repo.ContextAccess,
  imageId: string,
  uploader: Repo.AccountId,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    const image = ImagesSql.selectImage(context.sql, imageId);
    if (image === undefined || image.state !== "uploading") return;
    if (image.uploader.accountId !== uploader) notFound();
    ImagesActor.removeImage(context, image, now);
  });
}

/**
 * `POST /images/:id/download` (RepoService, on the caller's seal): where an uploaded image's bytes
 * are, for a caller who may read the conversation here. Every refusal is the missing image's 404.
 * Nothing is written, so a read costs the object no row.
 */
async function downloadImage(
  access: Repo.ContextAccess,
  imageId: string,
): Promise<Images.Download> {
  if (!(await mayRead(access))) return notFound();
  const image = ImagesSql.selectImage(access.context.sql, imageId);
  if (image === undefined || image.state !== "uploaded") return notFound();
  return {
    key: imageKey(image.repoId, image.imageId),
    type: image.type,
    bytes: image.bytes,
  };
}

/**
 * `DELETE /images/:id`: the image gone for good, its bytes deleted by the queue, so every page that
 * shows it answers as missing from then on. Its uploader, or whoever may triage here (who may delete
 * others' comments), with what commenting needs. 404 for a caller who can't read the repository, or
 * no such image; 401 or 403 for one who can read it but may do neither.
 */
async function deleteImage(
  access: Repo.ContextAccess,
  imageId: string,
  now: number,
): Promise<void> {
  const { context } = access;
  // What commenting needs, so a credential narrowed to reading deletes nothing; can() answers a
  // caller who can't read the repository as missing.
  const acting = actingOf(
    access,
    await eitherOf(access, "issues:write", "pulls:write"),
  );
  context.storage.transactionSync(() => {
    const image = ImagesSql.selectImage(context.sql, imageId) ?? notFound();
    if (
      image.uploader.accountId !== acting.actor.accountId &&
      rank(acting.role) < rank("triage")
    )
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message: "only the image's uploader or someone with triage access",
      });
    ImagesActor.removeImage(context, image, now);
  });
}

/**
 * `POST /images/deletable {ids}`: which of `ids` the caller may delete, so a page offers deleting
 * only those: their own, or every one here for whoever may triage. None for a caller who can read
 * but not comment; 404 for one who can't read the repository. Ids that aren't here, or are gone,
 * aren't answered. At most MAX_DELETABLE ids (422 past it).
 */
async function deletableImages(
  access: Repo.ContextAccess,
  ids: readonly string[],
): Promise<string[]> {
  if (ids.length > MAX_DELETABLE)
    invalid("at most " + String(MAX_DELETABLE) + " ids");
  let acting: ReturnType<typeof actingOf>;
  try {
    acting = actingOf(
      access,
      await eitherOf(access, "issues:write", "pulls:write"),
    );
  } catch (error) {
    if (isRefusal(error)) return [];
    throw error;
  }
  return ImagesSql.selectPresent(
    access.context.sql,
    ids,
    rank(acting.role) >= rank("triage") ? undefined : acting.actor.accountId,
  );
}

export {
  reserveImage,
  completeImage,
  abortImage,
  downloadImage,
  deleteImage,
  deletableImages,
};

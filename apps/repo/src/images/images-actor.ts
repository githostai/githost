// The images aspect's queued work (backend-actor), as release files' (releases-actor.ts), for the
// same reasons: R2 and the Tenant aren't in the object's transaction, so what a transaction decides
// about them is queued in it.
// - images/count: how many bytes of images one payer has here now, told to its Tenant, one call
//   (githost#488). An outsider's image in a public repository counts against whoever pays for them
//   (payerOf), so a repository can have as many payers as outsiders with images here: each is told
//   alone. Everyone else's counts with the repository, settled as release files are (packs/settle). It
//   says the total and never a change, so a repeat is a no-op.
// - images/delete-objects: the R2 delete of images whose rows a transaction removed, one R2 call.
// - images/expire-upload, STALE_UPLOAD_MS after a reserve: an upload that never completed is removed
//   then, so a dead upload holds none of its payer's storage for longer. No call of its own.
// - images/forget, UPLOADS_WINDOW_MS after a removed image was reserved: its row, kept as gone so
//   the uploader's daily cap still counts it (deleting an image doesn't give the upload back),
//   deleted. No call of its own.
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as PacksActor from "../packs/packs-actor.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import type * as Repo from "../repo/repo.ts";
import { STALE_UPLOAD_MS, UPLOADS_WINDOW_MS, imageKey } from "./images.ts";
import type * as Images from "./images.ts";
import * as ImagesSql from "./images-sql.ts";

/** The longest a failed call waits before it's tried again. */
const RETRY_CAP_MS = 3600_000;

/** Payers a purge's step tells: with the purge's other calls in one run, within its declared cost. */
const UNCOUNT_PAGE = 2;

/** The most keys one delete carries: R2's delete takes up to 1000. */
const DELETE_KEYS = 1000;

interface ImagesDeleteObjectsMessage {
  readonly type: "images/delete-objects";
  readonly keys: readonly string[];
  readonly failures: number;
}

interface ImagesCountMessage {
  readonly type: "images/count";
  readonly payerId: Repo.AccountId;
  readonly failures: number;
  /** The room its reserve held, released as the image counts; absent when none was. */
  readonly reservationId?: string | undefined;
}

interface ImagesExpireUploadMessage {
  readonly type: "images/expire-upload";
  readonly imageId: string;
}

interface ImagesForgetMessage {
  readonly type: "images/forget";
  readonly imageId: string;
}

type ImagesMessage =
  | ImagesDeleteObjectsMessage
  | ImagesCountMessage
  | ImagesExpireUploadMessage
  | ImagesForgetMessage;

function enqueueExpireUpload(
  context: Repo.Context,
  imageId: string,
  now: number,
): void {
  const message: ImagesExpireUploadMessage = {
    type: "images/expire-upload",
    imageId,
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now + STALE_UPLOAD_MS,
  });
}

/** Queue telling `payerId` what its images here come to, in the caller's transaction. */
function enqueueCount(
  context: Repo.Context,
  payerId: Repo.AccountId,
  reservationId: string,
  now: number,
): void {
  const message: ImagesCountMessage = {
    type: "images/count",
    payerId,
    failures: 0,
    ...(reservationId === "" ? {} : { reservationId }),
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now,
  });
}

/** Queue the R2 delete of `keys`, in the caller's transaction. */
function enqueueDelete(
  context: Repo.Context,
  keys: readonly string[],
  now: number,
): void {
  for (let i = 0; i < keys.length; i += DELETE_KEYS) {
    const message: ImagesDeleteObjectsMessage = {
      type: "images/delete-objects",
      keys: keys.slice(i, i + DELETE_KEYS),
      failures: 0,
    };
    QueueSql.enqueue(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now,
    });
  }
}

/**
 * An image removed, in the caller's transaction, with its bytes uncounted and its R2 key deleted
 * by the queue: the one way an image goes. Within its uploader's day its row stays, gone from
 * every read, so the daily cap still counts the upload, and images/forget deletes it after.
 */
function removeImage(
  context: Repo.Context,
  image: Images.Val,
  now: number,
): void {
  const forgetAt = image.createdAt + UPLOADS_WINDOW_MS;
  if (forgetAt > now) {
    // Gone already: its forget is queued and its bytes uncounted, and deleting the row now would
    // free its place under the cap early.
    if (!ImagesSql.markGone(context.sql, image.imageId, now)) return;
    const message: ImagesForgetMessage = {
      type: "images/forget",
      imageId: image.imageId,
    };
    QueueSql.enqueue(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: forgetAt,
    });
  } else ImagesSql.deleteImage(context.sql, image.imageId);
  if (image.payerId === undefined)
    // Named with the repository: two restored from one export hold the same ids.
    PacksActor.enqueueSettleOf(
      context.sql,
      "image-gone:" + String(image.repoId) + ":" + image.imageId,
      undefined,
      -image.bytes,
    );
  else {
    ImagesSql.addPayerBytes(context.sql, image.payerId, -image.bytes);
    enqueueCount(context, image.payerId, "", now);
  }
  enqueueDelete(context, [imageKey(image.repoId, image.imageId)], now);
}

/** Remove the image if it's still uploading STALE_UPLOAD_MS after it was reserved. */
function expireUpload(context: Repo.Context, imageId: string): void {
  const now = Date.now();
  context.storage.transactionSync(() => {
    const image = ImagesSql.selectImage(context.sql, imageId);
    if (image === undefined || image.state !== "uploading") return;
    if (image.updatedAt + STALE_UPLOAD_MS > now) {
      enqueueExpireUpload(context, imageId, image.updatedAt);
      return;
    }
    removeImage(context, image, now);
  });
}

/**
 * Tell `payerId`'s Tenant its images here come to `bytes`. One that's gone (its account deleted for
 * good) answers 404 every time, and has no storage left to count against: that's taken as told, so
 * it can't keep a repository from being purged. Any other failure throws, to be tried again.
 */
async function tell(
  context: Repo.Context,
  payerId: Repo.AccountId,
  bytes: number,
  reservationId?: string,
): Promise<void> {
  try {
    await context.ports.tenant.countImages(payerId, {
      repoId: context.entity.repoId,
      bytes,
      ...(reservationId === undefined ? {} : { reservationId }),
    });
  } catch (error) {
    if (!(error instanceof HttpError && error.status === 404)) throw error;
  }
}

/**
 * Tell a payer what its images here come to, and forget one with none. Once a purge has begun it's
 * the purge's to tell (uncountStep), and an answer then would count again what the purge let go of.
 */
async function count(
  context: Repo.Context,
  message: ImagesCountMessage,
): Promise<void> {
  const deletion = RepoSql.selectDeletion(context.sql);
  if (deletion !== undefined && deletion.purgedAt !== null) return;
  const { payerId, reservationId } = message;
  const bytes = ImagesSql.selectPayerBytes(context.sql, payerId);
  await tell(context, payerId, bytes, reservationId);
  if (bytes === 0 && ImagesSql.selectPayerBytes(context.sql, payerId) === 0)
    ImagesSql.deletePayer(context.sql, payerId);
}

/**
 * One step of a purge's uncounting, for repo/delete: UNCOUNT_PAGE payers told they have no images
 * here, and forgotten. True, with no call, once there are none left. A failure throws, and the purge
 * tries again.
 */
async function uncountStep(context: Repo.Context): Promise<boolean> {
  const payers = ImagesSql.selectPayers(context.sql, UNCOUNT_PAGE);
  for (const payerId of payers) {
    await tell(context, payerId, 0);
    ImagesSql.deletePayer(context.sql, payerId);
  }
  return payers.length === 0;
}

/**
 * A count or a delete; a failure never throws, but queues the same message again, backing off to
 * RETRY_CAP_MS, so neither a payer's count nor the bucket is left wrong for good.
 */
async function receiveImagesMessage(
  receive: Queue.ReceiveAccess<Repo.Context>,
  message: ImagesMessage,
): Promise<void> {
  const { context } = receive;
  if (message.type === "images/expire-upload") {
    expireUpload(context, message.imageId);
    return;
  }
  if (message.type === "images/forget") {
    ImagesSql.forgetGone(context.sql, message.imageId);
    return;
  }
  try {
    if (message.type === "images/count") await count(context, message);
    else await context.env.packs.delete([...message.keys]);
  } catch (error) {
    console.error(message.type + " failed; queued again", error);
    const failures = message.failures + 1;
    QueueSql.enqueue(
      context.sql,
      { ...message, failures },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled:
          Date.now() +
          Math.min(RETRY_CAP_MS, 2_000 * 2 ** Math.min(failures, 20)),
      },
    );
  }
}

const imagesPolicies: Queue.Policies<ImagesMessage> = {
  "images/delete-objects": {
    kind: "must-not-be-lost",
    why: "Deletes the R2 bytes of images whose rows are gone, after the transaction that removed them (R2 isn't in it). Lost, the bytes would stay in the bucket for good. Its receiver never throws: a failed delete queues the same keys again, backing off.",
    cost: 1,
    rows: { read: 6, written: 6 },
  },
  "images/expire-upload": {
    kind: "must-not-be-lost",
    why: "Removes an upload that never completed, STALE_UPLOAD_MS after its reserve, uncounting its bytes from its payer's storage. Lost, a dead upload would hold up to 10 MiB of that plan for good.",
    cost: 0,
    // One image's row (and its index entry), its payer's, and the count and the delete it queues.
    rows: { read: 16, written: 16 },
  },
  "images/forget": {
    kind: "must-not-be-lost",
    why: "Deletes a removed image's row once its uploader's day has passed; until then the row is kept, gone from every read, so the daily cap still counts the upload. Lost, one small row would stay for good.",
    cost: 0,
    // One image's row and its index entry.
    rows: { read: 2, written: 2 },
  },
  "images/count": {
    kind: "must-not-be-lost",
    why: "Tells an uploader's payer how many bytes of its images are here, after the transaction that added or removed one (the Tenant isn't in it). Lost, that payer's storage would be wrong until its next image here. It says the total, so a repeat changes nothing; its receiver never throws: a failed one is queued again, backing off.",
    cost: 1,
    rows: { read: 8, written: 6 },
  },
};

export type {
  ImagesMessage as Message,
  ImagesDeleteObjectsMessage as DeleteObjectsMessage,
  ImagesCountMessage as CountMessage,
  ImagesExpireUploadMessage as ExpireUploadMessage,
  ImagesForgetMessage as ForgetMessage,
};
export {
  receiveImagesMessage as receive,
  imagesPolicies as policies,
  enqueueDelete,
  enqueueExpireUpload,
  enqueueCount,
  removeImage,
  uncountStep,
};

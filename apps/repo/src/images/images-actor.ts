// The images aspect's queued work (backend-actor), as release files' (releases-actor.ts), for the
// same reasons: R2 and the Tenant aren't in the object's transaction, so what a transaction decides
// about them is queued in it.
// - images/settle: an image's bytes counted to the owner's storage, or uncounted, one Tenant call,
//   for an image from someone with write access (an outsider's count to the repository's allowance,
//   in the transaction, githost#488),
//   idempotent by its id. An image counts while its row exists: the reserve (which refuses past the
//   plan) is settled as the row goes in, and uncounted as the row goes.
// - images/delete-objects: the R2 delete of images whose rows a transaction removed, one R2 call.
// - images/expire-upload, STALE_UPLOAD_MS after a reserve: an upload that never completed is removed
//   then, so a dead upload holds none of the owner's storage for longer. No call of its own.
// - images/forget, UPLOADS_WINDOW_MS after a removed image was reserved: its row, kept as gone so
//   the uploader's daily cap still counts it (deleting an image doesn't give the upload back),
//   deleted. No call of its own.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import { STALE_UPLOAD_MS, UPLOADS_WINDOW_MS, imageKey } from "./images.ts";
import type * as Images from "./images.ts";
import * as ImagesSql from "./images-sql.ts";

/** The longest a failed call waits before it's tried again. */
const RETRY_CAP_MS = 3600_000;

/** The most keys one delete carries: R2's delete takes up to 1000. */
const DELETE_KEYS = 1000;

interface ImagesDeleteObjectsMessage {
  readonly type: "images/delete-objects";
  readonly keys: readonly string[];
  readonly failures: number;
}

interface ImagesSettleMessage {
  readonly type: "images/settle";
  /** The settle's id: a repeat is a no-op at the Tenant. */
  readonly id: string;
  /** The reserve this settles; absent for an uncount. */
  readonly reservationId?: string | undefined;
  /** Bytes counted (negative: uncounted). */
  readonly bytes: number;
  readonly failures: number;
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
  | ImagesSettleMessage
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

/** Queue a settle of `bytes` to the owner's storage, in the caller's transaction. */
function enqueueSettle(
  context: Repo.Context,
  id: string,
  bytes: number,
  reservationId: string | undefined,
  now: number,
): void {
  if (bytes === 0 && reservationId === undefined) return;
  const message: ImagesSettleMessage = {
    type: "images/settle",
    id,
    ...(reservationId === undefined ? {} : { reservationId }),
    bytes,
    failures: 0,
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
  if (image.charged === "allowance")
    ImagesSql.addAllowance(context.sql, -image.bytes);
  else
    enqueueSettle(
      context,
      "image-gone:" + image.imageId,
      -image.bytes,
      undefined,
      now,
    );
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
 * A settle or a delete; a failure never throws, but queues the same message again, backing off to
 * RETRY_CAP_MS, so neither the owner's count nor the bucket is left wrong for good.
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
    if (message.type === "images/settle") {
      const repo = context.entity;
      await context.ports.tenant.settle(repo.tenantId, {
        repoId: repo.repoId,
        id: message.id,
        ...(message.reservationId === undefined
          ? {}
          : { reservationId: message.reservationId }),
        bytes: message.bytes,
      });
    } else await context.env.packs.delete([...message.keys]);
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
    why: "Removes an upload that never completed, STALE_UPLOAD_MS after its reserve, uncounting its bytes from the owner's storage. Lost, a dead upload would hold up to 10 MiB of the owner's plan for good.",
    cost: 0,
    // One image's row (and its index entry), and the settle and the delete it queues, or the
    // allowance's row in the settle's place.
    rows: { read: 16, written: 16 },
  },
  "images/forget": {
    kind: "must-not-be-lost",
    why: "Deletes a removed image's row once its uploader's day has passed; until then the row is kept, gone from every read, so the daily cap still counts the upload. Lost, one small row would stay for good.",
    cost: 0,
    // One image's row and its index entry.
    rows: { read: 2, written: 2 },
  },
  "images/settle": {
    kind: "must-not-be-lost",
    why: "Counts an image's bytes to the owner's storage, or uncounts them, after the transaction that added or removed its row (the Tenant isn't in it). Lost, the owner's storage would be wrong for good. Idempotent by id at the Tenant; its receiver never throws: a failed settle is queued again, backing off.",
    cost: 1,
    rows: { read: 6, written: 6 },
  },
};

export type {
  ImagesMessage as Message,
  ImagesDeleteObjectsMessage as DeleteObjectsMessage,
  ImagesSettleMessage as SettleMessage,
  ImagesExpireUploadMessage as ExpireUploadMessage,
  ImagesForgetMessage as ForgetMessage,
};
export {
  receiveImagesMessage as receive,
  imagesPolicies as policies,
  enqueueDelete,
  enqueueExpireUpload,
  enqueueSettle,
  removeImage,
};

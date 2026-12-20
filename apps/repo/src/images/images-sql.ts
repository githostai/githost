// The images table (backend-sql): one row an image, keyed by its random id.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/images/0001-tables.sql";
import migration0002 from "../../migrations/images/0002-gone.sql";
import migration0003 from "../../migrations/images/0003-allowance.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Repo from "../repo/repo.ts";
import type * as Images from "./images.ts";

const imagesMigrations: readonly Migration[] = [
  { aspect: "images", version: 1, name: "tables", sql: migration0001 },
  { aspect: "images", version: 2, name: "gone", sql: migration0002 },
  { aspect: "images", version: 3, name: "allowance", sql: migration0003 },
];

type ImageRow = {
  readonly imageId: string;
  readonly repoId: number;
  readonly type: Images.Type;
  readonly bytes: number;
  readonly state: "uploading" | "uploaded";
  readonly uploaderId: number;
  readonly uploaderOwnerId: number | null;
  readonly charged: Images.Charge;
  readonly usedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
};

const COLUMNS =
  "image_id AS imageId, repo_id AS repoId, type, bytes, state, uploader_id AS uploaderId, " +
  "uploader_owner_id AS uploaderOwnerId, charged, used_at AS usedAt, created_at AS createdAt, " +
  "updated_at AS updatedAt";

function fromRow(r: ImageRow): Images.Val {
  return {
    repoId: r.repoId,
    imageId: r.imageId,
    type: r.type,
    bytes: r.bytes,
    state: r.state,
    uploader: { accountId: r.uploaderId, ownerId: r.uploaderOwnerId },
    charged: r.charged,
    usedAt: r.usedAt ?? undefined,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function selectImage(sql: SqlStorage, imageId: string): Images.Val | undefined {
  const row = sql
    .exec<ImageRow>(
      "SELECT " +
        COLUMNS +
        " FROM images WHERE image_id = ? AND gone_at IS NULL",
      imageId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

/**
 * How many images `uploaderId` has here created after `since`, counting at most `cap`: the
 * per-uploader limit reads no more index rows than the limit itself.
 */
function countRecent(
  sql: SqlStorage,
  uploaderId: Repo.AccountId,
  since: number,
  cap: number,
): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM images WHERE uploader_id = ? AND created_at > ? LIMIT ?)",
      uploaderId,
      since,
      cap,
    )
    .one().n;
}

interface ImageInsert {
  readonly repoId: number;
  readonly imageId: string;
  readonly type: Images.Type;
  readonly bytes: number;
  readonly uploader: Repo.Actor;
  readonly charged: Images.Charge;
  readonly now: number;
}

function insertImage(sql: SqlStorage, i: ImageInsert): Images.Val {
  return fromRow(
    sql
      .exec<ImageRow>(
        "INSERT INTO images (image_id, repo_id, type, bytes, state, uploader_id, uploader_owner_id, " +
          "charged, created_at, updated_at) VALUES (?, ?, ?, ?, 'uploading', ?, ?, ?, ?, ?) RETURNING " +
          COLUMNS,
        i.imageId,
        i.repoId,
        i.type,
        i.bytes,
        i.uploader.accountId,
        i.uploader.ownerId,
        i.charged,
        i.now,
        i.now,
      )
      .one(),
  );
}

/** The upload is in R2: `uploaded`. Undefined when the image is gone. */
function markUploaded(
  sql: SqlStorage,
  imageId: string,
  now: number,
): Images.Val | undefined {
  const row = sql
    .exec<ImageRow>(
      "UPDATE images SET state = 'uploaded', updated_at = ? WHERE image_id = ? AND gone_at IS NULL RETURNING " +
        COLUMNS,
      now,
      imageId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

/**
 * An image gone from every read, its row kept until its uploader's day passes so the cap still
 * counts it. False when there's no such image, or it's gone already.
 */
function markGone(sql: SqlStorage, imageId: string, now: number): boolean {
  return (
    sql.exec(
      "UPDATE images SET gone_at = ? WHERE image_id = ? AND gone_at IS NULL",
      now,
      imageId,
    ).rowsWritten > 0
  );
}

/** A gone image's row deleted; one that isn't gone is left. */
function forgetGone(sql: SqlStorage, imageId: string): void {
  sql.exec(
    "DELETE FROM images WHERE image_id = ? AND gone_at IS NOT NULL",
    imageId,
  );
}

/**
 * Which of `ids` (at most MAX_DELETABLE) are here and not gone: all of them, or, given
 * `uploaderId`, only that account's.
 */
function selectPresent(
  sql: SqlStorage,
  ids: readonly string[],
  uploaderId: Repo.AccountId | undefined,
): string[] {
  if (ids.length === 0) return [];
  const marks = ids.map(() => "?").join(", ");
  const rows =
    uploaderId === undefined
      ? sql.exec<{ imageId: string }>(
          "SELECT image_id AS imageId FROM images WHERE image_id IN (" +
            marks +
            ") AND gone_at IS NULL",
          ...ids,
        )
      : sql.exec<{ imageId: string }>(
          "SELECT image_id AS imageId FROM images WHERE image_id IN (" +
            marks +
            ") AND uploader_id = ? AND gone_at IS NULL",
          ...ids,
          uploaderId,
        );
  return rows.toArray().map((r) => r.imageId);
}

function deleteImage(sql: SqlStorage, imageId: string): Images.Val | undefined {
  const row = sql
    .exec<ImageRow>(
      "DELETE FROM images WHERE image_id = ? RETURNING " + COLUMNS,
      imageId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

/** The bytes of outside images held now, against the repository's allowance. */
function selectAllowance(sql: SqlStorage): number {
  const row = sql
    .exec<{ bytes: number }>("SELECT bytes FROM images_allowance WHERE id = 1")
    .toArray()[0];
  return row?.bytes ?? 0;
}

/** `delta` bytes added to the allowance's count (negative: an outside image gone). */
function addAllowance(sql: SqlStorage, delta: number): void {
  sql.exec("INSERT OR IGNORE INTO images_allowance (id, bytes) VALUES (1, 0)");
  sql.exec(
    "UPDATE images_allowance SET bytes = MAX(0, bytes + ?) WHERE id = 1",
    delta,
  );
}

export {
  imagesMigrations as migrations,
  selectAllowance,
  addAllowance,
  selectImage,
  countRecent,
  insertImage,
  markUploaded,
  deleteImage,
  markGone,
  forgetGone,
  selectPresent,
};

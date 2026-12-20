// The images table (backend-sql): one row an image, keyed by its random id.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/images/0001-tables.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Repo from "../repo/repo.ts";
import type * as Images from "./images.ts";

const imagesMigrations: readonly Migration[] = [
  { aspect: "images", version: 1, name: "tables", sql: migration0001 },
];

type ImageRow = {
  readonly imageId: string;
  readonly repoId: number;
  readonly type: Images.Type;
  readonly bytes: number;
  readonly state: "uploading" | "uploaded";
  readonly uploaderId: number;
  readonly uploaderOwnerId: number | null;
  readonly usedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
};

const COLUMNS =
  "image_id AS imageId, repo_id AS repoId, type, bytes, state, uploader_id AS uploaderId, " +
  "uploader_owner_id AS uploaderOwnerId, used_at AS usedAt, created_at AS createdAt, " +
  "updated_at AS updatedAt";

function fromRow(r: ImageRow): Images.Val {
  return {
    repoId: r.repoId,
    imageId: r.imageId,
    type: r.type,
    bytes: r.bytes,
    state: r.state,
    uploader: { accountId: r.uploaderId, ownerId: r.uploaderOwnerId },
    usedAt: r.usedAt ?? undefined,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function selectImage(sql: SqlStorage, imageId: string): Images.Val | undefined {
  const row = sql
    .exec<ImageRow>(
      "SELECT " + COLUMNS + " FROM images WHERE image_id = ?",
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
  readonly now: number;
}

function insertImage(sql: SqlStorage, i: ImageInsert): Images.Val {
  return fromRow(
    sql
      .exec<ImageRow>(
        "INSERT INTO images (image_id, repo_id, type, bytes, state, uploader_id, uploader_owner_id, " +
          "created_at, updated_at) VALUES (?, ?, ?, ?, 'uploading', ?, ?, ?, ?) RETURNING " +
          COLUMNS,
        i.imageId,
        i.repoId,
        i.type,
        i.bytes,
        i.uploader.accountId,
        i.uploader.ownerId,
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
      "UPDATE images SET state = 'uploaded', updated_at = ? WHERE image_id = ? RETURNING " +
        COLUMNS,
      now,
      imageId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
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

export {
  imagesMigrations as migrations,
  selectImage,
  countRecent,
  insertImage,
  markUploaded,
  deleteImage,
};

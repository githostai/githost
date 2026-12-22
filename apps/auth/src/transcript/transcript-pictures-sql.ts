// The DO SQL of the pictures an agent looked at (migrations/transcript/0011-pictures.sql). One let go is
// put on the transcript's own gone list, whose pass deletes it from R2 after a grace.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { ImageType } from "@githost/lib/image-type";
import type * as Transcript from "./transcript.ts";

/** A picture as kept: a type, so DO SQL can read it. */
type Picture = {
  readonly objectKey: string;
  readonly type: ImageType;
  readonly bytes: number;
};

function selectPicture(
  sql: SqlStorage,
  ref: Transcript.Ref,
  sha256: string,
): Picture | undefined {
  return sql
    .exec<Picture>(
      "SELECT objectKey, type, bytes FROM TranscriptPicture " +
        "WHERE accountId = ? AND session = ? AND sha256 = ?",
      ref.accountId,
      ref.session,
      sha256,
    )
    .toArray()[0];
}

/** One the session already has, looked at again. False where it has none such. */
function seeAgain(
  sql: SqlStorage,
  ref: Transcript.Ref,
  sha256: string,
  now: number,
): boolean {
  return (
    sql
      .exec(
        "UPDATE TranscriptPicture SET seenAt = ? " +
          "WHERE accountId = ? AND session = ? AND sha256 = ? RETURNING sha256",
        now,
        ref.accountId,
        ref.session,
        sha256,
      )
      .toArray().length > 0
  );
}

/**
 * A new one, and the agent's oldest past `most` let go, whichever sessions they're of. Its session's
 * transcript row is made where nothing was said yet, since that's what lets the picture go with it.
 */
function insertPicture(
  sql: SqlStorage,
  ref: Transcript.Ref,
  sha256: string,
  picture: Picture,
  now: number,
  most: number,
  after: number,
): void {
  sql
    .exec(
      "INSERT INTO TranscriptPicture (accountId, session, sha256, objectKey, type, bytes, seenAt) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING sha256",
      ref.accountId,
      ref.session,
      sha256,
      picture.objectKey,
      picture.type,
      picture.bytes,
      now,
    )
    .toArray();
  sql
    .exec(
      "INSERT INTO Transcript (accountId, session, bytes, keptFrom, parts) VALUES (?, ?, 0, 0, 0) " +
        "ON CONFLICT (accountId, session) DO NOTHING RETURNING session",
      ref.accountId,
      ref.session,
    )
    .toArray();
  const past = sql
    .exec<{ session: string; sha256: string; objectKey: string }>(
      "SELECT session, sha256, objectKey FROM TranscriptPicture WHERE accountId = ? " +
        "ORDER BY seenAt DESC LIMIT -1 OFFSET ?",
      ref.accountId,
      most,
    )
    .toArray();
  for (const old of past) {
    letGo(sql, ref.accountId, old.objectKey, after);
    sql
      .exec(
        "DELETE FROM TranscriptPicture WHERE accountId = ? AND session = ? AND sha256 = ? " +
          "RETURNING sha256",
        ref.accountId,
        old.session,
        old.sha256,
      )
      .toArray();
  }
}

/** A key to delete from R2 once `after` passes. */
function letGo(
  sql: SqlStorage,
  accountId: number,
  objectKey: string,
  after: number,
): void {
  sql
    .exec(
      "INSERT INTO TranscriptGone (accountId, objectKey, after) VALUES (?, ?, ?) " +
        "ON CONFLICT (accountId, objectKey) DO NOTHING RETURNING objectKey",
      accountId,
      objectKey,
      after,
    )
    .toArray();
}

/** Every one of a session's let go, with its conversation: at most the agent's MAX_PICTURES. */
function dropPictures(
  sql: SqlStorage,
  ref: Transcript.Ref,
  after: number,
): void {
  sql
    .exec(
      "INSERT INTO TranscriptGone (accountId, objectKey, after) SELECT accountId, objectKey, ? " +
        "FROM TranscriptPicture WHERE accountId = ? AND session = ? " +
        "ON CONFLICT (accountId, objectKey) DO NOTHING RETURNING objectKey",
      after,
      ref.accountId,
      ref.session,
    )
    .toArray();
  sql
    .exec(
      "DELETE FROM TranscriptPicture WHERE accountId = ? AND session = ? RETURNING sha256",
      ref.accountId,
      ref.session,
    )
    .toArray();
}

export type { Picture };
export {
  dropPictures as drop,
  insertPicture as insert,
  letGo,
  seeAgain,
  selectPicture as select,
};

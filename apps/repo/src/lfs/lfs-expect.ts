// The rows of files about to be sent here: by git-lfs (lfs-ops.ts), or by a template's copy (lfs-copy.ts).
import * as PacksActor from "../packs/packs-actor.ts";
import { overLimitWords } from "../repo/over-limit.ts";
import type * as Repo from "../repo/repo.ts";
import { ensureExpire } from "./lfs-due.ts";
import * as LfsSql from "./lfs-sql.ts";
import type * as Lfs from "./lfs.ts";
import { ownPrefix } from "./lfs.ts";

/** `files` with each named once: a client may name one twice. The last size it gives stands. */
const once = (files: readonly Lfs.Asked[]): Lfs.Asked[] => [
  ...new Map(files.map((f) => [f.oid, f])).values(),
];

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

/**
 * Files about to be sent here by `uploader`, each at most `most` bytes: a row for each that isn't here,
 * its storage reserved first (1 call).
 */
async function expectAll(
  context: Repo.Context,
  uploader: Repo.Actor,
  asked: readonly Lfs.Asked[],
  most: number,
  now: number,
): Promise<Lfs.Batched> {
  const { sql, entity } = context;
  const files = once(asked);
  /** The bytes this batch adds, as the rows stand now. */
  const adds = (): number =>
    files.reduce((sum, file) => {
      const held = LfsSql.select(sql, file.oid);
      return isWanted(file, held, most) ? sum + uncounted(file, held) : sum;
    }, 0);
  const added = adds();
  let reservationId = "";
  if (added > 0) {
    const room = await context.ports.tenant.reserve(entity.tenantId, {
      repoId: entity.repoId,
      bytes: added,
      use: "push",
    });
    if (!room.ok) return { overLimit: overLimitWords(room) };
    ({ reservationId } = room);
  }
  return context.storage.transactionSync(() => {
    const adding = adds();
    const newKey = newKeys(entity.repoId);
    const answers = files.map((file) => {
      if (isWanted(file, LfsSql.select(sql, file.oid), most))
        LfsSql.expect(sql, file, newKey(), uploader, now);
      return answerOf(file, LfsSql.select(sql, file.oid), most);
    });
    if (adding !== 0 || reservationId !== "")
      PacksActor.enqueueStored(sql, adding, reservationId);
    if (answers.some((a) => a.is === "wanted")) ensureExpire(context, now);
    return { files: answers, most };
  });
}

export { answerOf, expectAll, once };

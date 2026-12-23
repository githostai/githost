// The files in Git LFS of a repository started from a template (templates-ops.ts). It shares no network
// with the template, so each file it names is copied inside R2, under a key of its own, and counts in its
// owner's storage: the room is reserved first, and one that doesn't fit stays missing here.
//
// The template answers for whoever started the repository, as their account stands then, and only for
// the files that the commits it handed on name.
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import { countItems } from "@githost/lib/row-meter-part";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as Acts from "../acts/acts.ts";
import * as ActsSql from "../acts/acts-sql.ts";
import type * as Repo from "../repo/repo.ts";
import { expectAll } from "./lfs-expect.ts";
import * as LfsSql from "./lfs-sql.ts";
import type * as Lfs from "./lfs.ts";
import { MAX_BYTES } from "./lfs.ts";

/** The most files one step copies, together: each is read and written once in R2. */
const COPIED = 4;
/**
 * The bytes one step stops at, once it has a file: they stream through this object, and the
 * repository's other queued work waits until the step ends.
 */
const COPIED_BYTES = 1_000_000_000;

/** As many of `sought` as one step copies: at least one, whatever its size. */
function stepOf(sought: readonly LfsSql.Sought[]): readonly LfsSql.Sought[] {
  let bytes = 0;
  const past = sought.findIndex((file, i) => {
    bytes += file.bytes;
    return i > 0 && bytes > COPIED_BYTES;
  });
  return past === -1 ? sought : sought.slice(0, past);
}

interface LfsCopyMessage {
  readonly type: "lfs/copy";
  /** The template. */
  readonly from: number;
  /** Whom it's read for, and who started the repository (acts). */
  readonly reader: Acts.Id;
  readonly maker: Acts.Id;
  readonly after: string;
}

function enqueue(sql: SqlStorage, message: LfsCopyMessage): void {
  QueueSql.enqueue(sql, message, { priority: Queue.PRIORITY_BACKGROUND });
}

/** The template's commits are stored here, and `told` is what their pointers name: its copy, queued. */
function start(
  sql: SqlStorage,
  told: { readonly named: LfsSql.Named } | undefined,
  by: Pick<LfsCopyMessage, "from" | "reader" | "maker">,
): void {
  if (told === undefined) return;
  countItems(told.named.length);
  LfsSql.noteNamed(sql, told.named, { repoId: by.from, pull: null });
  LfsSql.noteMissing(sql, told.named);
  enqueue(sql, { type: "lfs/copy", ...by, after: "" });
}

/** The template's files of these; "ended" once it's gone, or its reader can't read it. */
async function lentBy(
  context: Repo.Context,
  message: LfsCopyMessage,
  named: readonly string[],
): Promise<readonly Lfs.Lent[] | "ended"> {
  const port = context.ports.templates;
  if (port === undefined) throw new Error("templates: no port");
  try {
    return await port.files(message.from, {
      reader: ActsSql.select(context.sql, message.reader),
      named,
    });
  } catch (error) {
    if (error instanceof HttpError && [401, 403, 404].includes(error.status))
      return "ended";
    throw error;
  }
}

/** lfs/copy: the next files (stepOf). The template 1, the payer's reserve 1, each file's get and put 2. */
async function copyStep(
  context: Repo.Context,
  message: LfsCopyMessage,
): Promise<void> {
  const { sql, entity, env } = context;
  const sought = stepOf(
    LfsSql.selectSought(sql, message.from, message.after, COPIED),
  );
  const last = sought.at(-1);
  if (last === undefined) return;
  countItems(sought.length);
  const lent = await lentBy(
    context,
    message,
    sought.map((s) => s.oid),
  );
  if (lent === "ended") return;
  const from = new Map(
    lent
      .filter((f) => sought.some((s) => s.oid === f.oid && s.bytes === f.bytes))
      .map((f) => [f.oid, f.key]),
  );
  const maker = Acts.actorOf(ActsSql.select(sql, message.maker));
  const room = await expectAll(
    context,
    maker ?? { accountId: entity.ownerId, ownerId: null },
    sought.filter((s) => from.has(s.oid)),
    MAX_BYTES,
    Date.now(),
  );
  // No room left in the owner's storage: these and those after stay missing.
  if ("overLimit" in room) return;
  await Promise.all(
    room.files.map(async (file) => {
      const key = from.get(file.oid);
      if (file.is !== "wanted" || key === undefined) return;
      const read = await env.packs.get(key);
      if (read === null) return;
      // R2 checks what it's given against the file's own SHA-256.
      await env.packs.put(file.key, read.body, { sha256: file.oid });
      context.storage.transactionSync(() => {
        if (LfsSql.markHere(sql, file, Date.now()))
          LfsSql.setAsked(sql, message.from, file.oid);
      });
    }),
  );
  enqueue(sql, { ...message, after: last.oid });
}

export type { LfsCopyMessage as Message };
export { COPIED, COPIED_BYTES, copyStep, start, stepOf };

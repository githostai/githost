// That a repository has names to tell its owner's home (saved-names-actor.ts): queued by whatever changes them. Apart
// from the receiver, which tells through replication, so replication can mark too.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";

interface TellMessage {
  readonly type: "saved-names/tell";
}

const TELL: TellMessage = { type: "saved-names/tell" };

/** Longer than a call to the keys object is waited for. */
const AFTER_CALL_MS = 60_000;

/** The names changed, or the value of one, in the caller's transaction, or may have. */
function changed(sql: SqlStorage): void {
  QueueSql.replace(sql, TELL, { priority: Queue.PRIORITY_BACKGROUND });
}

/**
 * A write to the repository's keys object, which this one can't put in a transaction with its own. The mark is there
 * before the call, so the names are told should this object stop before it returns; and at once when it has.
 */
async function around<T>(sql: SqlStorage, write: () => Promise<T>): Promise<T> {
  QueueSql.enqueue(sql, TELL, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: Date.now() + AFTER_CALL_MS,
  });
  try {
    return await write();
  } finally {
    changed(sql);
  }
}

/** A repository from before its names were told: marked once, by a migration. One being made has no row yet, and says so itself. */
function start({ sql }: DurableObjectStorage): void {
  if (sql.exec("SELECT 1 FROM repo WHERE wiki_of IS NULL").toArray().length > 0)
    changed(sql);
}

export type { TellMessage as Message };
export { around, changed, start };

// The codespace aspect's queued work (githost/program#474):
//
// - codespace/tell: telling the owner of each codespace's repository what it is now. The rows still to
//   tell are CodespaceTold's, which triggers keep, so whatever changes a codespace needn't say so: the
//   object looks as each request ends (queueTell).
// - codespace/ask: asking one codespace's queue for what its person did (CodespaceAsk), a message each.
// - codespace/keep: keeping one's work once its person's access to its repository ended
//   (codespace-keep-ops.ts), asked again until it's kept.
// - codespace/expire: deleting the next one asleep past the time it's kept, and telling its person two
//   days before.
// - codespace/last: having one's machine save what only it has, before it's deleted so (codespace-last-ops.ts), a day
//   on again where it couldn't.
// - codespace/drop: deleting the bytes of the downloads that made.
// - codespace/look: asking whether a codespace's person may still use it, for what nobody tells this object:
//   each hour while it's up, each day while it isn't (Codespace.lookAt).
import { failureLine } from "@githost/lib/failure-line";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Account from "../account/account.ts";
import { HttpError } from "@githost/lib/http-error";
import * as Runner from "../runner/runner.ts";
import * as CodespaceActOps from "./codespace-act-ops.ts";
import * as CodespaceKeepOps from "./codespace-keep-ops.ts";
import * as CodespaceLastOps from "./codespace-last-ops.ts";
import * as CodespaceLastSql from "./codespace-last-sql.ts";
import * as CodespaceSql from "./codespace-sql.ts";
import * as CodespaceToldOps from "./codespace-told-ops.ts";
import * as Codespace from "./codespace.ts";

/** Tell of one, past `after`: a round goes over all there are. `failed`: one before it in this round did. */
interface CodespaceTellMessage {
  readonly type: "codespace/tell";
  readonly after?: string | undefined;
  readonly failed?: true | undefined;
}

/** Ask codespace `id`'s queue what its person did; `attempt`: failures before it. */
interface CodespaceAskMessage {
  readonly type: "codespace/ask";
  readonly id: string;
  readonly attempt?: number | undefined;
}

/** Ask keep `id`'s codespace to keep its work, or look whether it has; `attempt`: how many
 * times in a row its queue couldn't be asked; `asks`: how many times it has been, with its work still not saved. */
interface CodespaceKeepMessage {
  readonly type: "codespace/keep";
  readonly id: string;
  readonly attempt?: number | undefined;
  readonly asks?: number | undefined;
}

/** Delete the next codespace asleep past the time it's kept, and tell of the next that's soon to be. */
interface CodespaceExpireMessage {
  readonly type: "codespace/expire";
}

/** Ask for save `id` of a codespace's files, or look whether it came; `attempt`: how many times in a row its queue
 * couldn't be asked. */
interface CodespaceLastMessage {
  readonly type: "codespace/last";
  readonly id: string;
  readonly attempt?: number | undefined;
}

/** Delete the bytes of `runner`'s downloads; `attempt`: failures before it. */
interface CodespaceDropMessage {
  readonly type: "codespace/drop";
  readonly runner: string;
  readonly attempt?: number | undefined;
}

/** Ask about the one that has waited longest, if it's due (codespace-told-ops.ts lookNext), then the next. */
interface CodespaceLookMessage {
  readonly type: "codespace/look";
  /** The one that couldn't be asked about: it's asked again by itself, so how long it has failed is its own. */
  readonly id?: string | undefined;
}

/** Whom a save's notice is for: the owner of the codespace's repository, and which it is. */
interface CodespaceSaveNoticeTo {
  readonly ownerId: number;
  readonly repoId: number;
}

/** Tell the repository's owner what became of a codespace's work; `attempt`: failures before it. */
interface CodespaceSaveNoticeMessage extends CodespaceSaveNoticeTo {
  readonly type: "codespace/save-notice";
  readonly notice: Codespace.SaveNotice;
  readonly attempt?: number | undefined;
}

/** How long after a round in which one failed the next begins. */
const TELL_AGAIN_MS = 60_000;

type CodespaceMessage =
  | CodespaceTellMessage
  | CodespaceAskMessage
  | CodespaceKeepMessage
  | CodespaceExpireMessage
  | CodespaceLastMessage
  | CodespaceDropMessage
  | CodespaceLookMessage
  | CodespaceSaveNoticeMessage;

const codespacePolicies: Queue.Policies<CodespaceMessage> = {
  "codespace/tell": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Queued as a codespace changes: how the owners of its repository know it's there and can stop it. One a message. What's left to tell is in CodespaceTold, so a lost message is queued again at the object's next request. The receiver never throws: a call that fails leaves its row to the next round, a minute on, so one organization that can't be reached holds up neither the others nor what its person presses.",
    // The repository's owner, and the owner before where it moved.
    cost: 2,
    rows: { read: 22, written: 10 },
  },
  "codespace/ask": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "Queued with what a person pressed: their codespace starts, stops or stands by only through this. What's asked is in CodespaceAsk, which is cleared only once its queue has it, so a lost message is asked again at the next. A repeat asks for the same again: where only the answer was lost, whether its agents may work there counts at the queue as chosen once more. The receiver never throws: a call that fails queues its own successor with backoff, so one codespace that can't be reached holds up no other.",
    // The codespace's queue: its settings and a start, then again without it where the month's limit refused.
    cost: 2,
    rows: { read: 20, written: 16 },
  },
  "codespace/keep": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "Queued as a person's access to a codespace's repository ends: what they hadn't pushed goes back to the repository only through this, and the codespace isn't deleted until it has. What's to keep is in CodespaceKeep, which is cleared only when it's kept. The receiver never throws: one that can't be asked queues its own successor with backoff, and each ask queues a look for after its credential runs out, later each time up to a day, which asks again if it still isn't kept.",
    // The codespace's queue.
    cost: 1,
    rows: { read: 10, written: 4 },
  },
  "codespace/save-notice": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Queued as a codespace's work is kept in its repository, or as it couldn't be, two days before it goes, and as it goes: how the repository's owners hear of it, who can act while its disk is there. The message carries the whole notice, since a deleted codespace's rows are gone. The receiver never throws: a call that fails queues its own successor with backoff, and an owner that's gone or refuses it ends it.",
    // The repository's name, twice where a copy of the directory hasn't heard of it, and the owner's Account.
    cost: 3,
    rows: { read: 5, written: 4 },
  },
  "codespace/expire": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "A codespace nobody uses keeps a disk githost pays for, and its page says when it goes. One a message; the next is queued for when it's due, read again from the rows each time. One that goes because its person's access ended is asked about once more first, and left some minutes when that can't be asked. The receiver never throws.",
    // The repository, then its owner's rule.
    cost: 2,
    rows: { read: 50, written: 50 },
  },
  "codespace/last": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "Queued as a codespace nobody uses is soon to be deleted: what only its disk has is saved for its person only through this, and the delete waits for it, 30 days at most. Where it stands is in CodespaceLast. The receiver never throws: one that can't be asked queues its own successor with backoff, and each ask queues a look for when its answer should have come.",
    // The codespace's queue.
    cost: 1,
    rows: { read: 24, written: 12 },
  },
  "codespace/drop": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "Queued as a codespace's downloads go: their bytes are its person's files, which githost says are gone. The receiver never throws: a call that fails queues its own successor with backoff, and a codespace that made others since keeps them.",
    // The codespace's queue.
    cost: 1,
    rows: { read: 4, written: 2 },
  },
  "codespace/look": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "How a codespace shuts, or opens again, where nobody could tell this object that its person's access to the repository changed. When each is next asked about is in Codespace.lookAt, so a lost message is queued again as the object's next alarm ends, or its machine says anything. The receiver never throws: one that can't be asked waits some minutes, and holds up no other.",
    // The repository, then its owner's rule.
    cost: 2,
    rows: { read: 24, written: 12 },
  },
};

/** Ask `id`'s queue what its person did, in the caller's transaction. */
function ask(
  sql: SqlStorage,
  id: string,
  of: Parameters<typeof CodespaceSql.ask>[2],
  now: number,
): void {
  CodespaceSql.ask(sql, id, of, now);
  queueAsk(sql, id, now);
}

function queueAsk(
  sql: SqlStorage,
  id: string,
  scheduled: number,
  attempt?: number,
): void {
  QueueSql.enqueue<CodespaceMessage>(
    sql,
    {
      type: "codespace/ask",
      id,
      ...(attempt === undefined ? {} : { attempt }),
    },
    {
      priority: Queue.PRIORITY_FOREGROUND,
      scheduled,
      failing: attempt === undefined ? undefined : true,
    },
  );
}

/** How long past its credential's end an answer may still come, before it's asked again. */
const KEEP_GRACE_MS = 60_000;

/** Ask keep `id`'s codespace to keep its work at `scheduled`. */
function queueKeep(
  sql: SqlStorage,
  id: string,
  scheduled: number,
  so: { readonly attempt?: number; readonly asks?: number | undefined } = {},
  failing?: true,
): void {
  QueueSql.enqueue<CodespaceMessage>(
    sql,
    {
      type: "codespace/keep",
      id,
      ...(so.attempt === undefined ? {} : { attempt: so.attempt }),
      ...(so.asks === undefined ? {} : { asks: so.asks }),
    },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled, failing },
  );
}

/** Ask for save `id`, or look at it, at `scheduled`. */
function queueLast(
  sql: SqlStorage,
  id: string,
  scheduled: number,
  attempt?: number,
): void {
  QueueSql.enqueue<CodespaceMessage>(
    sql,
    {
      type: "codespace/last",
      id,
      ...(attempt === undefined ? {} : { attempt }),
    },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled,
      failing: attempt === undefined ? undefined : true,
    },
  );
}

/** Delete the bytes of `runner`'s downloads, in the transaction that drops their rows. */
function queueDrop(
  sql: SqlStorage,
  runner: string,
  scheduled: number,
  attempt?: number,
): void {
  QueueSql.enqueue<CodespaceMessage>(
    sql,
    {
      type: "codespace/drop",
      runner,
      ...(attempt === undefined ? {} : { attempt }),
    },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled,
      failing: attempt === undefined ? undefined : true,
    },
  );
}

/** Tell the owner `to` names of `notice`, in the caller's transaction. */
function queueSaveNotice(
  sql: SqlStorage,
  { ownerId, repoId }: CodespaceSaveNoticeTo,
  notice: Codespace.SaveNotice,
  scheduled: number,
  attempt?: number,
): void {
  QueueSql.enqueue<CodespaceMessage>(
    sql,
    {
      type: "codespace/save-notice",
      ownerId,
      repoId,
      notice,
      ...(attempt === undefined ? {} : { attempt }),
    },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled,
      failing: attempt === undefined ? undefined : true,
    },
  );
}

/**
 * Wake for the next to be saved, deleted or told of, or whose downloads go, if there is one. One waiting for a later time
 * is brought forward.
 */
function queueExpiry(sql: SqlStorage, failing?: true): void {
  const at = [CodespaceSql.nextExpiry(sql), CodespaceLastSql.next(sql)].filter(
    (t) => t !== null,
  );
  const scheduled = Math.min(...at);
  if (at.length > 0)
    QueueSql.ensure<CodespaceMessage>(
      sql,
      { type: "codespace/expire" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled, failing },
    );
}

/**
 * Wake for the next to be asked about, if there is one. One waiting for a later time is brought forward. Looked at
 * as each alarm ends too: one asleep has an alarm for when it's deleted, so none is left unasked.
 */
function queueLook(sql: SqlStorage): void {
  const scheduled = CodespaceSql.nextLook(sql);
  if (scheduled !== null)
    QueueSql.ensure<CodespaceMessage>(
      sql,
      { type: "codespace/look" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled },
    );
}

/** Tell, if anything is still to be told and no round is under way or waiting. */
function queueTell(sql: SqlStorage, now: number): void {
  if (
    CodespaceSql.selectUntold(sql, 1).length > 0 &&
    !QueueSql.pending(sql, "codespace/tell")
  )
    queueRound(sql, { type: "codespace/tell" }, now);
}

function queueRound(
  sql: SqlStorage,
  message: CodespaceTellMessage,
  scheduled: number,
  failing?: true | "still",
): void {
  QueueSql.ensure<CodespaceMessage>(sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled,
    failing,
  });
}

/** One of the round, then the next. After the last, another round for what's still untold. */
async function tellNext(
  context: Account.Context,
  message: CodespaceTellMessage,
): Promise<void> {
  const { sql } = context;
  const [one] = CodespaceSql.selectUntold(sql, 1, message.after);
  let { failed } = message;
  if (one !== undefined)
    try {
      await CodespaceToldOps.tell(context, one, crypto.randomUUID());
    } catch (error) {
      console.error(failureLine("codespace/tell: failed", error));
      failed = true;
    }
  const after = one?.id;
  if (
    after !== undefined &&
    CodespaceSql.selectUntold(sql, 1, after).length > 0
  )
    queueRound(
      sql,
      { type: "codespace/tell", after, ...(failed ? { failed } : {}) },
      Date.now(),
      failed ? true : "still",
    );
  else if (CodespaceSql.selectUntold(sql, 1).length > 0)
    queueRound(
      sql,
      { type: "codespace/tell" },
      Date.now() + (failed ? TELL_AGAIN_MS : 0),
      failed,
    );
}

async function receiveCodespaceMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: CodespaceMessage,
): Promise<void> {
  const { context } = access;
  switch (message.type) {
    case "codespace/tell":
      await tellNext(context, message);
      return;
    case "codespace/ask": {
      if (await CodespaceActOps.hear(context, message.id)) return;
      const attempt = message.attempt ?? 0;
      queueAsk(
        context.sql,
        message.id,
        Date.now() + Runner.removedRetryMs(attempt),
        attempt + 1,
      );
      return;
    }
    case "codespace/keep": {
      const attempt = message.attempt ?? 0;
      const now = Date.now();
      try {
        const endsAt = await CodespaceKeepOps.ask(context, message.id, now);
        if (endsAt === undefined) return;
        const asks = (message.asks ?? 0) + 1;
        queueKeep(
          context.sql,
          message.id,
          Math.max(endsAt, now + Codespace.keepAgainMs(asks - 1)) +
            KEEP_GRACE_MS,
          { asks },
        );
        return;
      } catch (error) {
        console.error(
          failureLine(`codespace/keep: asking ${message.id}`, error),
        );
        queueKeep(
          context.sql,
          message.id,
          now + Runner.removedRetryMs(attempt),
          { attempt: attempt + 1, asks: message.asks },
          true,
        );
      }
      return;
    }
    case "codespace/save-notice": {
      try {
        await CodespaceKeepOps.tellOwner(context, message, message.notice);
      } catch (error) {
        // One gone, or refusing what this says, isn't asked again.
        if (
          error instanceof HttpError &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 408 &&
          error.status !== 429
        ) {
          console.error("codespace/save-notice: refused", error.status);
          return;
        }
        console.error(failureLine("codespace/save-notice: telling", error));
        const attempt = message.attempt ?? 0;
        const now = Date.now();
        queueSaveNotice(
          context.sql,
          message,
          message.notice,
          now + Runner.removedRetryMs(attempt),
          attempt + 1,
        );
      }
      return;
    }
    case "codespace/expire":
      await CodespaceActOps.expire(context, Date.now());
      return;
    case "codespace/last": {
      const attempt = message.attempt ?? 0;
      const now = Date.now();
      try {
        const next = await CodespaceLastOps.ask(context, message.id, now);
        if (next !== undefined) queueLast(context.sql, message.id, next);
      } catch (error) {
        console.error(
          failureLine(`codespace/last: asking ${message.id}`, error),
        );
        queueLast(
          context.sql,
          message.id,
          now + Runner.removedRetryMs(attempt),
          attempt + 1,
        );
      }
      return;
    }
    case "codespace/drop": {
      const attempt = message.attempt ?? 0;
      try {
        await CodespaceLastOps.dropped(context, message.runner);
      } catch (error) {
        console.error(
          failureLine(`codespace/drop: failed ${message.runner}`, error),
        );
        queueDrop(
          context.sql,
          message.runner,
          Date.now() + Runner.removedRetryMs(attempt),
          attempt + 1,
        );
      }
      return;
    }
    case "codespace/look":
      {
        const now = Date.now();
        const unasked = await CodespaceToldOps.lookNext(
          context,
          now,
          message.id,
        );
        if (unasked !== undefined)
          QueueSql.enqueue<CodespaceMessage>(
            context.sql,
            { type: "codespace/look", id: unasked },
            {
              priority: Queue.PRIORITY_BACKGROUND,
              scheduled: now + CodespaceToldOps.LOOK_AGAIN_MS,
              failing: true,
            },
          );
      }
      queueLook(context.sql);
  }
}

export type {
  CodespaceMessage as Message,
  CodespaceSaveNoticeTo as SaveNoticeTo,
};
export {
  ask,
  codespacePolicies as policies,
  queueAsk,
  queueDrop,
  queueExpiry,
  queueKeep,
  queueLast,
  queueLook,
  queueSaveNotice,
  queueTell,
  receiveCodespaceMessage as receive,
};

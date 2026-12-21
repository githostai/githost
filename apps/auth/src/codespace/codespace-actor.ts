// The codespace aspect's queued work (githost/program#474):
//
// - codespace/tell: telling the owner of each codespace's repository what it is now. The rows still to
//   tell are CodespaceTold's, which triggers keep, so whatever changes a codespace needn't say so: the
//   object looks as each request ends (queueTell).
// - codespace/ask: asking one codespace's queue for what its person did (CodespaceAsk), a message each.
// - codespace/expire: deleting the next one asleep past the time it's kept, and telling its person two
//   days before.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Account from "../account/account.ts";
import * as Runner from "../runner/runner.ts";
import * as CodespaceActOps from "./codespace-act-ops.ts";
import * as CodespaceSql from "./codespace-sql.ts";
import * as CodespaceToldOps from "./codespace-told-ops.ts";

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

/** Delete the next codespace asleep past the time it's kept, and tell of the next that's soon to be. */
interface CodespaceExpireMessage {
  readonly type: "codespace/expire";
}

/** How long after a round in which one failed the next begins. */
const TELL_AGAIN_MS = 60_000;

type CodespaceMessage =
  | CodespaceTellMessage
  | CodespaceAskMessage
  | CodespaceExpireMessage;

const codespacePolicies: Queue.Policies<CodespaceMessage> = {
  "codespace/tell": {
    kind: "must-not-be-lost",
    why: "Queued as a codespace changes: how the owners of its repository know it's there and can stop it. One a message. What's left to tell is in CodespaceTold, so a lost message is queued again at the object's next request. The receiver never throws: a call that fails leaves its row to the next round, a minute on, so one organization that can't be reached holds up neither the others nor what its person presses.",
    // The repository's owner, and the owner before where it moved.
    cost: 2,
    rows: { read: 22, written: 10 },
  },
  "codespace/ask": {
    kind: "must-not-be-lost",
    why: "Queued with what a person pressed: their codespace starts, stops or stands by only through this. What's asked is in CodespaceAsk, which is cleared only once its queue has it, so a lost message is asked again at the next. A repeat asks for the same again: where only the answer was lost, whether its agents may work there counts at the queue as chosen once more. The receiver never throws: a call that fails queues its own successor with backoff, so one codespace that can't be reached holds up no other.",
    // The codespace's queue: its settings and a start, then again without it where the month's limit refused.
    cost: 2,
    rows: { read: 20, written: 16 },
  },
  "codespace/expire": {
    kind: "must-not-be-lost",
    why: "A codespace nobody uses keeps a disk githost pays for, and its page says when it goes. One a message, synchronous; the next is queued for when it's due, read again from the rows each time.",
    cost: 0,
    rows: { read: 30, written: 40 },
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
    { priority: Queue.PRIORITY_FOREGROUND, scheduled },
  );
}

/** Wake for the next to be deleted or told of, if one is asleep. One waiting for a later time is brought forward. */
function queueExpiry(sql: SqlStorage): void {
  const scheduled = CodespaceSql.nextExpiry(sql);
  if (scheduled !== null)
    QueueSql.ensure<CodespaceMessage>(
      sql,
      { type: "codespace/expire" },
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
): void {
  QueueSql.ensure<CodespaceMessage>(sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled,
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
      console.error("codespace/tell: failed", error);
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
    );
  else if (CodespaceSql.selectUntold(sql, 1).length > 0)
    queueRound(
      sql,
      { type: "codespace/tell" },
      Date.now() + (failed ? TELL_AGAIN_MS : 0),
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
    case "codespace/expire":
      CodespaceActOps.expire(context, Date.now());
  }
}

export type { CodespaceMessage as Message };
export {
  ask,
  codespacePolicies as policies,
  queueAsk,
  queueExpiry,
  queueTell,
  receiveCodespaceMessage as receive,
};

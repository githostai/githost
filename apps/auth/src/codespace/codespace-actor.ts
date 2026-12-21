// The codespace aspect's queued work: telling the owner of each codespace's repository what it is now
// (githost/program#474). The rows still to tell are CodespaceTold's, which triggers keep, so whatever
// changes a codespace needn't say so: the object looks as each request ends (queueTell).
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Account from "../account/account.ts";
import * as CodespaceSql from "./codespace-sql.ts";
import * as CodespaceToldOps from "./codespace-told-ops.ts";

/** Tell of one, past `after`: a round goes over all there are. `failed`: one before it in this round did. */
interface CodespaceTellMessage {
  readonly type: "codespace/tell";
  readonly after?: string | undefined;
  readonly failed?: true | undefined;
}

/** How long after a round in which one failed the next begins. */
const TELL_AGAIN_MS = 60_000;

type CodespaceMessage = CodespaceTellMessage;

const codespacePolicies: Queue.Policies<CodespaceMessage> = {
  "codespace/tell": {
    kind: "must-not-be-lost",
    why: "Queued as a codespace changes: how the owners of its repository know it's there and can stop it. One a message. What's left to tell is in CodespaceTold, so a lost message is queued again at the object's next request. The receiver never throws: a call that fails leaves its row to the next round, a minute on, so one organization that can't be reached holds up neither the others nor what its person presses.",
    // The repository's owner, and the owner before where it moved.
    cost: 2,
    rows: { read: 22, written: 10 },
  },
};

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
  await tellNext(access.context, message);
}

export type { CodespaceMessage as Message };
export {
  codespacePolicies as policies,
  queueTell,
  receiveCodespaceMessage as receive,
};

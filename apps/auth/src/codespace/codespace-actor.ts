// The codespace aspect's queued work: telling the owner of each codespace's repository what it is now
// (githost/program#474). The rows still to tell are CodespaceTold's, which triggers keep, so whatever
// changes a codespace needn't say so: the object looks as each request ends (queueTell).
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Account from "../account/account.ts";
import * as CodespaceSql from "./codespace-sql.ts";
import * as CodespaceToldOps from "./codespace-told-ops.ts";

interface CodespaceTellMessage {
  readonly type: "codespace/tell";
}

type CodespaceMessage = CodespaceTellMessage;

const codespacePolicies: Queue.Policies<CodespaceMessage> = {
  "codespace/tell": {
    kind: "must-not-be-lost",
    why: "Queued as a codespace changes: how the owners of its repository know it's there and can stop it. One a message. What's left to tell is in CodespaceTold, so a failed call throws and the drain tries it again, and a lost message is queued again at the object's next request.",
    // The repository's owner, and the owner before where it moved.
    cost: 2,
    rows: { read: 15, written: 8 },
  },
};

/** Tell, if anything is still to be told. */
function queueTell(sql: SqlStorage, now: number): void {
  if (CodespaceSql.selectUntold(sql, 1).length > 0)
    QueueSql.ensure<CodespaceMessage>(
      sql,
      { type: "codespace/tell" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
    );
}

async function receiveCodespaceMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  _message: CodespaceMessage,
): Promise<void> {
  const { context } = access;
  const [one] = CodespaceSql.selectUntold(context.sql, 1);
  if (one === undefined) return;
  await CodespaceToldOps.tell(context, one, crypto.randomUUID());
  queueTell(context.sql, Date.now());
}

export type { CodespaceMessage as Message };
export {
  codespacePolicies as policies,
  queueTell,
  receiveCodespaceMessage as receive,
};

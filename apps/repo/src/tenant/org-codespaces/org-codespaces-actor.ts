// The org-codespaces aspect's queued work: when something changes that decides who may use codespaces
// here, the Accounts of the codespaces it may touch are told to ask the rule again. The message carries
// no answer: Cloudflare's queue can deliver twice and out of order, and an old "no" arriving last would
// stand. repo tells auth by queue, so it goes on `githost-member-left`, a page of codespaces a run.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { CodespaceLookMessage } from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { countItems } from "@githost/lib/row-meter-part";
import type * as Tenant from "../tenant.ts";
import * as OrgCodespacesListOps from "./org-codespaces-list-ops.ts";
import * as OrgCodespacesListSql from "./org-codespaces-list-sql.ts";

interface CodespacesLookMessage {
  readonly type: "codespaces/look";
}

type OrgCodespacesMessage = CodespacesLookMessage;

/** Codespaces told of in one run: a queue takes at most 100 messages in one send. */
const PAGE = 100;

const orgCodespacesPolicies: Queue.Policies<OrgCodespacesMessage> = {
  "codespaces/look": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Queued in the transaction of the change: how a codespace shuts within moments of its person losing the repository, and opens again as soon as it's back. Lost, it would wait for the Account's own ask, an hour or a day on. What's left to tell is in org_codespaces_due, so a failed send throws and the drain tries it again.",
    cost: 1,
    // Its items are the codespaces of a page: each read by its index and its row, and marked where a
    // repository's visibility changed.
    rows: {
      read: 20,
      written: 8,
      each: { read: 4, written: 6, most: PAGE },
    },
  },
};

/** Tell those concerned, if the caller's transaction left any to tell (org_codespaces_due's triggers). */
function queueLook(sql: SqlStorage): void {
  if (OrgCodespacesListSql.selectDue(sql) !== undefined)
    QueueSql.ensure<OrgCodespacesMessage>(
      sql,
      { type: "codespaces/look" },
      { priority: Queue.PRIORITY_FOREGROUND, scheduled: Date.now() },
    );
}

async function receiveOrgCodespacesMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  _message: OrgCodespacesMessage,
): Promise<void> {
  const { context } = access;
  const { env, sql, storage } = context;
  const due = OrgCodespacesListSql.selectDue(sql);
  if (due === undefined) return;
  const rows = OrgCodespacesListSql.selectDueRows(sql, due, PAGE);
  countItems(rows.length);
  // On a public repository a codespace is anyone's to use, whoever its person is and whatever the setting.
  const told = due.what === "repo" ? rows : rows.filter((r) => r.seen === 1);
  if (told.length > 0)
    await env.MemberLeftQueue.sendBatch(
      told.map(({ accountId, codespaceId }) => ({
        body: {
          kind: "codespace-look",
          accountId,
          codespaceId,
        } satisfies CodespaceLookMessage,
      })),
    );
  storage.transactionSync(() => {
    if (due.what === "repo")
      OrgCodespacesListSql.setSeen(
        sql,
        rows.map((r) => r.id),
        OrgCodespacesListOps.isShut(sql, due.id),
      );
    OrgCodespacesListSql.advance(
      sql,
      due,
      rows.length < PAGE ? null : (rows.at(-1)?.id ?? null),
    );
    queueLook(sql);
  });
}

export type { OrgCodespacesMessage as Message };
export {
  PAGE,
  orgCodespacesPolicies as policies,
  queueLook,
  receiveOrgCodespacesMessage as receive,
};

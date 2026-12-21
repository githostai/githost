// The org-codespaces aspect's queued work: when something changes that decides who may use codespaces
// here, the Accounts of the codespaces it may touch are told to ask the rule again. The message carries
// no answer: Cloudflare's queue can deliver twice and out of order, and an old "no" arriving last would
// stand. repo never calls auth, so it goes on `githost-member-left`, a page of codespaces a run.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { CodespaceLookMessage } from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { countItems } from "@githost/lib/row-meter-part";
import * as DirectorySql from "../directory/directory-sql.ts";
import type * as Tenant from "../tenant.ts";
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
    why: "Queued in the transaction of the change: how the organization's agents in a codespace stop within moments of its person losing the repository. Lost, they'd go on until the Account's own hourly ask. What's left to tell is in org_codespaces_due, so a failed send throws and the drain tries it again.",
    cost: 1,
    // Its items are the codespaces of a page: each read by its index and its row, and deleted where a
    // repository became public.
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
  if (rows.length > 0)
    await env.MemberLeftQueue.sendBatch(
      rows.map(({ accountId, codespaceId }) => ({
        body: {
          kind: "codespace-look",
          accountId,
          codespaceId,
        } satisfies CodespaceLookMessage,
      })),
    );
  storage.transactionSync(() => {
    if (
      due.what === "repo" &&
      DirectorySql.selectRepoFull(sql, due.id)?.visibility === "public"
    )
      OrgCodespacesListSql.removeUnseen(
        sql,
        rows.map((r) => r.id),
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

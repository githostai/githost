// The provenance aspect's actor message (queue.ts's conventions): provenance/pull-sessions, an
// attach's session added to the open pulls its commits head, a page of ATTACH_PULLS_PAGE at a time.
// A commit may head pulls on any number of branches, so the attach's own transaction does the first
// page and queues the rest, each page queuing the next until one comes back short.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { countItems } from "@githost/lib/row-meter-part";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Repo from "../repo/repo.ts";
import * as ProvenanceSql from "./provenance-sql.ts";

interface PullSessionsMessage {
  readonly type: "provenance/pull-sessions";
  readonly oids: readonly string[];
  readonly session: string;
  readonly agentId: number;
  readonly at: number;
  /** The last pull number done: this page starts after it. */
  readonly after: number;
}

type ProvenanceMessage = PullSessionsMessage;

/**
 * One page: the open pulls at `oids` after `after` gain the session. A full page queues the next.
 * In the caller's transaction.
 */
function pullSessionsPage(
  sql: SqlStorage,
  repoId: number,
  m: Omit<PullSessionsMessage, "type">,
): void {
  const pulls = ProvenanceSql.selectOpenPullsAt(sql, repoId, m.oids, m.after);
  // Each pull of the page is one of its items (the policy's rows below).
  countItems(pulls.length);
  ProvenanceSql.addPullSessions(sql, pulls, [m.session], m.agentId, m.at);
  const last = pulls.at(-1);
  if (pulls.length === ProvenanceSql.ATTACH_PULLS_PAGE && last !== undefined)
    QueueSql.enqueue<PullSessionsMessage>(
      sql,
      { type: "provenance/pull-sessions", ...m, after: last },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

function receiveProvenanceMessage(
  receive: Queue.ReceiveAccess<Repo.Context>,
  message: ProvenanceMessage,
): Promise<void> {
  const { context } = receive;
  context.storage.transactionSync(() => {
    pullSessionsPage(context.sql, context.entity.repoId, message);
  });
  return Promise.resolve();
}

const provenancePolicies: Queue.Policies<ProvenanceMessage> = {
  "provenance/pull-sessions": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "Provenance a pull shows: an attach's session on every open pull its commits head, past the first page the attach did itself. Local rows only.",
    cost: 0,
    // Each pull of the page gains the session and keeps its newest. Finding the page reads every open
    // pull at the commits, not only the page's: 1,501 read for 500 at one commit, measured.
    rows: {
      read: 600,
      written: 4,
      each: { read: 16, written: 3, most: ProvenanceSql.ATTACH_PULLS_PAGE },
    },
  },
};

export type { ProvenanceMessage as Message };
export {
  pullSessionsPage,
  receiveProvenanceMessage as receive,
  provenancePolicies as policies,
};

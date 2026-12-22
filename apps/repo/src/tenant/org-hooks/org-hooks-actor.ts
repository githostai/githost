// The org-hooks aspect's queued work: one of its repositories' events, told to the hooks that take it
// (githost#604). The repository's stream says what happened (`repo/hooks`), in the order it happened, in the
// call it makes anyway; the hooks are read here, so no repository keeps a list of them and a hook hears a
// repository made after it.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as Keep from "../../webhooks/webhooks-keep.ts";
import { sendDeliveries } from "../../webhooks/webhooks-port.ts";
import type * as Ingest from "../ingest/ingest.ts";
import type * as Tenant from "../tenant.ts";

interface OrgHooksFanoutMessage {
  readonly type: "org-hooks/fanout";
  readonly repoId: number;
  /** The event's seq in the repository's log. */
  readonly eventSeq: number;
  readonly events: readonly Keep.Told[];
}

type OrgHooksMessage = OrgHooksFanoutMessage;

/** One of its repositories' events arrived: queue its deliveries, if an active hook takes it. */
function told(
  context: { readonly sql: SqlStorage },
  e: Pick<Ingest.RepoHooksEvent, "repoId" | "eventSeq" | "events">,
): void {
  if (!Keep.anyTakes(context.sql, e.events)) return;
  QueueSql.enqueue<OrgHooksMessage>(
    context.sql,
    {
      type: "org-hooks/fanout",
      repoId: e.repoId,
      eventSeq: e.eventSeq,
      events: e.events,
    },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: Date.now() },
  );
}

async function receiveOrgHooksMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: OrgHooksMessage,
): Promise<void> {
  const { sql, env, entity } = access.context;
  // Deleted since: it tells nobody anything (githost#362).
  if (entity.deletion !== undefined) return;
  const { tenantId } = entity;
  const { repoId, eventSeq } = message;
  const parts = await Keep.deliveriesOf(
    sql,
    message.events,
    `t${String(tenantId)}/r${String(repoId)}/${String(eventSeq)}`,
    eventSeq,
  );
  await sendDeliveries(
    env,
    parts.map((d) => ({ ...d, tenantId, repoId, build: true })),
  );
}

const orgHooksPolicies: Queue.Policies<OrgHooksMessage> = {
  "org-hooks/fanout": {
    kind: "may-be-dropped",
    why: "As a repository's webhooks/fanout: queued so taking a repository's events never waits on the Workers Queue, and so its one sendBatch is bounded (at most MAX_HOOKS hooks × the 3 GitHub events one of a repository's is). A retry sends the same deliveries under the same guids. Tried for over an hour, since whoever owns the hook is never told (githost#858), and holding only the other deliveries, which go the same way; dropped after that, that event's deliveries are lost, as a Workers Queue outage would lose them, and nothing else depends on it.",
    cost: 1,
    retry: { attempts: 14, baseMs: 5_000, capMs: 600_000 },
    // Each hook, at most MAX_HOOKS, and the message's own row.
    rows: { read: 30, written: 4 },
  },
};

export type { OrgHooksMessage as Message };
export {
  orgHooksPolicies as policies,
  receiveOrgHooksMessage as receive,
  told,
};

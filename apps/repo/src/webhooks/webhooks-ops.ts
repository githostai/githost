// A repository's webhooks: its events told to them, and to its organization's. What any keeper of hooks
// does is webhooks-keep.ts's. A delivery goes out through githost-hook-deliveries: an event's fan-out
// (webhooks/fanout, one sendBatch for every hook it goes to), a ping, or a redelivery, each one send. The
// consumer asks `prepare` for the signed request, or `bodyFor` for one the organization's object signs,
// and reports what it saw.
import * as ActsSql from "../acts/acts-sql.ts";
import { pingBody } from "@githost/github-shapes/webhooks";
import * as AuditSql from "@githost/lib/audit-sql";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as AuditActs from "../audit/audit-acts.ts";
import * as RecordEvent from "../events/record.ts";
import * as EventsSql from "../events/events-sql.ts";
import type * as Events from "../events/events.ts";
import type * as Issues from "../issues/issues.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Webhooks from "./webhooks.ts";
import type * as WebhooksActor from "./webhooks-actor.ts";
import { eventBody, withNames } from "./webhooks-body.ts";
import { eventFacts, githubEvents } from "./webhooks-events.ts";
import * as Keep from "./webhooks-keep.ts";
import * as WebhooksSql from "./webhooks-sql.ts";

function record(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  type: "webhooks.created" | "webhooks.edited" | "webhooks.deleted",
  webhookId: number,
  now: Repo.Millis,
): void {
  RecordEvent.event(
    access.context,
    {
      type,
      actor: acting.actor,
      subject: { kind: "webhook", id: String(webhookId) },
      payload: { hook_id: webhookId },
    },
    now,
    { act: ActsSql.put(access.context.sql, acting.act) },
  );
}

/** Write the change to `webhookId` in the audit log: `before` it, and as it is now. */
function audit(
  context: Repo.Context,
  webhookId: number,
  before: Webhooks.Val | undefined,
): void {
  const { repoId } = context.entity;
  const after = WebhooksSql.select(context.sql, webhookId)?.val;
  AuditSql.entry(context.sql, {
    what: "webhook",
    who: null,
    on: { kind: "repository", id: repoId },
    before: WebhooksSql.audited(before),
    after: WebhooksSql.audited(after),
  });
}

/** The repository as the keeper of its own hooks. `acting` is needed only to change one. */
function keeper(
  access: Repo.ContextAccess,
  acting?: Issues.Acting,
): Keep.Keeper {
  const { context } = access;
  const { repoId } = context.entity;
  return {
    storage: context.storage,
    keys: context.env.DATA_KEYS,
    target: { type: "repository", id: repoId },
    write: (now, change) => AuditActs.byCaller(access, { now }, change),
    changed(what, webhookId, before, now) {
      audit(context, webhookId, before);
      if (acting !== undefined)
        record(access, acting, `webhooks.${what}`, webhookId, now);
    },
    rebuilds: (d) =>
      d.eventSeq !== null && eventAt(access, d.eventSeq) !== null,
    send: ({ again, ...d }) =>
      context.ports.webhooks.send([
        { ...d, repoId, redeliver: again?.deliveryId ?? null },
      ]),
  };
}

/** The event `seq`, if the log still has it. */
function eventAt(
  access: Pick<Repo.ContextAccess, "context">,
  seq: number,
): Events.Val | null {
  const [ev] = EventsSql.selectAfter(access.context.sql, seq - 1, 1);
  return ev !== undefined && ev.seq === seq ? ev : null;
}

/**
 * Whether a webhook may be told of `ev` as things stand. A deleted repository tells only of its deletion: its
 * webhooks, their secrets and their logs last as long as it can be restored. One that's back doesn't say it was
 * deleted, on a retry that would have whoever mirrors it drop a live repository.
 */
const tells = (entity: Repo.Val, ev: Events.Val): boolean =>
  (entity.state === "live") === (ev.type !== "repo.deleted");

/**
 * Called by RecordEvent inside the write's transaction: when an active hook subscribes to one of
 * the event's GitHub events, queue webhooks/fanout for it. Local SQL only (at most MAX_HOOKS rows).
 */
function recorded(
  context: Pick<Repo.Context, "sql">,
  seq: number,
  ev: Events.Def,
  now: Repo.Millis,
): void {
  const events = githubEvents(ev);
  if (events.length === 0 || !Keep.anyTakes(context.sql, events)) return;
  const message: WebhooksActor.FanoutMessage = { type: "webhooks/fanout", seq };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now,
  });
}

/**
 * webhooks/fanout: one delivery per (GitHub event, active hook subscribed to it), as one send. At
 * most MAX_HOOKS hooks times the 3 events one Repo event maps to: within the send's 100.
 */
async function fanout(access: Repo.ContextAccess, seq: number): Promise<void> {
  const ev = eventAt(access, seq);
  if (ev === null) return;
  const { repoId } = access.context.entity;
  const parts = await Keep.deliveriesOf(
    access.context.sql,
    githubEvents(ev),
    "r" + String(repoId) + "/" + String(seq),
    seq,
  );
  await access.context.ports.webhooks.send(
    parts.map((d) => ({ ...d, repoId })),
  );
}

/**
 * POST /webhooks/:id/prepare, for the delivery consumer: the request, built and signed here so the
 * secret never leaves the Domain. Null when there's nothing to send: the hook is gone or inactive
 * (a ping still goes), the event or the delivery redelivered has gone, or the repository has (`tells`). At most 3 subrequests,
 * the body's reads (webhooks-body.ts): 1 names everyone in it; a push reads its commits in 1 or 2
 * more, and a run, a suite or a status its commit in 1, or 2 when
 * a fork's pull is at it.
 */
async function prepare(
  access: Repo.ContextAccess,
  m: Webhooks.RepoDelivery,
  now: Repo.Millis,
): Promise<Keep.Prepared | null> {
  const { context } = access;
  const repo = context.entity;
  const hook = WebhooksSql.select(context.sql, m.webhookId);
  if (hook === undefined || (!hook.val.active && m.event !== "ping"))
    return null;
  // A ping or a redelivery is somebody asking, of a repository that's there to ask of.
  if (repo.state !== "live" && (m.event === "ping" || m.redeliver !== null))
    return null;
  let json: string | null = null;
  let ev: Events.Val | null = null;
  if (m.redeliver !== null) {
    const d = WebhooksSql.selectDelivery(
      context.sql,
      m.webhookId,
      m.redeliver,
      now,
    );
    if (d === undefined) return null;
    if (d.request.cut === null) json = d.request.payload;
  }
  if (json === null && m.event !== "ping") {
    ev = m.eventSeq === null ? null : eventAt(access, m.eventSeq);
    if (ev === null || (m.redeliver === null && !tells(repo, ev))) return null;
  }
  if (json === null) {
    json = JSON.stringify(
      ev === null
        ? await withNames(context, (s) =>
            pingBody(s, Keep.hookFacts(hook.val), repo),
          )
        : await eventBody(access, ev, eventFacts(ev), {
            event: m.event,
            action: m.action,
          }),
    );
  }
  return Keep.signed(keeper(access), hook, m, json);
}

/**
 * POST /webhooks/body, for the delivery consumer: an event's body for a hook of the organization
 * `tenantId`, as this repository's own hook would be sent it; the organization's object signs it. Null
 * when there's none to give. It's built from the repository as it is now, so only for an organization
 * that owned it when the event happened and still does: one it has left is told nothing more. A
 * deleted repository tells only of its deletion. Subrequests as prepare's.
 */
async function bodyFor(
  access: Repo.ContextAccess,
  ask: {
    readonly tenantId: number;
    readonly eventSeq: number;
    readonly event: string;
    readonly action: string | null;
  },
): Promise<string | null> {
  const { entity, sql } = access.context;
  const [ev] = EventsSql.logAfter(sql, ask.eventSeq - 1, 1);
  if (
    ev === undefined ||
    ev.seq !== ask.eventSeq ||
    ev.payer.tenantId !== ask.tenantId ||
    entity.tenantId !== ask.tenantId ||
    !tells(entity, ev) ||
    !githubEvents(ev).some(
      (w) => w.event === ask.event && w.action === ask.action,
    )
  )
    return null;
  return JSON.stringify(
    await eventBody(access, ev, eventFacts(ev), {
      event: ask.event,
      action: ask.action,
    }),
  );
}

export { keeper, recorded, fanout, prepare, bodyFor, eventAt };

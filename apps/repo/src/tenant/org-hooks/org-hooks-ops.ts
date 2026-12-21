// An organization's webhooks (githost#604): one hook hears every repository it owns, those made later too.
// What keeping hooks takes is webhooks-keep.ts's, as for a repository's own; this says whose they are here,
// who may, and what a delivery says.
//
// Who may (access-set's read, #604): a delivery quotes any repository here, so its owners alone read them, on a
// credential for every repository (TenantAuth.requireOwner). A hook sends all of them outside for as long as
// it stands, whoever made it, so only an owner in person changes one, pings it or sends a delivery again.
import { orgPingBody } from "@githost/github-shapes/webhooks";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import type * as Webhooks from "../../webhooks/webhooks.ts";
import * as Keep from "../../webhooks/webhooks-keep.ts";
import { sendDeliveries } from "../../webhooks/webhooks-port.ts";
import * as WebhooksSql from "../../webhooks/webhooks-sql.ts";
import * as AuditActs from "../audit-acts.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";

/** The organization as the keeper of its hooks. */
function keeper(access: Tenant.ContextAccess): Keep.Keeper {
  const { context } = access;
  const { sql } = context;
  const { tenantId } = context.entity;
  return {
    storage: context.storage,
    keys: context.env.DATA_KEYS,
    target: { type: "organization", id: tenantId },
    write: (now, change) => AuditActs.byCaller(access, now, change),
    changed(_what, webhookId, before) {
      AuditSql.entry(sql, {
        what: "webhook",
        who: null,
        on: { kind: "organization", id: tenantId },
        before: WebhooksSql.audited(before),
        after: WebhooksSql.audited(WebhooksSql.select(sql, webhookId)?.val),
      });
    },
    // The repository keeps its events longer than this log keeps a delivery, and builds a body only for the
    // organization it's in (WebhooksOps.bodyFor).
    rebuilds: (d) =>
      d.eventSeq !== null &&
      d.repoId !== null &&
      DirectorySql.selectRepoFull(sql, d.repoId) !== undefined,
    send: ({ again, ...d }) =>
      sendDeliveries(context.env, [
        {
          ...d,
          tenantId,
          repoId: again?.repoId ?? null,
          build: again !== null && again.request.cut !== null,
          redeliver: again?.deliveryId ?? null,
        },
      ]),
  };
}

/** The keeper, for a caller who may read its hooks, or change them. 404 for a person's own object. */
function keep(
  access: Tenant.ContextAccess,
  level: "read" | "write",
): Keep.Keeper {
  if (access.context.entity.kind !== "Organization")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  if (level === "write") TenantAuth.requireOwnerInPerson(access);
  else TenantAuth.requireOwner(access, "read");
  return keeper(access);
}

/**
 * For the delivery consumer: the signed request. `body` is the event's, from its repository; null where it's
 * here, a ping's or one kept whole. Null when there's nothing to send: the hook is gone or inactive (a ping
 * still goes), or the delivery sent again has gone.
 */
async function prepare(
  access: Tenant.ContextAccess,
  m: Webhooks.OrgDelivery,
  body: string | null,
  now: number,
): Promise<Keep.Prepared | null> {
  const { sql, entity, env } = access.context;
  // Deleted since: it tells nobody anything, as receive in org-hooks-actor.ts (githost#362).
  if (entity.deletion !== undefined) return null;
  const hook = WebhooksSql.select(sql, m.webhookId);
  if (hook === undefined || (!hook.val.active && m.event !== "ping"))
    return null;
  let json = body;
  if (json === null && m.redeliver !== null) {
    const d = WebhooksSql.selectDelivery(sql, m.webhookId, m.redeliver, now);
    if (d !== undefined && d.request.cut === null) json = d.request.payload;
  } else if (json === null && m.event === "ping") {
    const login = DirectorySql.selectAccount(sql, entity.tenantId)?.login;
    if (login !== undefined)
      json = JSON.stringify(
        orgPingBody(
          env.PUBLIC_ORIGIN.replace(/\/+$/, ""),
          { id: entity.tenantId, login, type: "Organization" },
          Keep.hookFacts(hook.val),
        ),
      );
  }
  return json === null ? null : Keep.signed(keeper(access), hook, m, json);
}

export { keep, prepare };

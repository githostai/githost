// Who is making a change to who can reach this repository (@githost/lib/audit). Each entry is kept
// here and copied to the owner's Tenant, since a purge empties this object: repo/delete waits until
// the copies have arrived (audit-actor.ts sends them).
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Acts from "../acts/acts.ts";
import type * as Repo from "../repo/repo.ts";
import * as AuditActor from "./audit-actor.ts";

interface AuditActsParams {
  readonly now: number;
  readonly admin?: boolean | undefined;
  readonly from?: Audit.From | undefined;
  /** A transfer's: the new owner's Tenant, which has the transfer's own entries too. */
  readonly toTenant?: number | undefined;
}

function run<T>(
  context: Repo.Context,
  actor: Audit.Actor,
  params: AuditActsParams,
  change: () => T,
): T {
  const { tenantId } = context.entity;
  return AuditSql.act(
    context.storage,
    {
      actor,
      now: params.now,
      admin: params.admin,
      from: params.from,
      homes:
        params.toTenant === undefined
          ? [tenantId]
          : [tenantId, params.toTenant],
    },
    () => {
      const result = change();
      AuditActor.queue(context.sql, params.now);
      return result;
    },
  );
}

/** Run `change` in a transaction, as the request's caller. */
const byCaller = <T>(
  access: Repo.ContextAccess,
  params: AuditActsParams,
  change: () => T,
): T => run(access.context, Audit.actorOfClaims(access.claims), params, change);

/** Run `change` in a transaction, by nobody: what it followed from is in `params`. */
const byNobody = <T>(
  context: Repo.Context,
  params: AuditActsParams,
  change: () => T,
): T => run(context, Audit.NOBODY, params, change);

const THROUGH: readonly Audit.Through["kind"][] = [
  "signed-in",
  "token",
  "session",
  "browser",
  "connector",
  "instance-restore",
];

/** Who an act (acts.ts) says did it, as the audit log says it. A CI job's and a mod's are their bots'. */
function actorOf(act: Acts.Def): Audit.Actor {
  if (act.accountId === null) return Audit.NOBODY;
  const through = THROUGH.find((k) => k === act.credential.kind);
  return {
    by: {
      kind: through === "connector" ? "connector" : Acts.kindOf(act),
      id: act.accountId,
      owner: act.ownerId,
      chain: act.chain,
    },
    through:
      through === undefined
        ? null
        : {
            kind: through,
            // An app's is the name it gave itself, which no entry holds.
            id: through === "connector" ? null : act.credential.id,
            session: act.session,
          },
    login: act.login,
  };
}

/** Run `change`, in its caller's transaction, as whoever `act` says did what it follows from: a push's, a merge's. */
function byAct(
  sql: SqlStorage,
  act: Acts.Def,
  now: number,
  change: (repoId: number) => void,
): void {
  const repo = sql
    .exec<{ repoId: number; tenantId: number }>(
      "SELECT repo_id AS repoId, tenant_id AS tenantId FROM repo",
    )
    .one();
  AuditSql.actWithin(
    sql,
    { actor: actorOf(act), now, homes: [repo.tenantId] },
    () => {
      change(repo.repoId);
      AuditActor.queue(sql, now);
    },
  );
}

export { byAct, byCaller, byNobody };

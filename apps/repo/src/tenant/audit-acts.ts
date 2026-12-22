// Who is making a change to access here (@githost/lib/audit): the request's caller, or, for what an
// event or a purge does, nobody and why. Every write to a table reach 0016's triggers watch runs in one
// of these, or it fails. What each may have changed for people's codespaces is told after it.
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as OrgCodespacesActor from "./org-codespaces/org-codespaces-actor.ts";
import * as SteppedInOps from "./stepped-in/stepped-in-ops.ts";
import * as TenantAuth from "./tenant-auth.ts";
import type * as Tenant from "./tenant.ts";

/**
 * Run `change` in a transaction, as the request's caller. It's a site administrator's act only where nothing else
 * would have let them make it (TenantAuth.onlyAsSiteAdmin), and then the owners are told (stepped-in-ops.ts). `repoId`:
 * the repository it's about, whose administrators may make it too.
 */
function byCaller<T>(
  access: Tenant.ContextAccess,
  now: number,
  change: () => T,
  why?: Audit.Why,
  repoId?: number,
): T {
  return called(
    access,
    now,
    TenantAuth.onlyAsSiteAdmin(access, repoId),
    change,
    why,
  );
}

/**
 * Run `change` in a transaction, as the request's caller, a site administrator: for what only one of those may do,
 * which stays an administrator's act where they own what it's about. The other owners hear of it. `act`: its id.
 */
function byAdministrator<T>(
  access: Tenant.ContextAccess,
  now: number,
  act: string,
  change: () => T,
): T {
  return called(access, now, true, change, undefined, act);
}

function called<T>(
  access: Tenant.ContextAccess,
  now: number,
  admin: boolean,
  change: () => T,
  why?: Audit.Why,
  act?: string,
): T {
  return AuditSql.act(
    access.context.storage,
    {
      actor: Audit.actorOfClaims(access.opened?.claims),
      admin,
      act,
      reason: access.reason,
      now,
      from: why === undefined ? undefined : { act: null, why },
    },
    () => {
      const done = change();
      SteppedInOps.queueOwn(access.context, now);
      OrgCodespacesActor.queueLook(access.context.sql);
      return done;
    },
  );
}

/**
 * Run `change` in a transaction, following from something done elsewhere: by whom and in which act,
 * where it's known.
 */
function following<T>(
  context: Pick<Tenant.Context, "storage">,
  now: number,
  why: Audit.Why,
  change: () => T,
  cause: Audit.Cause | null = null,
): T {
  return AuditSql.act(
    context.storage,
    {
      actor: {
        by: cause?.by ?? null,
        through: cause?.through ?? null,
        login: null,
      },
      admin: cause?.admin,
      act: cause?.act,
      reason: cause?.reason,
      now,
      // What it's part of has the same act id, so there's no other act to name.
      from: { act: null, why },
    },
    () => {
      const done = change();
      OrgCodespacesActor.queueLook(context.storage.sql);
      return done;
    },
  );
}

/** Made here for an act nobody sent: an organization's founding, a repository's makers. */
const causeBy = (by: Audit.By): Audit.Cause => ({
  act: crypto.randomUUID(),
  by,
  admin: false,
  through: null,
});

export { byAdministrator, byCaller, causeBy, following };

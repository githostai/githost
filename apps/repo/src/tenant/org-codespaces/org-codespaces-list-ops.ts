// The codespaces an organization's owners see, and their Stop (githost/program#474). Each one's Account
// tells this list of it (told, gone). An owner reads whose it is, its repository, size, state, last use,
// whether work was never pushed and which of the organization's secrets it has, and can stop it. Nothing
// here opens one, or says what it's called or what's in it.
import type { SqlStorage } from "@cloudflare/workers-types";
import { codespaceStopPurpose } from "@githost/lib/codespace-stop";
import { HttpError } from "@githost/lib/http-error";
import * as AuditSql from "@githost/lib/audit-sql";
import { countItems } from "@githost/lib/row-meter-part";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as AuditActs from "../audit-acts.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";
import * as OrgCodespacesList from "./org-codespaces-list.ts";
import * as OrgCodespacesListSql from "./org-codespaces-list-sql.ts";
import * as OrgCodespacesOps from "./org-codespaces-ops.ts";

function missing(): never {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "No such codespace",
  });
}

/** The Account whose list this changes: only its own. */
function requireTeller(access: Tenant.ContextAccess, accountId: number): void {
  if (OrgCodespacesOps.personOf(access) !== accountId)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "An Account tells only of its own codespaces",
    });
}

/** Whether a repository is here and not public, so its owners see the codespaces on it. */
function isShut(sql: SqlStorage, repoId: number | null): boolean {
  const repo =
    repoId === null ? undefined : DirectorySql.selectRepoFull(sql, repoId);
  return repo !== undefined && repo.visibility !== "public";
}

/**
 * `PUT /codespaces/list/:accountId/:codespaceId` (S(auth, codespace-told), for its person): what it is
 * now. One on a public repository is its person's business alone unless it has a secret of the
 * organization's: it's kept, and its owners don't see it.
 */
function told(
  access: Tenant.ContextAccess,
  accountId: number,
  codespaceId: string,
  is: OrgCodespacesList.Told,
): void {
  requireTeller(access, accountId);
  const { entity, sql, storage } = access.context;
  if (entity.kind !== "Organization") return;
  storage.transactionSync(() => {
    OrgCodespacesListSql.put(
      sql,
      accountId,
      codespaceId,
      is,
      is.secrets.length > 0 || isShut(sql, is.repoId),
    );
  });
}

/** `DELETE` of the same: it's deleted, or its repository isn't the organization's any more. */
function gone(
  access: Tenant.ContextAccess,
  accountId: number,
  codespaceId: string,
): void {
  requireTeller(access, accountId);
  OrgCodespacesListSql.remove(access.context.sql, accountId, codespaceId);
}

/** One as an owner reads it, with the rule asked now. A fork's originals aren't asked: its Account does. */
function entryOf(
  context: Tenant.Context,
  row: OrgCodespacesList.Row,
): OrgCodespacesList.Entry {
  const { codespaceId: _id, seq: _seq, ...said } = row;
  const repo =
    row.repoId === null
      ? undefined
      : DirectorySql.selectRepoFull(context.sql, row.repoId);
  return {
    ...said,
    access: OrgCodespacesOps.useHere(context, repo, row.accountId).may,
  };
}

/** `GET /codespaces/list` (an owner): last used first, everyone's or one person's. */
function list(
  access: Tenant.ContextAccess,
  query: OrgCodespacesList.Query,
): OrgCodespacesList.Entries {
  const { context } = access;
  OrgCodespacesOps.requireOrg(context);
  TenantAuth.requireOwner(access, "read");
  const rows = OrgCodespacesListSql.page(
    context.sql,
    query.accountId,
    query.after,
    query.limit + 1,
  );
  const page = rows.slice(0, query.limit);
  countItems(page.length);
  const last = page.at(-1);
  return {
    codespaces: page.map((row) => entryOf(context, row)),
    total: OrgCodespacesListSql.count(context.sql, query.accountId),
    next:
      rows.length > query.limit && last !== undefined
        ? OrgCodespacesList.cursorOf(last)
        : null,
  };
}

/**
 * `POST /codespaces/list/:id/stop` `{accountId}` (an owner): the claim that stops this one, for the
 * caller to take to its person's Account, which checks it again. `accountId` is the person it was asked
 * under, so one named beside somebody else is no codespace. Audited here as it's allowed.
 */
async function stop(
  access: Tenant.ContextAccess,
  id: number,
  accountId: number,
): Promise<OrgCodespacesList.Stop> {
  const { context } = access;
  OrgCodespacesOps.requireOrg(context);
  const owner = TenantAuth.requireOwner(access, "write");
  const { entity, env, sql } = context;
  const row = OrgCodespacesListSql.select(sql, id);
  if (
    row === undefined ||
    row.accountId !== accountId ||
    row.repoId === null ||
    DirectorySql.selectRepoFull(sql, row.repoId) === undefined
  )
    return missing();
  const { repoId } = row;
  AuditActs.byCaller(access, Date.now(), () => {
    AuditSql.entry(sql, {
      what: "codespace",
      who: { kind: "account", id: accountId },
      on: { kind: "repository", id: repoId },
      before: null,
      after: { op: "stop", codespace: id },
    });
  });
  return {
    accountId,
    codespaceId: row.codespaceId,
    claim: await mintRepoSeal(env.SERVICE_KEYS, {
      sub: {
        kind: "service",
        purpose: codespaceStopPurpose({
          orgId: entity.tenantId,
          codespaceId: row.codespaceId,
        }),
        for: owner.id,
      },
      aud: ["auth"],
      rid: crypto.randomUUID(),
    }),
    codespace: entryOf(context, row),
  };
}

export { gone, isShut, list, stop, told };

// Who may use codespaces on a repository here, and an organization's say in it (GitHub's codespaces
// access). A public repository's anyone may use, whoever they are; a private or internal one's, whoever
// has a role on it, and in an organization only those its owners let. The rule is asked when a codespace
// is made, when one asks for a credential or a secret, and when an organization's agent starts there;
// never when its person opens it, which is theirs alone to do.
//
// A private fork is still the code of the repository it was forked from, and of the one that was a fork
// of, so their owners answer for it too, whoever the fork belongs to: otherwise forking would be a way
// round the setting. The two asked are its parent and the first of them all.
import type { SqlStorage } from "@cloudflare/workers-types";
import { isAgentId, primary, repoTenantQuery } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { countItems } from "@githost/lib/row-meter-part";
import * as ForksClient from "../../forks/forks-client.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as StartsFrom from "../../starts/starts-from.ts";
import * as AuditActs from "../audit-acts.ts";
import type * as Directory from "../directory/directory.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as ReachOps from "../reach/reach-ops.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import * as TenantAuth from "../tenant-auth.ts";
import * as TenantClient from "../tenant-client.ts";
import type * as Tenant from "../tenant.ts";
import * as OrgCodespaces from "./org-codespaces.ts";
import * as OrgCodespacesSql from "./org-codespaces-sql.ts";

function refuse(status: number, type: string, message: string): never {
  throw new HttpError({ status, type, message });
}

function requireOrg(context: Tenant.Context): void {
  if (context.entity.kind !== "Organization")
    refuse(
      404,
      "not-found",
      "Only an organization decides who may use codespaces",
    );
}

/** The person a service's claim acts for: the caller never says who in its request. */
function personOf(access: Tenant.ContextAccess): number {
  const c = access.opened?.claims;
  if (c?.kind !== "service" || c.acting.kind !== "for")
    return refuse(401, "unauthenticated", "This route takes a person's claim");
  if (isAgentId(c.acting.id))
    return refuse(422, "not-a-user", "Only a person uses a codespace");
  return c.acting.id;
}

/** This owner's own answer. `no-access` comes first, so the setting is never told to someone with no role. */
function useHere(
  context: Tenant.Context,
  repo: Pick<Directory.RepoEntry, "repoId" | "visibility"> | undefined,
  personId: number,
): OrgCodespaces.Use {
  const { sql, entity } = context;
  // Deleted (githost/githost#362): nobody opens its repositories, public ones included, until it's restored.
  if (repo === undefined || entity.deletion !== undefined)
    return { may: false, why: "no-access" };
  const member = ReachSql.selectMember(sql, personId);
  const yes: OrgCodespaces.Use = {
    may: true,
    yours:
      entity.kind === "User"
        ? entity.tenantId === personId &&
          // Still its agent's own: what it holds is that agent's (starts-from.ts).
          ReachSql.selectMade(sql, repo.repoId)?.own !== true
        : member !== undefined,
  };
  if (repo.visibility === "public") return yes;
  // Anyone signed in reads an internal repository (can.ts), with a role there or not.
  if (
    repo.visibility !== "internal" &&
    ReachOps.judgedRank(context, repo.repoId, [personId]) === 0
  )
    return { may: false, why: "no-access" };
  if (entity.kind === "User") return yes;
  const visibility = OrgCodespacesSql.selectVisibility(sql);
  const no = (why: "off" | "not-chosen"): OrgCodespaces.Use => ({
    may: false,
    why,
    by: entity.tenantId,
    owner: member?.role === "owner",
  });
  switch (visibility) {
    case "disabled":
      return no("off");
    case "selected_members":
      return OrgCodespacesSql.isChosen(sql, personId) ? yes : no("not-chosen");
    case "all_members":
      return member === undefined ? no("not-chosen") : yes;
    case "all_members_and_outside_collaborators":
      return yes;
  }
}

/**
 * `GET /codespaces/use?repoId=` (S(auth, codespace-use), for the person asked about). A private
 * repository is asked what it's a fork of (1), and so is a public one of theirs. For a private fork, the
 * owners of those answer too: whose they are (1), and each one's answer (≤2). `yours` for a fork is whether
 * its files are (StartsFrom.stranger, ≤3). One that can't be reached fails the call, which is never a yes.
 */
async function use(
  access: Tenant.ContextAccess,
  repoId: number,
): Promise<OrgCodespaces.Use> {
  const { context } = access;
  const personId = personOf(access);
  const repo = DirectorySql.selectRepoFull(context.sql, repoId);
  const here = useHere(context, repo, personId);
  const open = repo?.visibility === "public";
  if (!here.may || (open && !here.yours)) return here;
  // The repository says whether it's a fork, not its row here: that hears of its parent only later.
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "codespace-use", for: personId },
    rid: crypto.randomUUID(),
  });
  const { above } = await ForksClient.above(
    { RepoDomain: context.env.RepoDomain, token },
    repoId,
  );
  if (above.length === 0) return here;
  const yes = async (): Promise<OrgCodespaces.Use> => ({
    may: true,
    yours: here.yours && (await filesTheirs(context, above, personId)),
  });
  if (open) return yes();
  // On the primary: a replica that hasn't heard of one yet would read as gone, and let them in.
  const owners = await primary(
    context.directory,
    above.map((id) => repoTenantQuery(id)),
  );
  const answers = await Promise.all(
    above.map(async (id, i) => {
      const owner = owners[i]?.[0];
      // Gone for good: nobody is left to answer for that one.
      return owner === undefined
        ? here
        : await TenantClient.codespacesUseHere(
            { TenantDomain: context.env.TenantDomain, token },
            { tenantId: owner.tenant },
            id,
          );
    }),
  );
  const no = answers.find((a) => !a.may);
  if (no === undefined) return yes();
  return no.why === "no-access" ? { may: false, why: "original" } : no;
}

/** Whether a fork's files, here where `personId` belongs, came from nobody they haven't accepted. */
async function filesTheirs(
  context: Tenant.Context,
  above: readonly number[],
  personId: number,
): Promise<boolean> {
  const { tenantId } = context.entity;
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "members", anonymous: true },
    rid: crypto.randomUUID(),
  });
  const why = await StartsFrom.stranger(
    // useHere has said it isn't an agent's own.
    { tenantId, above, anotherAgents: () => Promise.resolve(false) },
    personId,
    {
      directory: context.directory,
      hasMember: async (orgId, id) => {
        // This one's own is known here, and was asked already (useHere).
        if (orgId === tenantId)
          return ReachSql.selectMember(context.sql, id) !== undefined;
        const which = await TenantClient.membersWhich(
          { TenantDomain: context.env.TenantDomain, token },
          { tenantId: orgId },
          { ids: [id] },
        );
        return which.members.includes(id);
      },
    },
  );
  return why === null;
}

/** `GET /codespaces/use/here?repoId=` (S(repo, codespace-use)): this owner's answer alone, for a fork's. */
function useOriginal(
  access: Tenant.ContextAccess,
  repoId: number,
): OrgCodespaces.Use {
  const { context } = access;
  return useHere(
    context,
    DirectorySql.selectRepoFull(context.sql, repoId),
    personOf(access),
  );
}

/** `GET /codespaces/access` (an owner). */
function read(
  access: Tenant.ContextAccess,
  after: number,
  limit: number,
): OrgCodespaces.Page {
  const { context } = access;
  requireOrg(context);
  TenantAuth.requireOwner(access, "read");
  const { sql } = context;
  const chosen = OrgCodespacesSql.selectChosen(sql, after, limit + 1);
  const page = chosen.slice(0, limit);
  const total = OrgCodespacesSql.countChosen(sql);
  countItems(total);
  return {
    visibility: OrgCodespacesSql.selectVisibility(sql),
    chosen: page,
    total,
    next: chosen.length > limit ? (page.at(-1) ?? null) : null,
  };
}

/** Everyone named has to be a person who is a member here or has a role on a repository here (GitHub's 400). */
function requireHere(context: Tenant.Context, ids: readonly number[]): void {
  const here = OrgCodespacesSql.selectHere(context.sql, ids);
  if (ids.some((id) => isAgentId(id) || !here.has(id)))
    refuse(
      400,
      "not-here",
      "Everyone chosen has to be a person who is a member of the organization or a collaborator on one of its repositories",
    );
}

function requireRoom(context: Tenant.Context): void {
  const total = OrgCodespacesSql.countChosen(context.sql);
  countItems(total);
  if (total > OrgCodespaces.MAX_CHOSEN)
    refuse(
      422,
      "validation",
      `At most ${String(OrgCodespaces.MAX_CHOSEN)} people can be chosen: past that, let all members use codespaces`,
    );
}

/** Exactly these chosen: only what changes is written, so the audit log has only that. */
function replaceChosen(sql: SqlStorage, chosen: readonly number[]): void {
  const named = new Set(chosen);
  const was = OrgCodespacesSql.selectChosen(sql, 0, OrgCodespaces.MAX_CHOSEN);
  countItems(was.length + chosen.length);
  OrgCodespacesSql.unchoose(
    sql,
    was.filter((id) => !named.has(id)),
  );
  OrgCodespacesSql.choose(sql, chosen);
}

/** `PUT /codespaces/access` (an owner): the setting, and who is chosen where it says. */
function set(access: Tenant.ContextAccess, to: OrgCodespaces.Set): void {
  const { context } = access;
  requireOrg(context);
  TenantAuth.requireOwner(access, "write");
  const { sql } = context;
  const { visibility, chosen, also } = to;
  AuditActs.byCaller(access, Date.now(), () => {
    if (chosen !== undefined) {
      requireHere(context, chosen);
      replaceChosen(sql, chosen);
    }
    if (also !== undefined) {
      requireHere(context, also);
      countItems(also.length);
      OrgCodespacesSql.choose(sql, also);
      requireRoom(context);
    }
    OrgCodespacesSql.putVisibility(sql, visibility);
  });
}

/** `POST` or `DELETE /codespaces/access/users` (an owner), while the setting is the people chosen, as on GitHub. */
function change(
  access: Tenant.ContextAccess,
  act: "add" | "remove",
  ids: readonly number[],
): void {
  const { context } = access;
  requireOrg(context);
  TenantAuth.requireOwner(access, "write");
  const { sql } = context;
  countItems(ids.length);
  AuditActs.byCaller(access, Date.now(), () => {
    if (OrgCodespacesSql.selectVisibility(sql) !== "selected_members")
      refuse(
        422,
        "validation",
        "People are chosen while the organization's codespaces access is selected_members",
      );
    if (act === "remove") {
      OrgCodespacesSql.unchoose(sql, ids);
      return;
    }
    requireHere(context, ids);
    OrgCodespacesSql.choose(sql, ids);
    requireRoom(context);
  });
}

export { change, personOf, read, requireOrg, set, use, useHere, useOriginal };

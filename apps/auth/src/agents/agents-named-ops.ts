// The repositories a person names as they make an agent (githost#648): the new agent's grant lists them, and
// each gives it a role there, so naming one is all it takes. Whose repository it is decides, on what the
// person's own credential may do there at that moment (repo's `POST /reach/named`): auth only passes the names
// on, once to each owner's Tenant, to check them all before the agent is made and to give them once it is.
//
// An organization's own agent gets its roles from its grant at its own Tenant as it's made
// (access-set-ops.ts), and one an agent makes gets its maker's: neither is given anything here. An
// organization's is still told of a repository that isn't the organization's, which its grant gives nothing on.
import { type DirectoryRepo, reposByIds } from "@githost/directory/read";
import { type FieldError, HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import type * as Account from "../account/account.ts";
import { signService } from "../sign.ts";
import * as Agents from "./agents.ts";

/** What a making's grant names: its repositories by owner, and the role each is given at. */
interface Named {
  /** The person's own seal, which each owner's Tenant judges by. */
  readonly seal: string;
  readonly role: "read" | "write" | "admin";
  readonly byOwner: ReadonlyMap<number, readonly number[]>;
}

/** The most a grant's permissions come to on a repository, as repo's grantRank ranks an organization's agent's. */
function roleOf(grant: Agents.Grant): Named["role"] {
  if (grant.scopes["administration"] === "write") return "admin";
  return Object.values(grant.scopes).includes("write") ? "write" : "read";
}

/** Asks one owner's Tenant to check these, or with an agent, to give them. */
async function ask(
  access: Account.ContextAccess,
  named: Named,
  ownerId: number,
  repos: readonly number[],
  agentId: number | null,
): ReturnType<typeof TenantClient.giveNamed> {
  const { env } = access.context;
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "named",
    aud: ["repo"],
    acting: { on: named.seal },
    rid: access.rid,
  });
  return await TenantClient.giveNamed(
    { TenantDomain: env.TenantDomain, token },
    { tenantId: ownerId },
    { repos, role: named.role, agentId },
  );
}

/** One that isn't there, or isn't theirs to see: named by nothing but its id, and answered the same. */
const missing = (repoId: number, where: string): FieldError => ({
  resource: "Repository",
  field: String(repoId),
  code: "missing",
  message: "There's no repository " + String(repoId) + " " + where,
});

/** Why one can't be given, for its person to read. */
function said(
  repoId: number,
  repo: DirectoryRepo | undefined,
  why: "not-found" | "not-admin",
): FieldError {
  if (repo === undefined || why === "not-found")
    return missing(repoId, "that you can see");
  const name = repo.owner + "/" + repo.name;
  return {
    resource: "Repository",
    field: String(repoId),
    code: "custom",
    message:
      "You don't administer " +
      name +
      ", so you can't give an agent access to it. Ask " +
      (repo.ownerType === "Organization" ? "an owner of " : "") +
      repo.owner,
  };
}

/** Nothing is made: every repository that can't be given, each with why. */
function refuse(errors: readonly FieldError[]): never {
  throw new HttpError({
    status: 422,
    type: "repositories-not-given",
    message:
      "The agent wasn't made, because it can't be given every repository you named. " +
      errors.flatMap((e) => e.message ?? []).join(". "),
    errors,
  });
}

/**
 * The repositories `grant` names one by one, each checked before anything is made: 422 naming every one that
 * can't be given. Null where there's nothing to give once it's made: none named ("all" is a limit, not a
 * choice of each), or an organization's agent. The directory once (1), and each owner's Tenant once.
 */
async function requireNamed(
  access: Account.ContextAccess,
  grant: Agents.Grant | null,
): Promise<Named | null> {
  const { context, caller } = access;
  const { entity } = context;
  if (grant === null || grant.repos === "all" || grant.repos.length === 0)
    return null;
  const ids = [...new Set(grant.repos)];
  const repos = await reposByIds(context.directory, ids);
  if (entity.type === "Organization") {
    // Whether it's somebody else's or nobody's isn't said.
    const wrong = ids.filter(
      (id) => repos.get(id)?.ownerId !== entity.accountId,
    );
    if (wrong.length > 0)
      refuse(wrong.map((id) => missing(id, "in " + entity.login)));
    return null;
  }
  if (caller.kind !== "claims" || caller.seal === undefined)
    throw new Error("a person makes an agent on their own seal");
  const byOwner = new Map<number, number[]>();
  for (const id of ids) {
    const ownerId = repos.get(id)?.ownerId;
    if (ownerId === undefined) continue;
    const theirs = byOwner.get(ownerId);
    if (theirs === undefined) byOwner.set(ownerId, [id]);
    else theirs.push(id);
  }
  if (byOwner.size > Agents.MAX_NAMED_OWNERS)
    throw new HttpError({
      status: 422,
      type: "too-many-owners",
      message:
        "Name repositories of at most " +
        String(Agents.MAX_NAMED_OWNERS) +
        " owners as you make an agent, and add the others afterwards",
    });
  const named: Named = { seal: caller.seal, role: roleOf(grant), byOwner };
  const answers = await Promise.all(
    [...byOwner].map(([ownerId, theirs]) =>
      ask(access, named, ownerId, theirs, null),
    ),
  );
  const why = new Map(
    answers.flatMap((a) => a.refused.map((r) => [r.repoId, r.why] as const)),
  );
  const wrong = ids.flatMap((id) => {
    const repo = repos.get(id);
    const reason = repo === undefined ? "not-found" : why.get(id);
    return reason === undefined ? [] : [said(id, repo, reason)];
  });
  if (wrong.length > 0) refuse(wrong);
  return named;
}

/**
 * Give the agent just made what its person named, and answer those it wasn't given: their standing changed
 * since the check, or an owner's Tenant didn't answer. The agent stands either way, so nothing here throws:
 * its person is told which, and gives them from the repository's Access page.
 */
async function giveNamed(
  access: Account.ContextAccess,
  named: Named,
  agentId: number,
): Promise<readonly number[]> {
  const left = await Promise.all(
    [...named.byOwner].map(async ([ownerId, repos]) => {
      try {
        const { refused } = await ask(access, named, ownerId, repos, agentId);
        return refused.map((r) => r.repoId);
      } catch (error) {
        console.error("named: an owner didn't give", ownerId, error);
        return repos;
      }
    }),
  );
  return left.flat();
}

export type { Named };
export { giveNamed, requireNamed };

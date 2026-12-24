// The repositories a person names as they make an agent (githost#648): each gives it a role there, so naming
// one is all it takes. Whose repository it is decides, on what the person's own credential may do there at that
// moment (repo's `POST /reach/named`): auth only passes the names on, once to each owner's Tenant, to check them
// all before the agent is made and to give them once it is. One it can't be given makes nothing, a public one
// too: without a role an agent only reads there, as it could anyway (githost#734).
//
// An organization's own agent is given its roles at its own Tenant as it's made (access-set-ops.ts), on the
// organization's repositories alone, and one an agent makes gets its maker's there.
import { failureLine } from "@githost/lib/failure-line";
import { type DirectoryRepo, reposByIds } from "@githost/directory/read";
import type { Given, Role } from "@githost/lib/agent-roles";
import { type FieldError, HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import type * as Account from "../account/account.ts";
import { signService } from "../sign.ts";
import * as Agents from "./agents.ts";

/** What's named: at each owner's, its repositories or all of them, and the role. */
interface Named {
  /** The person's own seal, which each owner's Tenant judges by. */
  readonly seal: string;
  readonly role: Role;
  readonly byOwner: ReadonlyMap<number, Given["repos"]>;
}

/** An organization whose agent it is, and how to name it. */
interface OfOrg {
  readonly id: number;
  readonly login: string;
}

/** Asks one owner's Tenant to check these, or with an agent, to give them. */
async function ask(
  access: Account.ContextAccess,
  named: Pick<Named, "seal" | "role">,
  ownerId: number,
  repos: Given["repos"],
  agentId: number | null,
  making: boolean,
  checkFor?: number,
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
    { repos, role: named.role, agentId, making, checkFor },
  );
}

/**
 * The seal of whoever names the repositories, which their owners' Tenants judge: the caller's own, or where a
 * front (mcp, web) acts on it in a service claim of its own, the one it acts on. A service claim is never
 * nested in auth's, so passing the front's on would refuse every naming that came through one. A claim only
 * `for` an id says nothing of what its person may do: 403.
 */
function ownSeal(caller: Account.ContextAccess["caller"]): string {
  if (caller.kind === "claims") {
    const { claims } = caller.opened;
    if (claims.kind !== "service" && caller.seal !== undefined)
      return caller.seal;
    if (claims.kind === "service" && claims.acting.kind === "on")
      return claims.acting.seal;
  }
  throw new HttpError({
    status: 403,
    type: "forbidden",
    message: "Repositories are named on their person's own credential",
  });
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
  why: TenantClient.Reach.NamedRefusal,
): FieldError {
  if (repo === undefined || why === "not-found")
    return missing(repoId, "that you can see");
  const name = repo.owner + "/" + repo.name;
  const admin =
    (repo.ownerType === "Organization" ? "an owner of " : "") + repo.owner;
  const message = {
    "not-admin":
      "You can't write to " +
      name +
      ", so you can't give an agent access to it. Ask " +
      admin,
    removed:
      "An administrator of " +
      name +
      " took this agent off it, so only they can give it a role again. Ask " +
      admin,
    "admin-set":
      "An administrator of " +
      name +
      " set this agent's role there, so only they can change it. Ask " +
      admin,
    "too-many":
      "You've brought as many agents to " +
      name +
      " as one person may. Ask " +
      admin +
      " to give this one a role",
    "org-no":
      repo.owner +
      " doesn't let people bring their own agents to its private or internal repositories, so only " +
      admin +
      " can give this one access to " +
      name,
  }[why];
  return {
    resource: "Repository",
    field: String(repoId),
    code: "custom",
    message,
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

/** How many owners one request may name, and what it says past them. */
interface OwnersAsked {
  readonly most: number;
  readonly refusal: string;
}

/** A making: MAX_NAMED_OWNERS owners, the rest added afterwards. */
const MAKING: OwnersAsked = {
  most: Agents.MAX_NAMED_OWNERS,
  refusal:
    "Name repositories of at most " +
    String(Agents.MAX_NAMED_OWNERS) +
    " owners as you make an agent, and add the others afterwards",
};

/** Naming more for an agent that's made: one owner's a request. */
const ONE_OWNER: OwnersAsked = {
  most: 1,
  refusal:
    "Name one owner's repositories at a time for an agent that's made: send another for each owner",
};

/** Each owner's repositories among `repos`, by owner: 422 past what one request may ask. */
function byOwnerOf(
  repos: Iterable<DirectoryRepo>,
  asked: OwnersAsked = MAKING,
): ReadonlyMap<number, readonly number[]> {
  const byOwner = new Map<number, number[]>();
  for (const { id, ownerId } of repos) {
    const theirs = byOwner.get(ownerId);
    if (theirs === undefined) byOwner.set(ownerId, [id]);
    else theirs.push(id);
  }
  if (byOwner.size > asked.most)
    throw new HttpError({
      status: 422,
      type: "too-many-owners",
      message: asked.refusal,
    });
  return byOwner;
}

/**
 * What `given` names, checked before anything is made: 422 naming every repository that can't be given. Null
 * where nothing is named, and for an organization's agent, whose own Tenant gives it what's named as it's made:
 * the organization's repositories alone. The directory once (1), and each owner's Tenant once.
 */
async function requireNamed(
  access: Account.ContextAccess,
  given: Given | null,
): Promise<Named | null> {
  const { context } = access;
  const { entity } = context;
  if (given === null || (given.repos !== "all" && given.repos.length === 0))
    return null;
  if (entity.type === "Organization") {
    await requireOrgs(context, given, {
      id: entity.accountId,
      login: entity.login,
    });
    return null;
  }
  return await checkNamed(access, given, entity.accountId, null, MAKING);
}

/** 422 unless every repository `given` names is the organization's (the directory, 1). Whose another is isn't said. */
async function requireOrgs(
  context: Account.Context,
  given: Given,
  org: OfOrg,
): Promise<void> {
  if (given.repos === "all") return;
  const repos = await reposByIds(context.directory, given.repos);
  const others = given.repos.filter((id) => repos.get(id)?.ownerId !== org.id);
  if (others.length > 0)
    refuse(
      others.map((id) =>
        missing(
          id,
          "in " +
            org.login +
            ". Someone who administers another owner's repository gives this agent a role there",
        ),
      ),
    );
}

/**
 * `given` checked on its owners' side, on the caller's own seal: 422 naming every repository that can't be. "all"
 * is every one of `ownerId`'s, and an organization's agent (`org`) is given the organization's alone. The
 * directory once (1), and each owner's Tenant once. `agentId`: the agent they're for, where it's made already, so
 * one it's kept out of is refused here with why (githost#898).
 */
async function checkNamed(
  access: Account.ContextAccess,
  given: Given,
  ownerId: number,
  org: OfOrg | null,
  owners: OwnersAsked,
  agentId?: number,
): Promise<Named> {
  const { context, caller } = access;
  const { role } = given;
  const seal = ownSeal(caller);
  if (given.repos === "all") {
    // Refused there unless the caller owns every one.
    await ask(access, { seal, role }, ownerId, "all", null, false);
    return { seal, role, byOwner: new Map([[ownerId, "all"]]) };
  }
  if (org !== null) await requireOrgs(context, given, org);
  const ids = [...new Set(given.repos)];
  const repos = await reposByIds(context.directory, ids);
  const byOwner = byOwnerOf(
    ids.flatMap((id) => repos.get(id) ?? []),
    owners,
  );
  const answers = await Promise.all(
    [...byOwner].map(([owner, theirs]) =>
      ask(access, { seal, role }, owner, theirs, null, false, agentId),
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
  return { seal, role, byOwner };
}

/**
 * Give the agent what was named, as it's made (`making`, which tells it nothing) or since, and answer what it wasn't given after all, since its person's standing changed
 * after the check or an owner's Tenant didn't answer. The agent stands either way, so nothing here throws: its
 * person is told which.
 */
async function giveNamed(
  access: Account.ContextAccess,
  named: Named,
  agentId: number,
  making: boolean,
): Promise<Agents.NamedView> {
  const left = await Promise.all(
    [...named.byOwner].map(async ([ownerId, repos]) => {
      try {
        const { refused } = await ask(
          access,
          named,
          ownerId,
          repos,
          agentId,
          making,
        );
        return refused.map((r) => r.repoId);
      } catch (error) {
        console.error(
          failureLine(`named: an owner didn't give ${String(ownerId)}`, error),
        );
        return repos;
      }
    }),
  );
  return {
    notGiven: left.includes("all")
      ? "all"
      : left.flatMap((l) => (l === "all" ? [] : l)),
  };
}

export type { Named, OfOrg };
export { checkNamed, giveNamed, ONE_OWNER, requireNamed };

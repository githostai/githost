// The repositories a person names as they make an agent (githost#648): the new agent's grant lists them, and
// each gives it a role there, so naming one is all it takes. Whose repository it is decides, on what the
// person's own credential may do there at that moment (repo's `POST /reach/named`): auth only passes the names
// on, once to each owner's Tenant, to check them all before the agent is made and to give them once it is.
//
// A public repository the person can't give stops nothing: an agent needs no role there to read, open issues
// and comment as its grant allows, so it's made, and the answer says it only takes part there. That holds
// whatever its permissions are, since one grant's permissions are for every repository it names.
//
// An organization's own agent gets its roles from its grant at its own Tenant as it's made
// (access-set-ops.ts), and one an agent makes gets its maker's: neither is given anything here. An
// organization's still takes part in somebody else's public repository, and is refused any other of theirs.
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
  /** The public ones it gets no role on: said, and never given. */
  readonly takesPart: readonly number[];
}

/** What was named and not given: `notGiven` can be given again, `takesPart` needs somebody who can write there. */
type Left = Pick<Agents.Created, "notGiven" | "takesPart">;

/** The most a grant's permissions come to on a repository, as repo's grantRank ranks an organization's agent's. */
function roleOf(grant: Agents.Grant): Named["role"] {
  if (grant.scopes["administration"] === "write") return "admin";
  return Object.values(grant.scopes).includes("write") ? "write" : "read";
}

/** Asks one owner's Tenant to check these, or with an agent, to give them. */
async function ask(
  access: Account.ContextAccess,
  named: Pick<Named, "seal" | "role">,
  ownerId: number,
  repos: readonly number[],
  agentId: number | null,
  making: boolean,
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
    { repos, role: named.role, agentId, making },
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
    "too-many":
      "You've brought as many agents to " +
      name +
      " as one person may. Ask " +
      admin +
      " to give this one a role",
    "org-no":
      repo.owner +
      " doesn't let people bring their own agents to its private repositories, so only " +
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

/** Whose agent it is, for what's asked: a person's, or an organization's (its id, and how to name it). */
type AgentOf =
  | { readonly kind: "person" }
  | {
      readonly kind: "organization";
      readonly id: number;
      readonly where: string;
    };

/**
 * The repositories `grant` names one by one, each checked before anything is made: 422 naming every one that
 * can't be given, but a public one, where the agent takes part without a role. Null where none is named ("all"
 * is a limit, not a choice of each). An organization's own are its agent's by its grant, so only the others
 * are asked about, and none is given. The directory once (1), and each owner's Tenant once.
 */
async function requireNamed(
  access: Account.ContextAccess,
  grant: Agents.Grant | null,
): Promise<Named | null> {
  const { entity } = access.context;
  if (grant === null || grant.repos === "all" || grant.repos.length === 0)
    return null;
  return await checkNamed(
    access,
    grant.repos,
    roleOf(grant),
    entity.type === "Organization"
      ? {
          kind: "organization",
          id: entity.accountId,
          where: "in " + entity.login,
        }
      : { kind: "person" },
    MAKING,
  );
}

/**
 * `ids` checked on their owners' side, on the caller's own seal, at `role`: 422 naming every one that can't be
 * given (a public one is taken part in instead). For an organization's agent, its own are left to its grant
 * and the others only taken part in. The directory once (1), and each owner's Tenant once.
 */
async function checkNamed(
  access: Account.ContextAccess,
  named: readonly number[],
  role: Named["role"],
  of: AgentOf,
  owners: OwnersAsked,
): Promise<Named> {
  const { context, caller } = access;
  const ids = [...new Set(named)];
  const repos = await reposByIds(context.directory, ids);
  const ofOrg = of.kind === "organization";
  const asked = ofOrg
    ? ids.filter((id) => repos.get(id)?.ownerId !== of.id)
    : ids;
  const byOwner = byOwnerOf(
    asked.flatMap((id) => repos.get(id) ?? []),
    owners,
  );
  const checking = { seal: ownSeal(caller), role };
  const answers = await Promise.all(
    [...byOwner].map(([ownerId, theirs]) =>
      ask(access, checking, ownerId, theirs, null, false),
    ),
  );
  const why = new Map(
    answers.flatMap((a) => a.refused.map((r) => [r.repoId, r.why] as const)),
  );
  const open = new Set(answers.flatMap((a) => a.open));
  const wrong = asked.flatMap((id) => {
    if (open.has(id)) return [];
    // An organization's agent gets nothing in another's private one, whoever makes it: whose it is isn't said.
    if (ofOrg) return [missing(id, of.where)];
    const repo = repos.get(id);
    const reason = repo === undefined ? "not-found" : why.get(id);
    return reason === undefined ? [] : [said(id, repo, reason)];
  });
  if (wrong.length > 0) refuse(wrong);
  const takesPart = asked.filter(
    (id) => open.has(id) && (ofOrg || why.has(id)),
  );
  const given = new Set(ofOrg ? [] : ids.filter((id) => !why.has(id)));
  return {
    ...checking,
    byOwner: byOwnerOf(
      [...repos.values()].filter((r) => given.has(r.id)),
      owners,
    ),
    takesPart,
  };
}

/**
 * Give the agent what its person named, as it's made (`making`, which tells it nothing) or since, and answer the rest: those it only takes part in, and those
 * it wasn't given after all, since their standing changed after the check or an owner's Tenant didn't answer.
 * The agent stands either way, so nothing here throws: its person is told which.
 */
async function giveNamed(
  access: Account.ContextAccess,
  named: Named,
  agentId: number,
  making: boolean,
): Promise<Left> {
  const left = await Promise.all(
    [...named.byOwner].map(async ([ownerId, repos]): Promise<Left> => {
      try {
        const answer = await ask(
          access,
          named,
          ownerId,
          repos,
          agentId,
          making,
        );
        const open = new Set(answer.open);
        const refused = answer.refused.map((r) => r.repoId);
        return {
          notGiven: refused.filter((id) => !open.has(id)),
          takesPart: refused.filter((id) => open.has(id)),
        };
      } catch (error) {
        console.error("named: an owner didn't give", ownerId, error);
        return { notGiven: repos, takesPart: [] };
      }
    }),
  );
  return {
    notGiven: left.flatMap((l) => l.notGiven),
    takesPart: [...named.takesPart, ...left.flatMap((l) => l.takesPart)],
  };
}

export type { AgentOf, Named };
export { checkNamed, giveNamed, ONE_OWNER, requireNamed, roleOf };

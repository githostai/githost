// A person's or an organization's keys for their agents: who may save, give and take them back, at their own Tenant,
// which then passes the call on to their keys object (`a<id>`). As Repo does for a repository's (keys/keys-http.ts),
// but here there's one rule: the person themself, or an owner of the organization in person, on a full credential.
// Never an agent, a fine-grained token or an app: whoever holds one of these keys gives it to agents everywhere.
//
// An agent passes on a key it was given at its own home (pass): the home knows which key it has by that name.
//
// Subrequests: the keys object (1); to show who has a key, the homes of agents homed elsewhere (at most MAX_HOMES).
import * as Audit from "@githost/lib/audit";
import { isOwnAgentToken } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type * as Keys from "../../keys/keys.ts";
import * as KeysClient from "../../keys/keys-client.ts";
import type * as KeysParse from "../../keys/keys-parse.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import * as TenantAuth from "../tenant-auth.ts";
import * as TenantClient from "../tenant-client.ts";
import type * as Tenant from "../tenant.ts";
import * as AccountKeys from "./account-keys.ts";

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

interface Front {
  readonly keys: KeysClient.Access;
  readonly home: Keys.Home;
  readonly by: Keys.Write;
}

async function keysFor(
  context: Tenant.Context,
  id: number,
): Promise<KeysClient.Access> {
  return {
    KeysDomain: context.env.KeysDomain,
    token: await mintRepoSeal(context.env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "keys", for: id },
      rid: crypto.randomUUID(),
    }),
  };
}

/** The caller is whoever's keys these are, in person; what a call to their keys object carries. */
async function front(access: Tenant.ContextAccess): Promise<Front> {
  TenantAuth.requireOwnerInPerson(access);
  const { context } = access;
  const { tenantId } = context.entity;
  return {
    keys: await keysFor(context, TenantAuth.principalOf(access).id),
    home: { accountId: tenantId },
    // An account changes hands never, so there's one generation.
    by: { tenantId, generation: 0, actor: Audit.actorOf(access.opened) },
  };
}

/** What a home knows of its agents and the keys they have by a name. No calls. */
function names(
  context: Tenant.Context,
  asked: readonly AccountKeys.NamesAsk[],
): readonly AccountKeys.NamesAnswer[] {
  return asked.map(({ agentId, name }) => {
    const standing = ReachSql.selectStanding(context.sql, agentId);
    return {
      agentId,
      name,
      stopped: standing?.state !== "live" || standing.stopped !== null,
      keys: ReachSql.selectKeysNamed(context.sql, agentId, name, Date.now()),
    };
  });
}

/** `names` for agents of several homes: this one's from its rows, at most MAX_HOMES others asked, 1 each. */
async function namesOf(
  context: Tenant.Context,
  asked: readonly (AccountKeys.NamesAsk & { readonly ownerId: number })[],
): Promise<ReadonlyMap<string, AccountKeys.NamesAnswer>> {
  const homes = new Map<number, AccountKeys.NamesAsk[]>();
  for (const { ownerId, agentId, name } of asked)
    homes.set(ownerId, [...(homes.get(ownerId) ?? []), { agentId, name }]);
  const here = context.entity.tenantId;
  const others = [...homes]
    .filter(([ownerId]) => ownerId !== here)
    .slice(0, AccountKeys.MAX_HOMES);
  const elsewhere = await Promise.all(
    others.map(async ([tenantId, ask]) => {
      try {
        return await TenantClient.keyNames(
          {
            TenantDomain: context.env.TenantDomain,
            token: await mintRepoSeal(context.env.SERVICE_KEYS, {
              sub: { kind: "service", purpose: "authorize", anonymous: true },
              rid: crypto.randomUUID(),
            }),
          },
          { tenantId },
          ask.slice(0, AccountKeys.MAX_NAMES),
        );
      } catch (error) {
        // The page says less of those agents, and still says who has the key.
        console.error("account keys: t" + String(tenantId) + "'s names", error);
        return [];
      }
    }),
  );
  // Read after the calls, as the agents here stand now.
  const answers = [
    ...names(context, homes.get(here) ?? []),
    ...elsewhere.flat(),
  ];
  return new Map(answers.map((a) => [String(a.agentId) + " " + a.name, a]));
}

/** Whether `other` is nearer to an agent than a key of `here`'s: a repository's to any, an organization's to a person's. */
const isNearer = (context: Tenant.Context, other: string): boolean =>
  other.startsWith("r") ||
  (context.entity.kind === "User" &&
    other !== "a" + String(context.entity.tenantId));

type Shown = Pick<Keys.Row, "name" | "users" | "repositories">;

/** Each key with what this Tenant, and its agents' homes, know of who has it. */
async function shown<T extends Shown>(
  context: Tenant.Context,
  keys: readonly T[],
): Promise<
  readonly (Omit<T, "users" | "repositories"> & {
    readonly users: readonly AccountKeys.User[];
    readonly repositories: readonly AccountKeys.Repository[];
  })[]
> {
  const named = await namesOf(
    context,
    keys.flatMap(({ name, users }) =>
      users.map(({ agentId, ownerId }) => ({ agentId, ownerId, name })),
    ),
  );
  const repoIds = [
    ...new Set(keys.flatMap((k) => k.repositories.map((r) => r.repoId))),
  ];
  const ours = new Set(
    repoIds.filter(
      (id) => DirectorySql.selectRepo(context.sql, id) !== undefined,
    ),
  );
  const writers = ReachSql.countWritingAgents(
    context.sql,
    [...ours].slice(0, AccountKeys.MAX_COUNTED),
  );
  return keys.map((key) => ({
    ...key,
    users: key.users.map((user) => {
      const known = named.get(String(user.agentId) + " " + key.name);
      return {
        ...user,
        stopped: known?.stopped ?? null,
        instead: (known?.keys ?? []).filter((k) => isNearer(context, k.scope)),
      };
    }),
    repositories: key.repositories.map((r) => ({
      ...r,
      ours: ours.has(r.repoId),
      agents: writers.get(r.repoId) ?? null,
    })),
  }));
}

async function one(
  context: Tenant.Context,
  view: Keys.View,
): Promise<AccountKeys.View> {
  const [key] = await shown(context, [view]);
  if (key === undefined) throw notFound();
  return key;
}

async function list(access: Tenant.ContextAccess): Promise<AccountKeys.Answer> {
  const { keys, home } = await front(access);
  const answer = await KeysClient.list(keys, home);
  const rows = await shown(access.context, answer.keys);
  return {
    ...answer,
    keys: rows.map((key) => {
      // Uncounted (null) reads as somebody's: the key's own page says it isn't known.
      const open = key.repositories.filter((r) => r.ours && r.agents !== 0);
      return {
        ...key,
        repositories: key.repositories
          .toSorted((a, b) => (b.agents ?? 0) - (a.agents ?? 0))
          .slice(0, AccountKeys.LISTED),
        repositoryCount: key.repositories.length,
        openCount: open.length,
      };
    }),
  };
}

async function view(
  access: Tenant.ContextAccess,
  ref: Keys.Ref,
): Promise<AccountKeys.View> {
  const { keys, home } = await front(access);
  return await one(access.context, await KeysClient.view(keys, home, ref));
}

async function used(
  access: Tenant.ContextAccess,
  ref: Keys.Ref,
  after: string | null,
): Promise<Keys.UsedAnswer> {
  const { keys, home } = await front(access);
  return await KeysClient.used(keys, home, ref, after);
}

/** 422 unless each is a repository of this organization's now: a person's key is for agents alone. */
function requireOurs(
  context: Tenant.Context,
  repoIds: readonly number[],
): void {
  if (repoIds.length === 0) return;
  if (context.entity.kind !== "Organization")
    throw new HttpError({
      status: 422,
      type: "agents-only",
      message: "A person's key is given to agents, not to repositories",
    });
  for (const repoId of repoIds)
    if (DirectorySql.selectRepo(context.sql, repoId) === undefined)
      throw new HttpError({
        status: 422,
        type: "not-its-repository",
        message: "Only this organization's own repositories can have its key",
      });
}

async function save(
  access: Tenant.ContextAccess,
  body: KeysParse.Saved,
): Promise<AccountKeys.View> {
  const { keys, home, by } = await front(access);
  requireOurs(access.context, body.repoIds);
  return await one(
    access.context,
    await KeysClient.save(keys, home, { ...body, ...by }),
  );
}

async function change(
  access: Tenant.ContextAccess,
  ref: Keys.Ref,
  body: KeysParse.Changed,
): Promise<AccountKeys.View> {
  const { keys, home, by } = await front(access);
  return await one(
    access.context,
    await KeysClient.change(keys, home, ref, { ...body, ...by, admin: true }),
  );
}

async function remove(
  access: Tenant.ContextAccess,
  ref: Keys.Ref,
): Promise<void> {
  const { keys, home, by } = await front(access);
  await KeysClient.remove(keys, home, ref, by);
}

async function give(
  access: Tenant.ContextAccess,
  ref: Keys.Ref,
  agentId: number,
  body: KeysParse.Given,
): Promise<AccountKeys.View> {
  const { keys, home, by } = await front(access);
  return await one(
    access.context,
    await KeysClient.give(keys, home, ref, agentId, {
      ...body,
      ...by,
      admin: true,
    }),
  );
}

async function takeAway(
  access: Tenant.ContextAccess,
  ref: Keys.Ref,
  agentId: number,
): Promise<void> {
  const { keys, home, by } = await front(access);
  await KeysClient.takeAway(keys, home, ref, agentId, by);
}

async function giveRepo(
  access: Tenant.ContextAccess,
  ref: Keys.Ref,
  repoId: number,
  body: Pick<Keys.GiveRepoBody, "until">,
): Promise<AccountKeys.View> {
  const { keys, home, by } = await front(access);
  requireOurs(access.context, [repoId]);
  return await one(
    access.context,
    await KeysClient.giveRepo(keys, home, ref, repoId, { ...body, ...by }),
  );
}

async function takeRepo(
  access: Tenant.ContextAccess,
  ref: Keys.Ref,
  repoId: number,
): Promise<void> {
  const { keys, home, by } = await front(access);
  await KeysClient.takeRepo(keys, home, ref, repoId, by);
}

/** `r12` or `a5`, as the object it names. */
function homeOf(scope: string): Keys.Home {
  const id = Number(scope.slice(1));
  return scope.startsWith("r") ? { repoId: id } : { accountId: id };
}

/** The agent itself, homed here, on its own token; and the one key it has by `name`. */
function itsKey(
  access: Tenant.ContextAccess,
  name: string,
  scope: string | null,
): { readonly agentId: number; readonly key: AccountKeys.OtherKey } {
  const { context } = access;
  const p = TenantAuth.principalOf(access);
  if (
    p.kind !== "agent" ||
    !isOwnAgentToken(p) ||
    p.owner !== context.entity.tenantId
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "An agent passes on a key it was given, on its own token",
    });
  const has = ReachSql.selectKeysNamed(
    context.sql,
    p.id,
    name,
    Date.now(),
  ).filter((k) => scope === null || k.scope === scope);
  const [key, ...more] = has;
  if (key === undefined)
    throw new HttpError({
      status: 404,
      type: "no-such-key",
      message: "You have no key called " + name,
    });
  if (more.length > 0)
    throw new HttpError({
      status: 409,
      type: "several-keys",
      message:
        "You have " +
        String(has.length) +
        " keys called " +
        name +
        ": say which with `of`, one of " +
        has.map((k) => k.scope).join(", "),
    });
  return { agentId: p.id, key };
}

/** An agent lets one below it use a key it has: the keys object says whether it may. */
async function pass(
  access: Tenant.ContextAccess,
  name: string,
  agentId: number,
  body: {
    readonly scope: string | null;
    readonly ownerId: number;
    readonly until: number | null;
  },
): Promise<void> {
  const { context } = access;
  const mine = itsKey(access, name, body.scope);
  await KeysClient.pass(
    await keysFor(context, mine.agentId),
    homeOf(mine.key.scope),
    mine.key,
    agentId,
    {
      ownerId: body.ownerId,
      passerOwnerId: context.entity.tenantId,
      until: body.until,
      actor: Audit.actorOf(access.opened),
    },
  );
}

async function takeBack(
  access: Tenant.ContextAccess,
  name: string,
  agentId: number,
  scope: string | null,
): Promise<void> {
  const { context } = access;
  const mine = itsKey(access, name, scope);
  await KeysClient.takeBack(
    await keysFor(context, mine.agentId),
    homeOf(mine.key.scope),
    mine.key,
    agentId,
    { actor: Audit.actorOf(access.opened) },
  );
}

export {
  change,
  give,
  giveRepo,
  list,
  names,
  namesOf,
  pass,
  remove,
  save,
  takeAway,
  takeBack,
  takeRepo,
  used,
  view,
};

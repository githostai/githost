// What an agent may do with a repository's keys now, for the keys Domain's one question on every use
// (keys/keys-ops.ts). Two halves, each from the rows of whoever keeps them:
//
// - its home (its owner's Tenant): it and every agent above it have a live grant that names the
//   repository. A lead cut off stops those below it here at once, while its revocation is still working
//   its way down to them. A stop is the agent's own: those under a stopped one carry on;
// - the repository's payer's Tenant: it and everyone above it still has a role there. A public
//   repository's openness isn't one.
//
// No seal is read, so nothing here can tell a seal older than a grant: what counts is the grant now.
import { failureLine } from "@githost/lib/failure-line";
import {
  type DirectoryRepo,
  isAgentId,
  type Named,
  namedByIdsWithRepos,
} from "@githost/directory/read";
import type { Principal } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import * as Keys from "../../keys/keys.ts";
import * as KeysClient from "../../keys/keys-client.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as KeyGivenActor from "../key-given/key-given-actor.ts";
import * as TenantAuth from "../tenant-auth.ts";
import * as TenantClient from "../tenant-client.ts";
import { KEY_ACCOUNTS, KEY_REPOS } from "../tenant-routes.ts";
import { contract } from "../tenant-parse.ts";
import * as ViewsOps from "../views/views-ops.ts";
import type * as Tenant from "../tenant.ts";
import * as ReachSql from "./reach-sql.ts";
import type * as Reach from "./reach.ts";

/** `GET /reach/key-grant`, at the agent's home: its half, and the chain the other half needs. */
function keyGrant(context: Tenant.Context, accountId: number): Reach.KeyGrant {
  // A deleted organization's agents use nobody's key from the moment it's marked, whether or not their stop has
  // reached them (githost/githost#362). Once it's restored, the mark refuses them nothing: what they have then is
  // their standing's to say, below.
  if (context.entity.deletion !== undefined)
    return { may: false, why: "agent" };
  const chain = DirectorySql.selectChain(context.sql, accountId);
  if (
    DirectorySql.selectAccount(context.sql, accountId)?.kind !== "Bot" ||
    // Every agent was made by someone, so one with no chain kept is one we can't judge.
    chain === null ||
    chain.length === 0
  )
    return { may: false, why: "agent" };
  // Each has to be live; its role on the repository is the other half's (keyStanding).
  for (const id of chain.filter(isAgentId))
    if (ReachSql.selectStanding(context.sql, id)?.state !== "live")
      return { may: false, why: "agent" };
  const own = ReachSql.selectStanding(context.sql, accountId);
  if (own?.state !== "live") return { may: false, why: "agent" };
  if (own.stopped !== null) return { may: false, why: "stopped" };
  return { may: true, chain, endedAt: own.endedAt };
}

/** Most repositories answered for one agent: past it the answer says there are more. */
const MAX_AGENT_KEYS = 100;

/** `PUT /reach/agent-keys/:accountId`, at the agent's home: it's about to be given a key of a repository. */
function noteAgentKeys(
  context: Tenant.Context,
  accountId: number,
  repoId: number,
): void {
  if (DirectorySql.selectAccount(context.sql, accountId)?.kind !== "Bot")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such agent here",
    });
  ReachSql.insertAgentKeys(context.sql, accountId, repoId);
}

/** `GET /reach/agent-keys/:accountId`, at the agent's home: where it may have a key. */
function agentKeys(
  context: Tenant.Context,
  accountId: number,
): Reach.AgentKeys {
  const repoIds = ReachSql.selectAgentKeys(
    context.sql,
    accountId,
    0,
    MAX_AGENT_KEYS + 1,
  );
  return {
    repoIds: repoIds.slice(0, MAX_AGENT_KEYS),
    more: repoIds.length > MAX_AGENT_KEYS,
    accountIds: ReachSql.selectAgentKeyAccounts(
      context.sql,
      accountId,
      MAX_AGENT_KEYS,
    ),
    below: ReachSql.hasAgentKeysBelow(context.sql, accountId),
  };
}

/**
 * `GET /reach/agent-keys/:accountId/uses?after=`, at the agent's home: what it has, asked of each
 * repository on the list as it stands now (at most KEY_REPOS), and on the first page each person or organization whose
 * key it was given by name (KEY_ACCOUNTS; `moreAccounts` when there are others). For those who may read the agent's pages,
 * on their full credential: it names keys of repositories a narrower one may not cover. One that can't be
 * asked fails the page, so nobody starts an agent from a list that left a key out.
 */
async function agentKeyUses(
  access: Tenant.ContextAccess,
  accountId: number,
  after: number,
): Promise<Reach.AgentKeyUses> {
  const { context } = access;
  const { sql, env } = context;
  const chain = ViewsOps.requireAgentReader(access, accountId);
  const reader = TenantAuth.principalOf(access);
  TenantAuth.requireFullCredential(reader);
  const listed = ReachSql.selectAgentKeys(sql, accountId, after, KEY_REPOS + 1);
  const asked = listed.slice(0, KEY_REPOS);
  const whoseKeys =
    after > 0
      ? []
      : ReachSql.selectAgentKeyAccounts(sql, accountId, KEY_ACCOUNTS + 1);
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "keys", for: reader.id },
    rid: crypto.randomUUID(),
  });
  const keys = { KeysDomain: env.KeysDomain, token };
  const [given, byName, toRepos] = await Promise.all([
    Promise.all(
      asked.map(async (repoId) => ({
        repoId,
        keys: await KeysClient.givenTo(keys, { repoId }, accountId),
      })),
    ),
    Promise.all(
      whoseKeys.slice(0, KEY_ACCOUNTS).map(async (whose) => ({
        whose,
        keys: await KeysClient.givenTo(keys, { accountId: whose }, accountId),
      })),
    ),
    after > 0 || context.entity.kind === "User"
      ? null
      : KeysClient.givenRepos(keys, {
          accountId: context.entity.tenantId,
        }).catch((error: unknown) => {
          // Null says they weren't asked, and the page then says it has any its organization gave a repository.
          // The keys it was given by name still stand.
          console.error(
            failureLine("reach: an organization's keys weren't asked", error),
          );
          return null;
        }),
  ]);
  const writes =
    toRepos === null
      ? []
      : ReachSql.rankedRepos(
          sql,
          accountId,
          chain,
          ReachSql.lowestRank([reader.id, ...reader.chain], {
            public: true,
            direct: true,
          }),
          [...new Set(toRepos.given.map((g) => g.repoId))],
          0,
          null,
          Keys.MAX_GIVEN_REPOS,
        ).filter((r) => r.rank >= ReachSql.rankOf("write"));

  // The repositories, the accounts and who gave each key: one batch.
  const named = await namedByIdsWithRepos(
    context.directory,
    [
      ...given.flatMap(({ keys }) => keys.map((k) => k.givenBy)),
      ...byName.flatMap(({ whose, keys }) =>
        keys.length === 0 ? [] : [whose, ...keys.map((k) => k.givenBy)],
      ),
      ...(writes.length === 0 ? [] : [context.entity.tenantId]),
    ],
    given.flatMap(({ repoId, keys }) => (keys.length === 0 ? [] : [repoId])),
  );
  // As its home has it now: what it had when it was revoked isn't its again.
  const endedAt = ReachSql.selectStanding(sql, accountId)?.endedAt ?? null;
  const hasNow = (all: readonly Keys.Given[]): Reach.AgentKey[] =>
    all
      .filter((k) => endedAt === null || k.givenAt > endedAt)
      .map((k) => ({ ...k, givenByLogin: loginOf(named, k.givenBy) }));
  const repos = given.flatMap(({ repoId, keys }) => {
    const has = hasNow(keys);
    if (has.length === 0) return [];
    return [
      {
        repoId,
        fullName: fullNameOf(named.repos.get(repoId)),
        mayTakeAway: mayManage(context, reader, repoId),
        hasRole: hasRole(context, [accountId, ...chain], repoId),
        keys: has,
      },
    ];
  });
  const inPerson = !isAgentId(reader.id);
  const owns = inPerson && TenantAuth.isOwner(access, reader);
  const accounts = byName.flatMap(({ whose, keys }) => {
    const has = hasNow(keys);
    if (has.length === 0) return [];
    const account = named.accounts.get(whose);
    return [
      {
        accountId: whose,
        login: account?.login ?? null,
        type:
          account?.type === "Organization"
            ? ("Organization" as const)
            : ("User" as const),
        // Their own keys' front settles it, in person (account-keys-ops.ts).
        mayTakeAway:
          whose === context.entity.tenantId
            ? owns
            : inPerson && whose === reader.id,
        keys: has,
      },
    ];
  });
  const ours = loginOf(named, context.entity.tenantId);
  const through =
    toRepos === null
      ? null
      : throughOf(
          // One it was given by name it has everywhere, there too.
          {
            ...toRepos,
            given: toRepos.given.filter(
              (g) =>
                !accounts.some(
                  (a) =>
                    a.accountId === context.entity.tenantId &&
                    a.keys.some((k) => k.number === g.number),
                ),
            ),
          },
          new Map(
            writes.flatMap(({ repoId }) => {
              const repo = DirectorySql.selectRepo(sql, repoId);
              return repo === undefined || ours === null
                ? []
                : [[repoId, ours + "/" + repo.name] as const];
            }),
          ),
          owns,
        );
  return {
    accounts,
    moreAccounts: whoseKeys.length > KEY_ACCOUNTS,
    through,
    repos,
    next: listed.length > asked.length ? (asked.at(-1) ?? null) : null,
  };
}

/** What `toRepos` gave the repositories in `names`, a key at a time. */
function throughOf(
  toRepos: Keys.GivenRepos,
  names: ReadonlyMap<number, string>,
  mayTakeAway: boolean,
): Reach.AgentKeysThrough {
  const keys = new Map<
    number,
    {
      readonly number: number;
      readonly name: string;
      readonly at: { fullName: string; until: number | null }[];
    }
  >();
  for (const { repoId, number, name, until } of toRepos.given) {
    const fullName = names.get(repoId);
    if (fullName === undefined) continue;
    const key = keys.get(number) ?? { number, name, at: [] };
    keys.set(number, key);
    key.at.push({ fullName, until });
  }
  return { keys: [...keys.values()], more: toRepos.more, mayTakeAway };
}

/** `keysBy`'s place: past a repository (`7`), or within one, past one of its uses (`7:2.0`). */
const KEYS_BY_AFTER = /^(\d{1,16})(?::(\d{1,16}\.-?\d{1,16}))?$/;

/**
 * `GET /reach/keys-by/:accountId?after=`, at an organization's: what somebody saved and gave in its repositories,
 * for an owner about to remove them. The audit log says where they ever did (at most KEY_REPOS a page), and each
 * repository's keys object what still stands. One that can't be asked fails the page rather than be left out.
 */
async function keysBy(
  access: Tenant.ContextAccess,
  accountId: number,
  after: string | null,
): Promise<Reach.KeysBy> {
  const { context } = access;
  const { sql, env } = context;
  const reader = TenantAuth.requireOwner(access, "read");
  TenantAuth.requireFullCredential(reader);
  const at = KEYS_BY_AFTER.exec(after ?? "0");
  if (at === null) return contract("after must be a page's next");
  const [, from = "0", within = null] = at;
  const listed = ReachSql.selectKeyReposBy(
    sql,
    accountId,
    // Within one: that one again, from its next use.
    Number(from) - (within === null ? 0 : 1),
    KEY_REPOS + 1,
  );
  const asked = listed.slice(0, KEY_REPOS);
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "keys", for: reader.id },
    rid: crypto.randomUUID(),
  });
  // One that has moved to another owner is theirs to look over.
  const ours = asked.filter(
    (repoId) => DirectorySql.selectRepo(sql, repoId) !== undefined,
  );
  const answers = await Promise.all(
    ours.map(async (repoId) => ({
      repoId,
      by: await KeysClient.by(
        { KeysDomain: env.KeysDomain, token },
        { repoId },
        accountId,
        repoId === Number(from) ? within : null,
      ),
    })),
  );
  // One with more uses than a page ends it there, and the next page goes on from its next use.
  const cut = answers.findIndex(({ by }) => by.next !== null);
  const shown = cut === -1 ? answers : answers.slice(0, cut + 1);
  const named = await namedByIdsWithRepos(
    context.directory,
    shown.flatMap(({ by }) =>
      by.uses.flatMap((u) => (typeof u.user === "number" ? [u.user] : [])),
    ),
    shown.flatMap(({ repoId, by }) =>
      by.saved.length + by.uses.length === 0 ? [] : [repoId],
    ),
  );
  const last = shown.at(-1);
  const past = asked.at(-1);
  return {
    repos: shown.flatMap(({ repoId, by }) =>
      by.saved.length + by.uses.length === 0
        ? []
        : [
            {
              repoId,
              fullName: fullNameOf(named.repos.get(repoId)),
              saved: by.saved,
              uses: by.uses.map((u) => ({
                ...u,
                userLogin:
                  typeof u.user === "number" ? loginOf(named, u.user) : null,
              })),
            },
          ],
    ),
    next:
      last !== undefined && last.by.next !== null
        ? String(last.repoId) + ":" + last.by.next
        : past !== undefined && listed.length > asked.length
          ? String(past)
          : null,
  };
}

/** A person's login, or an agent's `owner/name`; null for one the directory doesn't have now. */
function loginOf(named: Named, id: number): string | null {
  return isAgentId(id)
    ? (named.agents.get(id)?.login ?? null)
    : (named.accounts.get(id)?.login ?? null);
}

/** `rhea/ledger`, as a page names a repository. */
const fullNameOf = (repo: DirectoryRepo | undefined): string | null =>
  repo === undefined ? null : repo.owner + "/" + repo.name;

/** Whether `reader`'s role lets them manage the repository's secrets; null: not ours to say. */
function mayManage(
  context: Tenant.Context,
  reader: Principal,
  repoId: number,
): boolean | null {
  if (DirectorySql.selectRepo(context.sql, repoId) === undefined) return null;
  return (
    roleRank(context, [reader.id, ...reader.chain], repoId) >=
    ReachSql.rankOf("write")
  );
}

/** Whether an agent and all above it (`accounts`) have a role in a repository, as keyStanding judges it; null for another owner's. */
function hasRole(
  context: Tenant.Context,
  accounts: readonly number[],
  repoId: number,
): boolean | null {
  if (DirectorySql.selectRepo(context.sql, repoId) === undefined) return null;
  return roleRank(context, accounts, repoId) > 0;
}

/** As an agent's own requests are judged (ReachSql.lowestRank): its own rows, at most its person's role. */
const roleRank = (
  context: Tenant.Context,
  accounts: readonly number[],
  repoId: number,
): number =>
  ReachSql.chainRankOn(context.sql, repoId, accounts, {
    public: false,
    direct: true,
  });

async function homeKeyGrant(
  context: Tenant.Context,
  q: Pick<Reach.KeyQuery, "accountId" | "homeId">,
): Promise<Reach.KeyGrant> {
  if (q.homeId === context.entity.tenantId)
    return keyGrant(context, q.accountId);
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "authorize", for: q.accountId },
    rid: crypto.randomUUID(),
  });
  try {
    return await TenantClient.keyGrant(
      { TenantDomain: context.env.TenantDomain, token },
      { tenantId: q.homeId },
      q,
    );
  } catch (error) {
    if (error instanceof HttpError && error.status === 404)
      return { may: false, why: "agent" };
    throw error;
  }
}

/**
 * `GET /reach/account-key-standing`, at the Tenant of the person or organization whose keys they are (1 when the
 * agent's home is another). `own`: a key given to the agent by name is its to use, while it answers to this person, or
 * is this organization's. `there`: one given to the repository it works in is, while that's still the organization's
 * and the agent may write there, whoever's agent it is.
 */
async function accountKeyStanding(
  context: Tenant.Context,
  q: Reach.AccountKeyQuery,
): Promise<Keys.Stands> {
  const held = await homeKeyGrant(context, q);
  if (!held.may) return held;
  const { sql, entity } = context;
  const { tenantId } = entity;
  // Read after the call: the mark, and the roles below, as they are now.
  if (entity.deletion !== undefined) return { may: false, why: "repository" };
  const { repoId } = q;
  const rank =
    repoId === null || DirectorySql.selectRepo(sql, repoId) === undefined
      ? 0
      : ReachSql.chainRankOn(sql, repoId, [q.accountId, ...held.chain], {
          public: false,
          direct: true,
        });
  return {
    ...held,
    own:
      entity.kind === "User"
        ? held.chain.includes(tenantId)
        : q.homeId === tenantId,
    there: entity.kind === "Organization" && rank >= ReachSql.rankOf("write"),
  };
}

/**
 * `POST /reach/account-keys-admit`, at the agents' home: whether each may act, and the account noted for those. Whose
 * each is comes first: anybody may type an agent's name, so an account that neither owns it nor is above it leaves
 * nothing here, and isn't told whether the agent is stopped.
 */
function admitAccountKeys(
  context: Tenant.Context,
  { accountId, agentIds }: Reach.AccountKeysAdmit,
): readonly Reach.AccountKeysAdmitted[] {
  return agentIds.map((agentId) => {
    // One of another home has no standing here, so it's refused; an account's row alone names an agent.
    const { sql, entity } = context;
    if (DirectorySql.selectAccount(sql, agentId)?.ownerId !== entity.tenantId)
      return { agentId, grant: { may: false, why: "agent" } };
    if (
      accountId !== entity.tenantId &&
      DirectorySql.selectChain(sql, agentId)?.includes(accountId) !== true
    )
      return { agentId, grant: { may: false, why: "not-theirs" } };
    const grant = keyGrant(context, agentId);
    if (grant.may)
      ReachSql.insertAgentKeyAccount(context.sql, agentId, accountId);
    return { agentId, grant };
  });
}

/**
 * `PUT /reach/agent-key-names`, at the agents' home: how each key stands now, for a page to name (0038). An agent
 * hears of one that's newly its own, or that it asked for (key-given-actor.ts).
 */
function nameAgentKeys(
  context: Tenant.Context,
  { scope, keys }: Reach.AgentKeyNames,
): void {
  const { sql, storage } = context;
  const now = Date.now();
  storage.transactionSync(() => {
    const given: KeyGivenActor.Given[] = [];
    for (const key of keys) {
      const { agentId, name, until, asked } = key;
      if (DirectorySql.selectAccount(sql, agentId)?.kind !== "Bot") continue;
      if (
        name !== null &&
        (until === null || until > now) &&
        (asked || !ReachSql.hasAgentKey(sql, scope, key, now))
      )
        given.push({
          agentId,
          key: scope + "." + String(key.number),
          name,
          asked,
        });
      ReachSql.putAgentKeyName(sql, scope, key);
    }
    KeyGivenActor.queue(sql, given);
  });
}

/** `GET /reach/key-standing`, at the repository's payer's: both halves (1 when its home is another). */
async function keyStanding(
  context: Tenant.Context,
  q: Reach.KeyQuery,
): Promise<Reach.KeyStanding> {
  // Nor does anybody use a key kept in one of its repositories.
  if (context.entity.deletion !== undefined)
    return { may: false, why: "repository" };
  const held = await homeKeyGrant(context, q);
  if (!held.may) return held;
  return roleRank(context, [q.accountId, ...held.chain], q.repoId) > 0
    ? { may: true, endedAt: held.endedAt, chain: held.chain }
    : { may: false, why: "repository" };
}

/**
 * `GET /reach/key-saver`, at an agent's home: whether `above` is above the agent now, so may change a key it
 * saved (keys-ops.ts change). In its chain as the home keeps it (account/chain, from auth's tree; never a
 * caller's word), or a person who owns this home: its person, or an owner of its organization. An agent never
 * counts as an owner. No for an account that isn't an agent homed here, and for one with no chain kept. And
 * whether the agent has retired, when those who may change its key give it too (requireGiver). No calls.
 */
function keySaver(
  context: Tenant.Context,
  q: Reach.KeySaverQuery,
): Reach.KeySaverAnswer {
  const { sql, entity } = context;
  const agent = DirectorySql.selectAccount(sql, q.accountId);
  if (agent?.kind !== "Bot" || agent.ownerId !== entity.tenantId)
    return { above: false, retired: false };
  const retired = DirectorySql.selectRetiredAt(sql, q.accountId) !== null;
  if ((DirectorySql.selectChain(sql, q.accountId) ?? []).includes(q.above))
    return { above: true, retired };
  if (isAgentId(q.above)) return { above: false, retired };
  return {
    retired,
    above:
      entity.kind === "User"
        ? q.above === entity.tenantId
        : ReachSql.selectMember(sql, q.above)?.role === "owner",
  };
}

export {
  accountKeyStanding,
  admitAccountKeys,
  nameAgentKeys,
  agentKeyUses,
  keysBy,
  agentKeys,
  keyGrant,
  keySaver,
  keyStanding,
  noteAgentKeys,
};

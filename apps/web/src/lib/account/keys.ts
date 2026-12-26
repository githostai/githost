// The keys a person or an organization keeps for their agents (Settings › Keys, githost/githost#757), on their
// Tenant, with the viewer's seal: the list, one key, and what people do with them. The Tenant decides who may: the
// person themself, or an owner in person. Nothing here ever holds a key but the body of the call that saves it.
//
// Bounds, in subrequests: accountKeys 3 (the keys, then the names and the repositories the viewer may open);
// accountKey 4 (the key, then the same, and who is at work); accountKeyUses 2 (the record, the names); saveAccountKey 1, and 1 before it
// for the agents' owners; giveToAgent 2 (the agent by login, the write); giveToRepository 2 (the repository by name, the
// write); every other change 1; keyChoices 2 for an organization (its agents, its repositories), 1 for a person;
// claudeKept 2 (auth's claim, the secrets).
import * as AgentsClient from "@githost/auth/agents-client";
import {
  agentsByLogins,
  isAgentId,
  namedByIds,
  repoByName,
  type Named,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type * as KeyPlace from "@githost/lib/key-place";
import type * as Keys from "@githost/repo/keys";
import * as ReadsClient from "@githost/repo/reads";
import * as Tenant from "@githost/repo/tenant";
import { orgSettingsPath, repoSettingsPath } from "../format";
import { KEEPING_SHOWN, personsUse } from "../keys-held";
import type {
  AccountKey,
  AccountKeyRow,
  KeyAct,
  KeyHolder,
  KeyLastUse,
  KeyRepository,
  KeysElsewhere,
  OtherKey,
  UsedIn,
} from "../keys-held";
import { atWork } from "./at-work";
import { agentGone, type AskedKey, type KeyAsk } from "../keys-asked";
import type { KeyUses } from "../repo/keys";
import {
  listSecrets,
  pagePath,
  readableIds,
  repoChoices,
} from "../secrets/secrets";
import type { Services } from "../services/request";
import { keysPath, type KeysPlace } from "./keys-place";
import { claudeKeyPath } from "../ways";

export { keysPath, type KeysPlace };

type Client = typeof Tenant.accountKeys;
type View = Awaited<ReturnType<Client["view"]>>;
type Row = Awaited<ReturnType<Client["list"]>>["keys"][number];
type User = View["users"][number];
type Repository = View["repositories"][number];

async function onTenant<T>(
  s: Services,
  p: KeysPlace,
  what: string,
  f: (
    access: Parameters<Client["list"]>[0],
    ref: Parameters<Client["list"]>[1],
  ) => Promise<T>,
): Promise<T> {
  const { TenantDomain } = await s.env();
  return s.withSeal((on) => {
    s.budget.spend(what);
    return f({ TenantDomain, token: on ?? undefined }, { tenantId: p.id });
  });
}

/** What the answers' ids are called, to this reader. */
interface Names {
  readonly login: (id: number) => string | undefined;
  /** An agent that's retired, or that the directory has no more. */
  readonly gone: (agentId: number) => boolean;
  readonly kind: (id: number) => "person" | "organization";
  /** Undefined for one that's gone, or that the reader can't open. */
  readonly repo: (id: number) => string | undefined;
}

async function named(
  s: Services,
  ids: readonly number[],
  repoIds: readonly number[],
): Promise<Names> {
  const people = async (): Promise<Named> => {
    if (ids.length > 0) s.budget.spend("directory names by id");
    return namedByIds(await s.directory(), ids);
  };
  const repos = [...new Set(repoIds)].slice(0, ReadsClient.MAX_READABLE);
  const [n, read] = await Promise.all([
    people(),
    repos.length === 0 ? undefined : readableIds(s, repos),
  ]);
  const byId = new Map(
    read?.found.map(({ repo }) => [
      repo.repoId,
      `${repo.ownerLogin}/${repo.name}`,
    ]),
  );
  return {
    login: (id) =>
      isAgentId(id) ? n.agents.get(id)?.login : n.accounts.get(id)?.login,
    gone: (id) => agentGone(n.agents.get(id)),
    kind: (id) =>
      n.accounts.get(id)?.type === "Organization" ? "organization" : "person",
    repo: (id) => byId.get(id),
  };
}

/** `r12` or `a5`, as the two ids it can be. */
const scopeId = (scope: string): number => Number(scope.slice(1));
const isRepo = (scope: string): boolean => scope.startsWith("r");

const idsOf = (k: Pick<View | Row, "users" | "repositories" | "lastUse">) => [
  ...k.users.flatMap((u) => [
    u.agentId,
    u.fromId ?? u.givenBy,
    ...u.instead.filter((o) => !isRepo(o.scope)).map((o) => scopeId(o.scope)),
  ]),
  ...k.repositories.map((r) => r.givenBy),
  ...(k.lastUse === null ? [] : [k.lastUse.agentId]),
];

/** Where it was used first, so those are named before the rest should there be more than one answer names. */
const repoIdsOf = (
  k: Pick<View | Row, "users" | "repositories" | "lastUse">,
) => [
  ...k.repositories.map((r) => r.repoId),
  ...(k.lastUse === null || k.lastUse.repoId === null
    ? []
    : [k.lastUse.repoId]),
  ...k.users.flatMap((u) => [
    ...u.usedIn.map((x) => x.repoId),
    ...u.instead.filter((o) => isRepo(o.scope)).map((o) => scopeId(o.scope)),
  ]),
];

function inOf(n: Names, repoId: number | null): UsedIn {
  if (repoId === null) return { kind: "none" };
  const name = n.repo(repoId);
  return name === undefined ? { kind: "hidden" } : { kind: "repository", name };
}

function otherOf(
  n: Names,
  o: Row["users"][number]["instead"][number],
): OtherKey {
  const id = scopeId(o.scope);
  if (isRepo(o.scope)) {
    const name = n.repo(id);
    return {
      level: "repository",
      of: name,
      href:
        name === undefined
          ? undefined
          : `${repoSettingsPath(name, "keys")}/${String(o.number)}`,
    };
  }
  const level = n.kind(id);
  const login = n.login(id);
  return {
    level,
    of: login,
    href:
      login === undefined || level === "person"
        ? undefined
        : `${orgSettingsPath(login)}/keys/${String(o.number)}`,
  };
}

/** Where it used the key, latest first. A use in no repository is known only while it's the key's last. */
function usedOf(
  n: Names,
  u: User,
  last: Keys.LastUse | null,
): KeyHolder["used"] {
  const places = u.usedIn.map((x) => ({ at: x.at, in: inOf(n, x.repoId) }));
  if (last?.agentId === u.agentId && last.repoId === null)
    return [{ at: last.at, in: { kind: "none" } }, ...places];
  return places.length === 0 && u.lastUsedAt !== null
    ? [{ at: u.lastUsedAt, in: { kind: "none" } }]
    : places;
}

/** `passed`: who has it from this agent, and from those in turn. */
const holderOf = (
  s: Services,
  n: Names,
  u: User,
  last: Keys.LastUse | null,
  passed: readonly User[],
  busy: ReadonlySet<number>,
): KeyHolder => ({
  agentId: u.agentId,
  login: n.login(u.agentId),
  from: n.login(u.fromId ?? u.givenBy),
  fromViewer: u.fromId === null && u.givenBy === s.viewerId,
  until: u.until,
  mayPassOn: u.mayPassOn,
  stopped: u.stopped === true,
  givenAt: u.givenAt,
  atWork: busy.has(u.agentId),
  runsOn: undefined,
  used: usedOf(n, u, last),
  there: u.there,
  passedTo: passed.map((x) => ({
    agentId: x.agentId,
    login: n.login(x.agentId),
    fromId: x.fromId,
    from: x.fromId === null ? undefined : n.login(x.fromId),
    until: x.until,
    passedOn: passed.some((y) => y.fromId === x.agentId),
    mayPassOn: x.mayPassOn,
    stopped: x.stopped === true,
    givenAt: x.givenAt,
    atWork: busy.has(x.agentId),
    used: usedOf(n, x, last),
  })),
  instead: u.instead.map((o) => otherOf(n, o)),
});

const repositoryOf = (s: Services, n: Names, r: Repository): KeyRepository => ({
  repoId: r.repoId,
  name: n.repo(r.repoId),
  from: n.login(r.givenBy),
  fromViewer: r.givenBy === s.viewerId,
  until: r.until,
  ours: r.ours,
  agents: r.agents,
});

const lastOf = (n: Names, last: Keys.LastUse | null): KeyLastUse | null =>
  last === null
    ? null
    : { at: last.at, by: n.login(last.agentId), in: inOf(n, last.repoId) };

/** One the reader can't open, or that the names ran out for, is counted among the rest. */
function elsewhereOf(
  n: Names,
  { repositories, more }: Awaited<ReturnType<Client["list"]>>["keeping"],
): KeysElsewhere {
  const known = repositories.flatMap(({ repoId, keys }) => {
    const name = n.repo(repoId);
    return name === undefined ? [] : [{ name, keys }];
  });
  return {
    repositories: known,
    more: more === null ? null : more + repositories.length - known.length,
  };
}

/** Every key kept here, by name, with the first few that have each, and which repositories keep keys of their own. */
export async function accountKeys(
  s: Services,
  p: KeysPlace,
): Promise<{
  readonly canSave: boolean;
  readonly keys: readonly AccountKeyRow[];
  readonly elsewhere: KeysElsewhere;
}> {
  const a = await onTenant(s, p, "tenant account keys", (on, ref) =>
    Tenant.accountKeys.list(on, ref),
  );
  // The first with keys of their own go before the keys' own repositories, and the rest after them: one answer names
  // only so many, and a list that names none would read as if there were none.
  const keeping = a.keeping.repositories.map((r) => r.repoId);
  const n = await named(s, a.keys.flatMap(idsOf), [
    ...keeping.slice(0, KEEPING_SHOWN),
    ...a.keys.flatMap(repoIdsOf),
    ...keeping.slice(KEEPING_SHOWN),
  ]);
  const now = Date.now();
  return {
    canSave: a.canSave,
    elsewhere: elsewhereOf(n, a.keeping),
    keys: a.keys.map((k) => {
      const live = k.users.filter((u) => u.until === null || u.until > now);
      const open = k.repositories.filter((r) => r.ours && r.agents !== 0);
      return {
        number: k.number,
        name: k.name,
        about: k.about,
        hosts: k.where.hosts,
        lastUsed: lastOf(n, k.lastUse),
        agents: k.users.map((u) => holderOf(s, n, u, k.lastUse, [], new Set())),
        repositories: k.repositories.map((r) => repositoryOf(s, n, r)),
        moreAgents: Math.max(0, k.userCount - k.endedCount - live.length),
        moreRepositories: Math.max(0, k.openCount - open.length),
      };
    }),
  };
}

/** The number of the key called `name`; undefined when there's none. */
export async function accountKeyNumbered(
  s: Services,
  p: KeysPlace,
  name: string,
): Promise<number | undefined> {
  const a = await onTenant(s, p, "tenant account keys", (on, ref) =>
    Tenant.accountKeys.list(on, ref),
  );
  return a.keys.find((k) => k.name === name.toUpperCase())?.number;
}

/** Those who have it from `agentId`, by however many steps. */
function passedBy(users: readonly User[], agentId: number): User[] {
  const found = new Map<number, User>();
  const from = [agentId];
  for (let i = 0; i < from.length; i += 1)
    for (const u of users)
      if (
        u.fromId === from[i] &&
        u.agentId !== agentId &&
        !found.has(u.agentId)
      ) {
        found.set(u.agentId, u);
        from.push(u.agentId);
      }
  return [...found.values()];
}

/** One key and everyone who has it; undefined when there's none by that number (any more). */
export async function accountKey(
  s: Services,
  p: KeysPlace,
  number: number,
): Promise<AccountKey | undefined> {
  const k = await onTenant(s, p, "tenant account key", (on, ref) =>
    Tenant.accountKeys.view(on, ref, number),
  ).catch((e: unknown) => {
    if (e instanceof HttpError && e.status === 404) return undefined;
    throw e;
  });
  if (k === undefined) return undefined;
  const { taken } = k;
  const [n, busy] = await Promise.all([
    named(
      s,
      [
        ...idsOf(k),
        k.savedBy,
        k.changedBy,
        ...(taken === null || taken.by === null ? [] : [taken.by]),
        ...(taken?.who.kind === "agent" ? [taken.who.id] : []),
        ...(taken?.all?.agents ?? []),
      ],
      [...repoIdsOf(k), ...(taken?.all?.repositories ?? [])],
    ),
    atWork(
      s,
      p.id,
      k.users.map((u) => u.agentId),
    ),
  ]);
  const act = (by: number, at: number): KeyAct => ({
    by: n.login(by),
    byViewer: by === s.viewerId,
    at,
  });
  return {
    number: k.number,
    version: k.version,
    name: k.name,
    about: k.about,
    hosts: k.where.hosts,
    where: k.where,
    saved: act(k.savedBy, k.savedAt),
    changed: act(k.changedBy, k.changedAt),
    // Under whoever passed it on, not beside them: it goes when theirs does.
    agents: k.users
      .filter((u) => u.fromId === null)
      .map((u) =>
        holderOf(s, n, u, k.lastUse, passedBy(k.users, u.agentId), busy),
      ),
    repositories: k.repositories.map((r) => repositoryOf(s, n, r)),
    lastUsed: lastOf(n, k.lastUse),
    taken:
      taken === null
        ? null
        : {
            who: taken.who.kind,
            agent:
              taken.who.kind === "agent"
                ? { id: taken.who.id, login: n.login(taken.who.id) }
                : null,
            by: taken.by === null ? undefined : n.login(taken.by),
            byViewer: taken.by === s.viewerId,
            at: taken.at,
            transferred: false,
            all:
              taken.all === undefined
                ? null
                : {
                    agents: taken.all.agents.map((id) => n.login(id)),
                    repositories: taken.all.repositories.map((id) =>
                      n.repo(id),
                    ),
                  },
          },
    restored: k.restored,
  };
}

/** Who used key `number`, when and where, an hour to a row. */
export async function accountKeyUses(
  s: Services,
  p: KeysPlace,
  number: number,
  after: string | null,
): Promise<KeyUses> {
  const a = await onTenant(s, p, "tenant account key uses", (on, ref) =>
    Tenant.accountKeys.used(on, ref, number, after),
  );
  const n = await named(
    s,
    a.uses.map((u) => u.by.id),
    a.uses.flatMap((u) => u.in),
  );
  return {
    uses: a.uses.map((u) => ({
      by: { kind: "agent", login: n.login(u.by.id) },
      run: null,
      in: u.in.map((id) => inOf(n, id)),
      hour: u.hour,
      host: u.host,
      call: u.call,
      sent: u.sent,
      refused: u.refused,
      lastAt: u.lastAt,
      why: u.why,
    })),
    after: a.after,
  };
}

type Ask = Awaited<ReturnType<Client["asks"]>>["asks"][number];

const askOf = (n: Names, x: Ask): KeyAsk => ({
  id: x.id,
  agent: n.login(x.agentId),
  gone: n.gone(x.agentId),
  name: x.name,
  place: x.place,
  why: x.why,
  askedAt: x.askedAt,
  in: inOf(n, x.workRepoId),
  usual: x.usual,
  usualHosts: x.usualHosts,
});
const workOf = (x: Ask): number[] =>
  x.workRepoId === null ? [] : [x.workRepoId];

/** The asks waiting here, latest first. */
export async function accountAsks(
  s: Services,
  p: KeysPlace,
): Promise<readonly KeyAsk[]> {
  const { asks } = await onTenant(s, p, "tenant account key asks", (on, ref) =>
    Tenant.accountKeys.asks(on, ref),
  );
  const n = await named(
    s,
    asks.map((x) => x.agentId),
    asks.flatMap(workOf),
  );
  return asks.map((x) => askOf(n, x)).toSorted((x, y) => y.askedAt - x.askedAt);
}

/** One ask, waiting or over; undefined for one that isn't kept (any more). */
export async function accountAsked(
  s: Services,
  p: KeysPlace,
  id: number,
): Promise<AskedKey | undefined> {
  const a = await onTenant(s, p, "tenant account key ask", (on, ref) =>
    Tenant.accountKeys.askAnswer(on, ref, id),
  ).catch((e: unknown) => {
    if (e instanceof HttpError && e.status === 404) return undefined;
    throw e;
  });
  if (a === undefined) return undefined;
  const { ask, over, key } = a;
  const by = over?.by ?? null;
  const n = await named(
    s,
    [ask.agentId, ...(by === null ? [] : [by])],
    workOf(ask),
  );
  const has =
    key === null
      ? undefined
      : (personsUse(key.users, ask.agentId) ??
        key.users.find((u) => u.agentId === ask.agentId));
  return {
    ask: askOf(n, ask),
    over:
      over === null
        ? null
        : {
            at: over.at,
            by: by === null ? undefined : n.login(by),
            byViewer: by !== null && by === s.viewerId,
            unanswered: by === null || by === ask.agentId,
            given: over.given,
            because: over.because,
          },
    key:
      key === null
        ? null
        : {
            number: key.number,
            hosts: key.where.hosts,
            has:
              has === undefined
                ? undefined
                : { there: has.there, mayPassOn: has.mayPassOn },
          },
  };
}

/** Give the agent what it asked for, saving the key first where `value` says it. */
export async function answerAccountAsk(
  s: Services,
  p: KeysPlace,
  id: number,
  body: {
    readonly value: string | null;
    readonly where: KeyPlace.Place | null;
    readonly until: number | null;
    readonly mayPassOn: boolean;
    readonly sure?: boolean;
  },
): Promise<void> {
  await onTenant(s, p, "tenant answer key ask", (on, ref) =>
    Tenant.accountKeys.answer(on, ref, id, body),
  );
}

/** Say no, and why when there's a reason. */
export const declineAccountAsk = (
  s: Services,
  p: KeysPlace,
  id: number,
  because: string | null,
): Promise<void> =>
  gone(
    onTenant(s, p, "tenant decline key ask", (on, ref) =>
      Tenant.accountKeys.decline(on, ref, id, { because }),
    ),
  );

/** Who a key can be given to: at most a page of each, by name. */
export interface KeyChoices {
  readonly agents: readonly { readonly id: number; readonly name: string }[];
  readonly moreAgents: boolean;
  /** An organization's; null for a person's key. */
  readonly repositories:
    | readonly { readonly id: number; readonly name: string }[]
    | null;
}

const CHOICES = 100;

/** The repositories a key can be given to: an organization's; null for a person's key. */
export const repositoryChoices = async (
  s: Services,
  p: KeysPlace,
): Promise<KeyChoices["repositories"]> =>
  p.kind === "organization"
    ? repoChoices(s, { kind: "organization", id: p.id, login: p.login })
    : null;

export async function keyChoices(
  s: Services,
  p: KeysPlace,
): Promise<KeyChoices> {
  const { AccountDomain } = await s.env();
  const [page, repositories] = await Promise.all([
    s.withSeal((on) => {
      s.budget.spend("auth agents");
      return AgentsClient.listAgents(
        { AccountDomain, token: on ?? undefined },
        { accountId: p.id },
        { after: null, limit: CHOICES, creator: null },
      );
    }),
    repositoryChoices(s, p),
  ]);
  return {
    agents: page.agents
      .filter((a) => !a.key.revoked)
      .map((a) => ({ id: a.key.accountId, name: a.key.login })),
    moreAgents: page.next !== null,
    repositories,
  };
}

/** An agent a key is given to, and whose it is: only its owner's keys are for it, which the write checks. */
export interface KeyAgent {
  readonly id: number;
  readonly ownerId: number;
}

/** The agent called `login` (1 call), or a refusal that names it. */
export async function agentNamed(
  s: Services,
  login: string,
): Promise<KeyAgent> {
  s.budget.spend("directory agent by login");
  const agent = (await agentsByLogins(await s.directory(), [login])).get(
    login.toLowerCase(),
  );
  if (agent === undefined)
    throw new HttpError({
      status: 422,
      type: "no-agent",
      message: `There's no agent called ${login}`,
    });
  return { id: agent.id, ownerId: agent.ownerId };
}

/** Save a key and give it in the same write, all or none. The key's number. */
export async function saveAccountKey(
  s: Services,
  p: KeysPlace,
  body: {
    readonly name: string;
    readonly about: string;
    readonly value: string;
    readonly where: KeyPlace.Place;
    readonly agents: readonly KeyAgent[];
    readonly repoIds: readonly number[];
    readonly until: number | null;
    readonly mayPassOn: boolean;
  },
): Promise<number> {
  const { agents, until, mayPassOn, ...rest } = body;
  const saved = await onTenant(s, p, "tenant save account key", (on, ref) =>
    Tenant.accountKeys.save(on, ref, {
      ...rest,
      agents: agents.map(({ id, ownerId }) => ({
        agentId: id,
        ownerId,
        until,
        mayPassOn,
      })),
      reposUntil: until,
    }),
  );
  return saved.number;
}

export async function changeAccountKey(
  s: Services,
  p: KeysPlace,
  number: number,
  body: {
    readonly version: number;
    readonly about?: string;
    readonly value?: string;
    readonly where?: KeyPlace.Place;
  },
): Promise<void> {
  await onTenant(s, p, "tenant change account key", (on, ref) =>
    Tenant.accountKeys.change(on, ref, number, body),
  );
}

/** Let the agent `login` use it. Its id. */
export async function giveToAgent(
  s: Services,
  p: KeysPlace,
  number: number,
  login: string,
  until: number | null,
  mayPassOn: boolean,
): Promise<number> {
  const agent = await agentNamed(s, login);
  await onTenant(s, p, "tenant give account key", (on, ref) =>
    Tenant.accountKeys.give(on, ref, number, agent.id, {
      ownerId: agent.ownerId,
      until,
      mayPassOn,
    }),
  );
  return agent.id;
}

/**
 * Let any agent that may write in `name` use it there. The repository's id. One that isn't this owner's is answered as
 * one that isn't there, so whoever asks never learns that somebody else has a repository of that name.
 */
export async function giveToRepository(
  s: Services,
  p: KeysPlace,
  number: number,
  name: string,
  until: number | null,
): Promise<number> {
  if (p.kind === "user")
    throw new HttpError({
      status: 422,
      type: "agents-only",
      message: "A person's key is given to agents, not to repositories",
    });
  const none = new HttpError({
    status: 422,
    type: "no-agent",
    message: `${p.login} has no repository called ${name}`,
  });
  s.budget.spend("directory repo by name");
  const [owner = "", repo = ""] = name.split("/");
  const found = await repoByName(await s.directory(), owner, repo);
  if (found === undefined) throw none;
  try {
    await onTenant(s, p, "tenant give account key", (on, ref) =>
      Tenant.accountKeys.giveRepo(on, ref, number, found.id, { until }),
    );
  } catch (e) {
    throw e instanceof HttpError && e.type === "not-its-repository" ? none : e;
  }
  return found.id;
}

/** `f`, where a 404 is what was asked for already done. */
async function gone(f: Promise<void>): Promise<void> {
  try {
    await f;
  } catch (e) {
    if (!(e instanceof HttpError) || e.status !== 404) throw e;
  }
}

export const removeAccountKey = (
  s: Services,
  p: KeysPlace,
  number: number,
): Promise<void> =>
  gone(
    onTenant(s, p, "tenant remove account key", (on, ref) =>
      Tenant.accountKeys.remove(on, ref, number),
    ),
  );

export const takeFromAgent = (
  s: Services,
  p: KeysPlace,
  number: number,
  agentId: number,
): Promise<void> =>
  gone(
    onTenant(s, p, "tenant take account key", (on, ref) =>
      Tenant.accountKeys.takeAway(on, ref, number, agentId),
    ),
  );

/** From every agent and repository that has it by then, in one write. */
export const takeFromEveryone = (
  s: Services,
  p: KeysPlace,
  number: number,
): Promise<void> =>
  onTenant(s, p, "tenant take account key uses", (on, ref) =>
    Tenant.accountKeys.takeUses(on, ref, [{ number, user: "everyone" }]),
  );

export const takeFromRepository = (
  s: Services,
  p: KeysPlace,
  number: number,
  repoId: number,
): Promise<void> =>
  gone(
    onTenant(s, p, "tenant take account key", (on, ref) =>
      Tenant.accountKeys.takeRepo(on, ref, number, repoId),
    ),
  );

const PLAN = "CLAUDE_CODE_OAUTH_TOKEN";
const API_KEY = "ANTHROPIC_API_KEY";

/** What agents run on when they run on githost, kept as this account's Codespaces secrets: ClaudeKept's props. */
export async function claudeKept(s: Services, p: KeysPlace, admin: boolean) {
  const place = { level: p, kind: "codespaces", mayChange: true } as const;
  const secrets = await listSecrets(s, place);
  const kept = [PLAN, API_KEY].flatMap((name) => {
    const x = secrets.find((v) => v.name === name);
    if (x === undefined) return [];
    const agents =
      p.kind === "organization"
        ? `${p.login}'s agents`
        : x.agents === "selected"
          ? x.selectedAgents === 0
            ? "None of your agents"
            : x.selectedAgents === 1
              ? "One of your agents"
              : "Some of your agents"
          : "All your agents";
    const where = x.forNoRepo
      ? ", in no repository"
      : x.visibility === "selected"
        ? ", in the repositories chosen"
        : x.visibility === "private"
          ? ", in private repositories"
          : "";
    return [
      {
        kind: name === PLAN ? ("plan" as const) : ("api-key" as const),
        setAt: x.updatedAt,
        who: agents + where,
        runs: x.mayRunAgents,
        href: pagePath(place, { edit: name }),
      },
    ];
  });
  const has = new Set(kept.map((k) => k.kind));
  return {
    kept,
    add: [
      ...(admin && p.kind === "user" && !has.has("plan")
        ? [
            {
              kind: "plan" as const,
              href: `${pagePath(place, "new")}?name=${PLAN}`,
            },
          ]
        : []),
      ...(has.has("api-key")
        ? []
        : [
            {
              kind: "api-key" as const,
              href: claudeKeyPath({
                login: p.login,
                org: p.kind === "organization",
              }),
            },
          ]),
    ],
  };
}

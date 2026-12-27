// Agents as the agents settings pages read and write them, a person's or an organization's, on
// auth's agents client with the viewer's seal: the owner's list (its Account's GET /agents, by
// name), and creating, revoking and restoring one. Creating names the repositories it works in, and leads
// to saying what it should do. Restoring mints the agent's token by design, so the page shows it once, in
// the POST's response, never in a URL, where histories and logs would keep it. The rows are
// lib/agents.ts's OwnedAgent.
//
// Bounds, in subrequests: listOwned 1 (the owner's Account), and with `stats` 1 more (the owner's
// Tenant's GET /feed/agents for the page's ids); rolesEverywhere 1 (the owner's Tenant); agentsAction 1 to create (1 more to find the repositories named, 1 with a model or effort chosen), 2 to
// revoke or restore (the owner's Account resolves the name, then the agent's own Account acts); newAgentSecrets 2.

import * as AgentsClient from "@githost/auth/agents-client";
import type * as Agents from "@githost/auth/agents";
import type * as Credential from "@githost/auth/credential";
import { reposByNames } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as SessionClient from "@githost/auth/session-client";
import * as Tenant from "@githost/repo/tenant";
import type { OwnedAgent } from "../agents";
import type { Role } from "@githost/lib/agent-roles";
import { addRole, listed, nowHas, type AddRole } from "./may-do";
import { formText } from "../form";
import { sessionsPath } from "../format";
import { nameTyped } from "./find-agents";
import { onTenant } from "./on-tenant";
import { agentNamed } from "./sessions";
import {
  MOST_NAMED,
  MOST_OWNERS,
  ownersOf,
  NO_REPOSITORY,
  repoParts,
  typedRepos,
  notGivenWords,
  whyNotGiven,
  type NotGiven,
  type NamedRepo,
} from "../new-agent";
import { GOAL_SENTENCE_MAX } from "./goal-row";
import { secretChoices, type SecretChoices } from "../secrets/secrets";
import { postedRunsOn } from "../runs-on";
import type { Services } from "../services/request";

/** Whose agents: the account's id (the viewer's, or an org's) and its login. */
export interface AgentsOwner {
  readonly id: number;
  readonly login: string;
}

/** A page of an owner's agents, by name: the next page's key, and how many there are. */
export interface AgentsPage {
  readonly items: readonly OwnedAgent[];
  readonly next: string | null;
  /** How many the list has: of the state asked for, or with the name looked for; null where the search didn't answer. */
  readonly total: number | null;
  /** How many of the owner's can work, and how many are revoked, where a state was asked for. */
  readonly counts?: Agents.Page["counts"];
  /** Finding a name, how many of the owner's were looked through, where that isn't all of them. */
  readonly within: number | null;
}

/** Which of an owner's agents: a page of those that can work or of the revoked, or those with `name` in theirs. */
export type AgentsAsked =
  | { readonly state?: "active" | "revoked" | undefined }
  | { readonly name: string };

/** How many agents a page lists. */
export const AGENTS_PAGE = 50;

/** A restored agent's new token, to show once: whose, its secret, and what it is. */
export interface ShownToken {
  readonly agent: string;
  readonly secret: string;
  readonly view: Credential.View;
}

const accountAccess = async (s: Services, on: string | null) => ({
  AccountDomain: (await s.env()).AccountDomain,
  token: on ?? undefined,
});

function owned(
  a: Agents.Listed,
  owner: string,
  stats: Tenant.Feed.AgentStats | undefined,
): OwnedAgent {
  return {
    login: a.key.login,
    // The display name, when it's more than the name itself.
    name:
      a.displayName !== "" && a.displayName !== a.key.name
        ? a.displayName
        : null,
    owner,
    createdAt: a.createdAt,
    revoked: a.key.revoked,
    // Its home's count and latest acts, where the owner's Tenant answered (its owners only).
    reposCount: stats?.repos ?? null,
    roles: stats?.roles ?? null,
    pushedAt: stats?.lastPushAt ?? null,
    activeAt: stats?.lastAt ?? null,
  };
}

/** Whether an account has any agent yet, revoked ones included. One call. */
export const anyAgents = (s: Services, owner: AgentsOwner): Promise<boolean> =>
  s.withSeal(async (on) => {
    s.budget.spend("auth agents");
    const page = await AgentsClient.listAgents(
      await accountAccess(s, on),
      { accountId: owner.id },
      { after: null, limit: 1, creator: null },
    );
    return page.agents.length > 0;
  });

/** What a page of them was asked for: `?name=` finds one, and `?state=revoked` lists the revoked; those that can work first. */
export function agentsAsked(q: URLSearchParams): {
  readonly asked: AgentsAsked;
  /** The same, for links that stay on it. */
  readonly kept: Record<string, string>;
} {
  const name = (q.get("name") ?? "").trim().slice(0, 200);
  if (name !== "") return { asked: { name }, kept: { name } };
  // A link to restore one opens the list it's in.
  return q.get("state") === "revoked" || q.get("confirm") === "restore"
    ? { asked: { state: "revoked" }, kept: { state: "revoked" } }
    : { asked: { state: "active" }, kept: {} };
}

/**
 * A page of the owner's agents, by name, after `after`; with `stats`, each one's repositories and
 * latest acts from the owner's Tenant (null where it refuses the viewer: an org's member).
 */
export async function listOwned(
  s: Services,
  owner: AgentsOwner,
  after: string | null,
  opts: { readonly stats: boolean } = { stats: false },
  asked: AgentsAsked = {},
): Promise<AgentsPage> {
  const page = await s.withSeal(
    async (
      on,
    ): Promise<
      Pick<Agents.Page, "agents" | "next" | "counts"> &
        Pick<AgentsPage, "total" | "within">
    > => {
      if ("name" in asked) {
        // As every box that finds an agent reads it: "box trial 9" is box-trial-9.
        const typed = nameTyped(asked.name);
        const part = typed === undefined ? null : nameOf(typed, owner);
        if (part === null || part === "")
          return { agents: [], next: null, total: 0, within: null };
        s.budget.spend("auth agents named");
        const named = await AgentsClient.listNamed(
          await accountAccess(s, on),
          { accountId: owner.id },
          { part, limit: AGENTS_PAGE },
        ).catch((e: unknown) => {
          if (e instanceof HttpError && e.status === 404) return null;
          throw e;
        });
        return named === null
          ? { agents: [], next: null, total: null, within: null }
          : { ...named, next: null };
      }
      s.budget.spend("auth agents");
      const listed = await AgentsClient.listAgents(
        await accountAccess(s, on),
        { accountId: owner.id },
        {
          after,
          limit: AGENTS_PAGE,
          creator: null,
          state: asked.state ?? null,
        },
      );
      return { ...listed, within: null };
    },
  );
  const ids = page.agents.map((a) => a.key.accountId);
  const stats =
    !opts.stats || ids.length === 0
      ? null
      : await s
          .withSeal(async (on) => {
            s.budget.spend("tenant feed agents");
            return Tenant.feedAgents(
              {
                TenantDomain: (await s.env()).TenantDomain,
                token: on ?? undefined,
              },
              { tenantId: owner.id },
              ids,
            );
          })
          .catch((e: unknown) => {
            if (
              e instanceof HttpError &&
              (e.status === 403 || e.status === 404)
            )
              // Outside the owner's Tenant (its members and owners read them).
              return null;
            throw e;
          });
  const byId = new Map((stats?.agents ?? []).map((x) => [x.agentId, x]));
  return {
    items: page.agents.map((a) =>
      owned(a, owner.login, byId.get(a.key.accountId)),
    ),
    next: page.next,
    total: page.total,
    counts: page.counts,
    within: page.within,
  };
}

/** Those of an owner's agents with a role on every repository of its own, the highest first, and how many there are. */
export interface Everywhere {
  readonly shown: readonly { readonly login: string; readonly role: Role }[];
  readonly total: number;
}

/** How many the line above the list names. */
const EVERYWHERE_NAMED = 5;

/** Whoever may do the most, over all the owner's agents that can work; null where its Tenant didn't say. */
export async function rolesEverywhere(
  s: Services,
  owner: AgentsOwner,
): Promise<Everywhere | null> {
  const found = await onTenant(s, "tenant reach everywhere", (t) =>
    Tenant.getEverywhere(
      t,
      { tenantId: owner.id },
      { after: null, limit: EVERYWHERE_NAMED, working: true },
    ),
  );
  return found === null
    ? null
    : {
        shown: found.agents.flatMap(({ login, role }) =>
          login === null ? [] : [{ login, role }],
        ),
        total: found.total,
      };
}

/** The agent `name` (its part after `owner/`) of the owner, as auth resolves it. */
async function agentKey(
  s: Services,
  owner: AgentsOwner,
  name: string,
): Promise<Agents.Key> {
  return s.withSeal(async (on) => {
    s.budget.spend("auth resolve agent");
    return AgentsClient.resolveAgent(
      await accountAccess(s, on),
      { accountId: owner.id },
      name,
    );
  });
}

/**
 * An agent's name within `owner`: `owner/name`'s second part, or the whole when it has none; null
 * when it names another owner (a crafted post must not act on the viewer's own agent of that name).
 */
function nameOf(login: string, owner: AgentsOwner): string | null {
  const slash = login.indexOf("/");
  if (slash < 0) return login;
  return login.slice(0, slash).toLowerCase() === owner.login.toLowerCase()
    ? login.slice(slash + 1)
    : null;
}

/** What a refused form was sent with, shown again. */
export interface SentAgent {
  readonly login: string;
  readonly name: string;
  readonly repos: readonly NamedRepo[];
  /** Its role in each of them; undefined where none the form offers was sent. */
  readonly role: AddRole | undefined;
  readonly runsOn: {
    readonly model: string;
    readonly effort: string;
    readonly modelName: string;
  };
  readonly secrets: readonly string[];
  /** The computer it was made to start on, by id, which its start form then has chosen. */
  readonly on: string | null;
  /** What it was made to be asked first, which its start form then has, to change and send. */
  readonly ask: string | null;
}

/** A goal's sentence, and what another agent last said about it. */
const ASK_MAX = GOAL_SENTENCE_MAX + 1_000;

/** What a link or a form says a new agent is to be asked; null for nothing. Never sent by itself. */
export function askTyped(typed: string | null): string | null {
  const words = (typed ?? "").trim().slice(0, ASK_MAX);
  return words === "" ? null : words;
}

/** Why a new agent wasn't made: `why` for the form, unless it's beside the repositories it's about. */
export interface RefusedAgent {
  readonly formError: string;
  /** What `formError` is under: the agent named, where only its repositories are in the way. */
  readonly title: string;
  readonly sent: SentAgent;
}

const NOT_SAVED = "Couldn't save.";

/** What naming repositories for a made agent did: ids not given after all, and each name refused. */
export interface Named {
  readonly notGiven: readonly number[];
  readonly refused: readonly (NamedRepo & { readonly key: NotGiven | null })[];
}

/**
 * `role` on `repos` (names typed, with the ids sent for them) given to made agent `accountId`, one request per owner
 * (auth's POST /repositories), so at most MOST_NAMED. One owner's refusal changes nothing for that owner and
 * says which and why; the others go on. `org` is the organization whose agent it is, null for a person's.
 */
export async function nameForAgent(
  s: Services,
  accountId: number,
  repos: readonly { readonly name: string; readonly id: number }[],
  org: string | null,
  role: Role,
): Promise<Named> {
  const notGiven: number[] = [];
  const refused: (NamedRepo & { readonly key: NotGiven | null })[] = [];
  for (const owner of ownersOf(repos.map((r) => r.name))) {
    const theirs = repos.filter(
      (r) => repoParts(r.name)?.owner.toLowerCase() === owner.toLowerCase(),
    );
    try {
      const n = await s.withSeal(async (on) => {
        s.budget.spend("auth give repositories");
        return AgentsClient.giveRepositories(
          await accountAccess(s, on),
          { accountId },
          { role, repos: theirs.map((r) => r.id) },
        );
      });
      notGiven.push(
        ...(n.notGiven === "all" ? theirs.map((r) => r.id) : n.notGiven),
      );
    } catch (e) {
      if (!(e instanceof HttpError) || e.status >= 500) throw e;
      const names = theirs.map((r) => r.name);
      refused.push(
        ...(e.type === "repositories-not-given"
          ? whyNotGiven(
              names,
              theirs.map((r) => r.id),
              e.errors ?? [],
              org,
            )
          : names.map((typed) => ({
              typed,
              key: "refused" as const,
              why: `${e.message}.`,
            }))),
      );
    }
  }
  return { notGiven, refused };
}

/** The ids of the repositories typed, in order: NO_REPOSITORY where no repository has the name. */
export async function idsOf(
  s: Services,
  typed: readonly string[],
): Promise<number[]> {
  const asked = typed.flatMap((name) => repoParts(name) ?? []);
  if (asked.length === 0) return typed.map(() => NO_REPOSITORY);
  s.budget.spend("directory repos by name");
  const found = (await reposByNames(await s.directory(), asked)).values();
  return typed.map((name) =>
    repoParts(name) === null
      ? NO_REPOSITORY
      : (found.next().value?.id ?? NO_REPOSITORY),
  );
}

/**
 * The secrets the new agent form offers a person (githost#159). null where they couldn't be read: an agent
 * can be made without choosing any, so the form still shows.
 */
export function newAgentSecrets(
  s: Services,
  owner: AgentsOwner,
): Promise<SecretChoices | null> {
  return secretChoices(s, {
    kind: "user",
    id: owner.id,
    login: owner.login,
  }).catch((e: unknown) => {
    if (e instanceof HttpError) return null;
    throw e;
  });
}

/**
 * The agents pages' POST (create, revoke, restore), for /settings/agents and /orgs/:org/agents:
 * where to redirect (303), why the create form was refused, or a restored agent's token to show once. auth decides
 * who may: a refusal other than a bad name comes back as a `failed=` flash; a 5xx throws.
 */
export async function agentsAction(
  s: Services,
  form: FormData,
  at: {
    owner: AgentsOwner;
    org: boolean;
    here: string;
    /** Where in the list they were, for the page they come back to. */
    kept: Record<string, string>;
  },
): Promise<
  | { redirect: string }
  | { refused: RefusedAgent }
  | { shown: ShownToken }
  | null
> {
  const action = formText(form, "action");
  const login = formText(form, "login").trim();
  const texts = (field: string) =>
    form.getAll(field).filter((v) => typeof v === "string");
  const typed = typedRepos(texts("repo"));
  const startOn = formText(form, "on");
  const sent: SentAgent = {
    login,
    name: formText(form, "name").trim(),
    repos: typed.map((name) => ({ typed: name, why: null })),
    role: addRole(formText(form, "gives")),
    runsOn: {
      model: formText(form, "model"),
      effort: formText(form, "effort"),
      modelName: formText(form, "model-name").trim(),
    },
    secrets: texts("secret"),
    on: startOn !== "" ? startOn : null,
    ask: askTyped(formText(form, "ask")),
  };
  const refuse = (formError: string, title = NOT_SAVED) => ({
    refused: { formError, title, sent },
  });
  let ids: readonly number[] = [];
  const flash = (q: Record<string, string>) =>
    `${at.here}?${new URLSearchParams({ ...at.kept, ...q })}`;
  try {
    if (action === "create") {
      if (login === "")
        return refuse("Give the agent a login: letters, digits and hyphens.");
      const runsOn = postedRunsOn(form);
      if (runsOn.wrong !== null) return refuse(`${runsOn.wrong}.`);
      if (typed.length > MOST_NAMED)
        return refuse(
          `Name at most ${String(MOST_NAMED)} repositories here. You can add more once it's made.`,
        );
      const { role } = sent;
      if (typed.length > 0 && role === undefined)
        return refuse("Choose its role there: Write, Triage or Read.");
      ids = await idsOf(s, typed);
      // A making names at most MOST_OWNERS owners' repositories; each owner after them is named once it's made, one
      // request each (auth's POST /repositories), so at most MOST_NAMED more calls. An organization's own come first:
      // its agent is given no others here.
      const owners = ownersOf(typed).toSorted(
        (x, y) =>
          Number(y.toLowerCase() === at.owner.login.toLowerCase()) -
          Number(x.toLowerCase() === at.owner.login.toLowerCase()),
      );
      const ownerAt = (k: number) =>
        owners.findIndex(
          (o) =>
            o.toLowerCase() === repoParts(typed[k] ?? "")?.owner.toLowerCase(),
        );
      const firstIds = ids.filter((_, k) => ownerAt(k) < MOST_OWNERS);
      const made = await s.withSeal(async (on) => {
        s.budget.spend("auth create agent");
        return AgentsClient.createAgentWithoutToken(
          await accountAccess(s, on),
          { accountId: at.owner.id },
          {
            name: login,
            displayName: sent.name !== "" ? sent.name : null,
            budget: null,
            // Its role in each named, as chosen (githost#557). With none named it has no role yet: it's given one by
            // whoever administers a repository, or on its own page.
            given:
              firstIds.length === 0 || role === undefined
                ? null
                : { role, repos: firstIds },
            models: null,
            effort: null,
            mayStart: true,
            secrets: sent.secrets,
          },
        );
      });
      const { model, effort } = runsOn;
      let unset = false;
      if (model !== undefined || effort !== undefined)
        try {
          await s.withSeal(async (on) => {
            s.budget.spend("auth choose model");
            return SessionClient.setSessionModel(
              await accountAccess(s, on),
              { accountId: made.agent.accountId },
              { model, effort },
            );
          });
        } catch (e) {
          // The agent is made: say what's missing where it's started.
          if (!(e instanceof HttpError)) throw e;
          unset = true;
        }
      // The owners after the first ones, named now it's made. One that can't be given changes nothing for its owner,
      // and the step after says which and why, as the form would have.
      const later = typed.flatMap((name, k) =>
        ownerAt(k) >= MOST_OWNERS
          ? [{ name, id: ids[k] ?? NO_REPOSITORY }]
          : [],
      );
      const n =
        role === undefined
          ? { notGiven: [], refused: [] }
          : await nameForAgent(
              s,
              made.agent.accountId,
              later,
              at.org ? at.owner.login : null,
              role,
            );
      const notGiven = [
        ...(made.notGiven === "all" ? firstIds : made.notGiven),
        ...n.notGiven,
      ];
      // A key each, never auth's words: the step after reads them from its address (notGivenWords).
      const refusedLater = n.refused.map((r) => ({
        name: r.typed,
        key: r.key ?? "with-others",
      }));
      // What it wasn't given after all, and what couldn't be named, go with it, for the
      // start form to say before it's given any work.
      const named = (which: readonly number[], key: string) =>
        typed.flatMap((name, k) =>
          which.includes(ids[k] ?? NO_REPOSITORY)
            ? [`&${key}=${encodeURIComponent(name)}`]
            : [],
        );
      return {
        redirect: `${sessionsPath(made.agent.login, {
          start: "1",
          made: unset ? "no-model" : "1",
          // Named for none, it has nowhere to work: said before it's given any (githost#1002).
          ...(typed.length === 0 ? { nowhere: "1" } : {}),
          ...(sent.on !== null ? { on: sent.on } : {}),
          ...(sent.ask !== null ? { ask: sent.ask } : {}),
        })}${[...named(notGiven, "without"), ...refusedLater.map((r) => `&refused=${encodeURIComponent(`${r.name}:${r.key}`)}`)].join("")}`,
      };
    }
    if (action === "revoke" || action === "restore") {
      const name = nameOf(login, at.owner);
      if (name === null)
        return {
          redirect: flash({ failed: `${login} isn't one of these agents.` }),
        };
      const key = await agentKey(s, at.owner, name);
      const ref = { accountId: key.accountId };
      if (action === "revoke") {
        await s.withSeal(async (on) => {
          s.budget.spend("auth revoke agent");
          return AgentsClient.revokeAccount(await accountAccess(s, on), ref);
        });
        return {
          redirect: flash({
            done: `${key.login} is revoked: its tokens and sessions have ended, and it can't get new ones until it's restored. Any secret it was given still works at the secret's own service. If one may have leaked, change it there.`,
          }),
        };
      }
      const back = await s.withSeal(async (on) => {
        s.budget.spend("auth restore agent");
        return AgentsClient.restoreAgent(await accountAccess(s, on), ref);
      });
      if (back.token === null)
        return {
          redirect: flash({
            done: `${back.agent.login} is restored, with no token: ${at.org ? "an owner of " : ""}${at.owner.login} can make it one.`,
          }),
        };
      return {
        shown: {
          agent: back.agent.login,
          secret: back.token.token,
          view: back.token.view,
        },
      };
    }
    return null;
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    if (action === "create" && e.type === "repositories-not-given")
      return {
        refused: {
          formError: `${typed.length === 1 ? "The repository you named" : "One of these repositories"} needs a change.`,
          title: `${login} isn't made yet.`,
          sent: {
            ...sent,
            repos: whyNotGiven(
              typed,
              ids,
              e.errors ?? [],
              at.org ? at.owner.login : null,
            ),
          },
        },
      };
    if (action === "create")
      return refuse(`The agent wasn't created: ${e.message}.`);
    return { redirect: flash({ failed: `That didn't work: ${e.message}.` }) };
  }
}

/** What adding repositories from an agent's page did: the names added, and each refused, with why. */
export interface AddedRepos {
  readonly added: readonly string[];
  /** Given, then not after all: its owner's side changed between the check and the giving. */
  readonly notGiven: readonly string[];
  readonly refused: readonly NamedRepo[];
}

/**
 * Repositories typed in "Add a repository" under What it may do on agent `login` (githost#665): it's given `role` in
 * each, as naming it at New agent does (nameForAgent), and where that lowers it, the agents
 * below it are lowered too. Bounds, in
 * subrequests: the agent's login and the names in the directory (2), then one per owner, at most MOST_NAMED.
 */
export async function addRepositories(
  s: Services,
  login: string,
  typed: readonly string[],
  role: AddRole,
): Promise<AddedRepos> {
  const ids = await idsOf(s, typed);
  return addKnown(
    s,
    login,
    typed.map((name, k) => ({ name, id: ids[k] ?? NO_REPOSITORY })),
    role,
  );
}

/** The same, of repositories whose ids are known. Bounds, in subrequests: 1, and 1 for each owner they have. */
export async function addKnown(
  s: Services,
  login: string,
  repos: readonly { readonly name: string; readonly id: number }[],
  role: AddRole,
): Promise<AddedRepos> {
  const agent = await agentNamed(s, login);
  const org = agent.ownerType === "Organization" ? agent.owner : null;
  const n = await nameForAgent(s, agent.id, repos, org, role);
  const refused = new Set(n.refused.map((r) => r.typed));
  const by = (which: readonly number[]) =>
    repos.filter((r) => which.includes(r.id)).map((r) => r.name);
  const notGiven = by(n.notGiven);
  return {
    added: repos
      .map((r) => r.name)
      .filter((name) => !refused.has(name) && !notGiven.includes(name)),
    notGiven,
    refused: n.refused.map((r) => ({
      typed: r.typed,
      why: r.why ?? notGivenWords("with-others", org),
    })),
  };
}

/** What the page says once nothing was refused: what was added, and where it has no role yet. */
export function addedWords(
  r: AddedRepos,
  short: string,
  role: AddRole,
): string {
  const lost =
    r.notGiven.length === 0
      ? ""
      : ` ${listed(r.notGiven)} changed meanwhile, so it has no role there yet. Whoever administers ${r.notGiven.length === 1 ? "it" : "them"} can add it under Collaborators.`;
  return `${r.added.length > 0 ? `${nowHas(short, role, r.added)}.` : ""}${lost}`.trim();
}

/**
 * How taking a repository away went: done, what was sent isn't a repository's name, or there's none of that name the
 * viewer can take away, which is said alike of one that isn't there and one they can't see.
 */
export type TakenAway = "done" | "not-a-name" | "none";

/**
 * Agent `login`'s role on repository `repo` (`owner/name`) taken away, as removing a collaborator does (the
 * repository's Tenant, DELETE /reach/access): it and every agent below it are refused there from their next request,
 * and each is told why. Who may is the Tenant's to decide; removing a role that's gone already changes nothing. One
 * the viewer can't see is done only where the agent had something there to lose, and is otherwise the Tenant's 404.
 * Bounds, in subrequests: the agent's login (1), the repository's name (1), the removal (1).
 */
export async function takeRepositoryAway(
  s: Services,
  login: string,
  repo: string,
): Promise<TakenAway> {
  const parts = repoParts(repo);
  if (parts === null) return "not-a-name";
  const agent = await agentNamed(s, login);
  s.budget.spend("directory repos by name");
  const [found] = await reposByNames(await s.directory(), [parts]);
  if (found === undefined) return "none";
  const e = await s.env();
  try {
    await s.withSeal((on) => {
      s.budget.spend("tenant delete access");
      return Tenant.deleteAccess(
        { TenantDomain: e.TenantDomain, token: on ?? undefined },
        { tenantId: found.ownerId },
        found.id,
        agent.id,
      );
    });
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) return "none";
    throw err;
  }
  return "done";
}

/** Agent `login`'s home, and the credential to ask it with: its owner's Tenant holds its role on every repository. */
const homeOf = async (
  s: Services,
  login: string,
  on: string | null,
): Promise<{
  readonly tenant: Tenant.DomainAccess;
  readonly home: Tenant.Ref;
  readonly id: number;
}> => {
  const agent = await agentNamed(s, login);
  return {
    tenant: {
      TenantDomain: (await s.env()).TenantDomain,
      token: on ?? undefined,
    },
    home: { tenantId: agent.ownerId },
    id: agent.id,
  };
};

/**
 * Agent `login`'s role on every repository of its owner's, and which agents below it lose what with it
 * (githost#906), for the question before it's taken away. Null for a viewer who may not take it. In subrequests: its login (1), its home (1).
 */
export async function everywhereOf(
  s: Services,
  login: string,
): Promise<Tenant.Reach.LosingAnswer | null> {
  try {
    return await s.withSeal(async (on) => {
      const { tenant, home, id } = await homeOf(s, login, on);
      s.budget.spend("tenant agents losing");
      return await Tenant.getLosing(tenant, home, id, null);
    });
  } catch (e) {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return null;
    throw e;
  }
}

/** That role taken away, and what it gave the agents below. In subrequests: its login (1), its home (1). */
export async function takeEverywhereAway(
  s: Services,
  login: string,
): Promise<void> {
  await s.withSeal(async (on) => {
    const { tenant, home, id } = await homeOf(s, login, on);
    s.budget.spend("tenant delete agent all");
    await Tenant.deleteAgentAll(tenant, home, id);
  });
}

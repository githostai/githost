// Agents as the agents settings pages read and write them, a person's or an organization's, on
// auth's agents client with the viewer's seal: the owner's list (its Account's GET /agents, by
// name), and creating, revoking and restoring one. Creating names the repositories it works in, and leads
// to saying what it should do. Restoring mints the agent's token by design, so the page shows it once, in
// the POST's response, never in a URL, where histories and logs would keep it. The rows are
// lib/agents.ts's OwnedAgent.
//
// Bounds, in subrequests: listOwned 1 (the owner's Account), and with `stats` 1 more (the owner's
// Tenant's GET /feed/agents for the page's ids); agentsAction 1 to create (1 more to find the repositories named, 1 with a model or effort chosen), 2 to
// revoke or restore (the owner's Account resolves the name, then the agent's own Account acts); newAgentSecrets 2.

import * as AgentsClient from "@githost/auth/agents-client";
import type * as Agents from "@githost/auth/agents";
import type * as Credential from "@githost/auth/credential";
import { reposByNames } from "@githost/directory/read";
import { ORDINARY_WORK } from "@githost/lib/grant";
import { HttpError } from "@githost/lib/http-error";
import * as SessionClient from "@githost/auth/session-client";
import * as Tenant from "@githost/repo/tenant";
import type { OwnedAgent } from "../agents";
import { formText } from "../form";
import { sessionsPath } from "../format";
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
  readonly total: number;
}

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
    pushedAt: stats?.lastPushAt ?? null,
    activeAt: stats?.lastAt ?? null,
  };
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
): Promise<AgentsPage> {
  const page = await s.withSeal(async (on) => {
    s.budget.spend("auth agents");
    return AgentsClient.listAgents(
      await accountAccess(s, on),
      { accountId: owner.id },
      { after, limit: AGENTS_PAGE, creator: null },
    );
  });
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
  readonly runsOn: {
    readonly model: string;
    readonly effort: string;
    readonly modelName: string;
  };
  readonly secrets: readonly string[];
}

/** Why a new agent wasn't made: `why` for the form, unless it's beside the repositories it's about. */
export interface RefusedAgent {
  readonly formError: string;
  /** What `formError` is under: the agent named, where only its repositories are in the way. */
  readonly title: string;
  readonly sent: SentAgent;
}

const NOT_SAVED = "Couldn't save.";

/** The ids of the repositories typed, in order: NO_REPOSITORY where no repository has the name. */
/** What naming repositories for a made agent did: ids not given after all or only taken part in, and each name refused. */
export interface Named {
  readonly notGiven: readonly number[];
  readonly takesPart: readonly number[];
  readonly refused: readonly (NamedRepo & { readonly key: NotGiven | null })[];
}

/**
 * `repos` (names typed, with the ids sent for them) named for made agent `accountId`, one request per owner
 * (auth's POST /grant/named), so at most MOST_NAMED. One owner's refusal changes nothing for that owner and
 * says which and why; the others go on. `org` is the organization whose agent it is, null for a person's.
 */
export async function nameForAgent(
  s: Services,
  accountId: number,
  repos: readonly { readonly name: string; readonly id: number }[],
  org: string | null,
): Promise<Named> {
  const notGiven: number[] = [];
  const takesPart: number[] = [];
  const refused: (NamedRepo & { readonly key: NotGiven | null })[] = [];
  for (const owner of ownersOf(repos.map((r) => r.name))) {
    const theirs = repos.filter(
      (r) => repoParts(r.name)?.owner.toLowerCase() === owner.toLowerCase(),
    );
    try {
      const n = await s.withSeal(async (on) => {
        s.budget.spend("auth name repositories");
        return AgentsClient.nameRepositories(
          await accountAccess(s, on),
          { accountId },
          theirs.map((r) => r.id),
        );
      });
      notGiven.push(...n.notGiven);
      takesPart.push(...n.takesPart);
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
  return { notGiven, takesPart, refused };
}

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
  at: { owner: AgentsOwner; org: boolean; here: string },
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
  const sent: SentAgent = {
    login,
    name: formText(form, "name").trim(),
    repos: typed.map((name) => ({ typed: name, why: null })),
    runsOn: {
      model: formText(form, "model"),
      effort: formText(form, "effort"),
      modelName: formText(form, "model-name").trim(),
    },
    secrets: texts("secret"),
  };
  const refuse = (formError: string, title = NOT_SAVED) => ({
    refused: { formError, title, sent },
  });
  let ids: readonly number[] = [];
  const flash = (q: Record<string, string>) =>
    `${at.here}?${new URLSearchParams(q)}`;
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
      ids = await idsOf(s, typed);
      // A making names at most MOST_OWNERS owners' repositories; each owner after them is named once it's made, one
      // request each (auth's POST /grant/named), so at most MOST_NAMED more calls. An organization's own come first:
      // its agent gets them from its grant, never by naming.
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
            // Named one by one, and the ordinary work there (githost#648). With none named it has no
            // ceiling yet: it's set by where it's added.
            grant:
              firstIds.length === 0
                ? null
                : {
                    scopes: ORDINARY_WORK,
                    repos: firstIds,
                    refs: null,
                    paths: null,
                    expiresAt: null,
                    makesRepos: false,
                  },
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
      const n = await nameForAgent(
        s,
        made.agent.accountId,
        later,
        at.org ? at.owner.login : null,
      );
      const notGiven = [...made.notGiven, ...n.notGiven];
      const takesPart = [...made.takesPart, ...n.takesPart];
      // A key each, never auth's words: the step after reads them from its address (notGivenWords).
      const refusedLater = n.refused.map((r) => ({
        name: r.typed,
        key: r.key ?? "with-others",
      }));
      // What it wasn't given after all, what it only takes part in, and what couldn't be named go with it, for the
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
        })}${[...named(notGiven, "without"), ...named(takesPart, "part"), ...refusedLater.map((r) => `&refused=${encodeURIComponent(`${r.name}:${r.key}`)}`)].join("")}`,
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
            done: `${key.login} is revoked: its tokens and sessions have ended, and it can't get new ones until it's restored.`,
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

/** What adding repositories from an agent's page did: the names added, those it only takes part in, and each refused, with why. */
export interface AddedRepos {
  readonly added: readonly string[];
  readonly takesPart: readonly string[];
  /** Given, then not after all: its owner's side changed between the check and the giving. */
  readonly notGiven: readonly string[];
  readonly refused: readonly NamedRepo[];
}

/**
 * Repositories typed in "Add a repository" under What it may do on agent `login` (githost#665): each added to the
 * list its grant keeps it to and given there, as naming it at New agent would have (nameForAgent), leaving the agents
 * below it as they are. Bounds, in subrequests: the agent's login and the names in the directory (2), then one per
 * owner, at most MOST_NAMED.
 */
export async function addRepositories(
  s: Services,
  login: string,
  typed: readonly string[],
): Promise<AddedRepos> {
  const agent = await agentNamed(s, login);
  const org = agent.ownerType === "Organization" ? agent.owner : null;
  const ids = await idsOf(s, typed);
  const n = await nameForAgent(
    s,
    agent.id,
    typed.map((name, k) => ({ name, id: ids[k] ?? NO_REPOSITORY })),
    org,
  );
  const refused = new Set(n.refused.map((r) => r.typed));
  const by = (which: readonly number[]) =>
    typed.filter((_, k) => which.includes(ids[k] ?? NO_REPOSITORY));
  const notGiven = by(n.notGiven);
  return {
    added: typed.filter(
      (name) => !refused.has(name) && !notGiven.includes(name),
    ),
    takesPart: by(n.takesPart),
    notGiven,
    refused: n.refused.map((r) => ({
      typed: r.typed,
      why: r.why ?? notGivenWords("with-others", org),
    })),
  };
}

const listed = (xs: readonly string[]): string =>
  xs.length < 2
    ? xs.join("")
    : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1] ?? ""}`;

/** What the page says once nothing was refused: what was added, and where it only takes part or has no role yet. */
export function addedWords(r: AddedRepos): string {
  const part =
    r.takesPart.length === 0
      ? ""
      : ` In ${listed(r.takesPart)} it can read, open issues and comment, as anyone can. It can't push there.`;
  const lost =
    r.notGiven.length === 0
      ? ""
      : ` ${listed(r.notGiven)} changed meanwhile, so it has no role there yet. Whoever administers ${r.notGiven.length === 1 ? "it" : "them"} can add it under Collaborators.`;
  const added = r.added.filter((x) => !r.takesPart.includes(x));
  return `${added.length > 0 ? `Added ${listed(added)}.` : ""}${part}${lost}`.trim();
}

/** How taking a repository away went: done, or no repository has that name now. */
export type TakenAway = "done" | "not-found";

/**
 * Agent `login`'s role on repository `repo` (`owner/name`) taken away, as removing a collaborator does (the
 * repository's Tenant, DELETE /reach/access): it and every agent below it are refused there from their next request,
 * and each is told why. Who may is the Tenant's to decide; removing a role that's gone already changes nothing.
 * Bounds, in subrequests: the agent's login (1), the repository's name (1), the removal (1).
 */
export async function takeRepositoryAway(
  s: Services,
  login: string,
  repo: string,
): Promise<TakenAway> {
  const parts = repoParts(repo);
  if (parts === null) return "not-found";
  const agent = await agentNamed(s, login);
  s.budget.spend("directory repos by name");
  const [found] = await reposByNames(await s.directory(), [parts]);
  if (found === undefined) return "not-found";
  const e = await s.env();
  await s.withSeal((on) => {
    s.budget.spend("tenant delete access");
    return Tenant.deleteAccess(
      { TenantDomain: e.TenantDomain, token: on ?? undefined },
      { tenantId: found.ownerId },
      found.id,
      agent.id,
    );
  });
  return "done";
}

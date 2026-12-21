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
import {
  MOST_NAMED,
  MOST_OWNERS,
  ownersOf,
  NO_REPOSITORY,
  repoParts,
  typedRepos,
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
async function idsOf(s: Services, typed: readonly string[]): Promise<number[]> {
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
      const notGiven = [...made.notGiven];
      const takesPart = [...made.takesPart];
      const refusedLater: { readonly name: string; readonly key: NotGiven }[] =
        [];
      for (let o = MOST_OWNERS; o < owners.length; o += 1) {
        const ks = typed.flatMap((_, k) => (ownerAt(k) === o ? [k] : []));
        const theirs = ks.map((k) => typed[k] ?? "");
        const theirIds = ks.map((k) => ids[k] ?? NO_REPOSITORY);
        try {
          const n = await s.withSeal(async (on) => {
            s.budget.spend("auth name repositories");
            return AgentsClient.nameRepositories(
              await accountAccess(s, on),
              { accountId: made.agent.accountId },
              theirIds,
            );
          });
          notGiven.push(...n.notGiven);
          takesPart.push(...n.takesPart);
        } catch (e) {
          if (!(e instanceof HttpError) || e.status >= 500) throw e;
          const whys =
            e.type === "repositories-not-given"
              ? whyNotGiven(
                  theirs,
                  theirIds,
                  e.errors ?? [],
                  at.org ? at.owner.login : null,
                )
              : theirs.map((typedName) => ({
                  typed: typedName,
                  key: "refused" as const,
                  why: null,
                }));
          // A key each, never auth's words: the step after reads them from its address (notGivenWords).
          for (const w of whys)
            refusedLater.push({ name: w.typed, key: w.key ?? "with-others" });
        }
      }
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

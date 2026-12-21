// Agents as the agents settings pages read and write them, a person's or an organization's, on
// auth's agents client with the viewer's seal: the owner's list (its Account's GET /agents, by
// name), and creating, revoking and restoring one. Creating and restoring mint the agent's token
// (auth's first or restored token) by design, so the page shows it once, in the POST's response,
// never in a URL, where histories and logs would keep it. The rows are lib/agents.ts's OwnedAgent.
//
// Bounds, in subrequests: listOwned 1 (the owner's Account), and with `stats` 1 more (the owner's
// Tenant's GET /feed/agents for the page's ids); agentsAction 1 to create (2 with a model or effort chosen), 2 to
// revoke or restore (the owner's Account resolves the name, then the agent's own Account acts); newAgentSecrets 2.

import * as AgentsClient from "@githost/auth/agents-client";
import type * as Agents from "@githost/auth/agents";
import type * as Credential from "@githost/auth/credential";
import { HttpError } from "@githost/lib/http-error";
import * as SessionClient from "@githost/auth/session-client";
import * as Tenant from "@githost/repo/tenant";
import type { OwnedAgent } from "../agents";
import { formText } from "../form";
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

/** A token just made for an agent, to show once: whose, its secret, and what it is. */
export interface ShownToken {
  readonly agent: string;
  /** "created" or "restored": what the page says happened. */
  readonly why: "created" | "restored";
  readonly secret: string;
  readonly view: Credential.View;
  /** It was created, but the model and effort chosen with it weren't kept. */
  readonly modelUnset?: boolean;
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
  readonly secrets: readonly string[];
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
 * where to redirect (303), the create form's error to show, or a token to show once. auth decides
 * who may: a refusal other than a bad name comes back as a `failed=` flash; a 5xx throws.
 */
export async function agentsAction(
  s: Services,
  form: FormData,
  at: { owner: AgentsOwner; here: string },
): Promise<
  | { redirect: string }
  | { formError: string; sent: SentAgent }
  | { shown: ShownToken }
  | null
> {
  const action = formText(form, "action");
  const login = formText(form, "login").trim();
  const sent: SentAgent = {
    login,
    name: formText(form, "name").trim(),
    secrets: form.getAll("secret").filter((v) => typeof v === "string"),
  };
  const flash = (q: Record<string, string>) =>
    `${at.here}?${new URLSearchParams(q)}`;
  try {
    if (action === "create") {
      if (login === "")
        return {
          formError: "Give the agent a login: letters, digits and hyphens.",
          sent,
        };
      const runsOn = postedRunsOn(form);
      if (runsOn.wrong !== null) return { formError: `${runsOn.wrong}.`, sent };
      const made = await s.withSeal(async (on) => {
        s.budget.spend("auth create agent");
        return AgentsClient.createAgent(
          await accountAccess(s, on),
          { accountId: at.owner.id },
          {
            name: login,
            displayName: sent.name !== "" ? sent.name : null,
            budget: null,
            grant: null,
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
          // The agent is made and its token is shown only now: say what's missing beside it.
          if (!(e instanceof HttpError)) throw e;
          unset = true;
        }
      return {
        shown: {
          agent: made.agent.login,
          why: "created",
          modelUnset: unset,
          secret: made.token.token,
          view: made.token.view,
        },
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
          why: "restored",
          secret: back.token.token,
          view: back.token.view,
        },
      };
    }
    return null;
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    if (action === "create")
      return { formError: `The agent wasn't created: ${e.message}.`, sent };
    return { redirect: flash({ failed: `That didn't work: ${e.message}.` }) };
  }
}

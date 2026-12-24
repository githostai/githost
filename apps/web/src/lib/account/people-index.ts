// Whose agents the viewer's pages show, and a session as a row shows it; and for a site administrator, "Everyone here"
// (/agents?everyone=1): every agent in the directory by owner/name, and every person by login with how many
// repositories each owns.
//
// Bounds, in subrequests, for everyoneIndex: the directory 1; how the administrator's own agents on the page stand 1,
// where there are any; and their Inbox 1, where one of those asks them something.
import type * as Agents from "@githost/auth/agents";
import {
  accountsPageQuery,
  agentsPageQuery,
  batch,
  isAgentId,
  namedByIds,
  siteAdminsBetweenQuery,
} from "@githost/directory/read";
import * as Tenant from "@githost/repo/tenant";
import type { Compact } from "../sessions";
import type { Services } from "../services/request";
import type { AgentsOwner } from "./agents";
import {
  answeredOf,
  askedBy,
  askedWords,
  NOTHING_ASKED,
  onceAnswered,
} from "./asked-there.ts";
import { onTenant } from "./on-tenant.ts";
import { standsLabel } from "./stands.ts";

/** A compact session as a row shows it: `exhausted` when its budget is spent, `unavailable` where the viewer isn't told why. */
export type ShownCompact = Omit<Compact, "state"> & {
  readonly state: Compact["state"] | "exhausted" | "unavailable";
};

/**
 * Whose people the viewer's /agents shows: their own, or for an agent its
 * person's. Null for a stranger. No call for a person; one directory read for an agent.
 */
export async function viewerOwner(
  s: Services,
  login: string | undefined,
): Promise<AgentsOwner | null> {
  const id = s.viewerId;
  if (id === null || login === undefined) return null;
  if (!isAgentId(id)) return { id, login };
  s.budget.spend("directory names by id");
  const a = (await namedByIds(await s.directory(), [id])).agents.get(id);
  return a === undefined ? null : { id: a.ownerId, login: a.owner };
}

/** An agent's compact session as the row shows it. */
export function compactOf(a: Agents.Listed): ShownCompact {
  const c = a.session;
  const out =
    a.budget !== null &&
    a.budget.exhaustedAt !== null &&
    c.state !== "none" &&
    c.state !== "stopping";
  return {
    // An ended session is no live one: the row shows none.
    state: a.unavailable
      ? "unavailable"
      : out
        ? "exhausted"
        : c.state === "ended"
          ? "none"
          : c.state,
    since: c.since,
    session: c.session,
  };
}

/** How many of each list a page shows. */
const INDEX_PAGE = 50;

/** A key of the list of people: `<accountId>.<login lowered>`, never a comma. */
export const userKey = (k: string): boolean =>
  /^\d{1,16}\.[^,\s]{1,200}$/.test(k);

/** Its login, lowered: where its page starts or ends. */
const loginOfKey = (k: string): string => k.slice(k.indexOf(".") + 1);

/** A key of the list of agents: `<owner login>/<agent name>`, lowered. */
export const agentKey = (k: string): boolean =>
  /^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/.test(k);

export interface EveryAgent {
  /** `owner/name`. */
  readonly login: string;
  readonly revoked: boolean;
  /** How many repositories it reaches, as its home last counted (the directory's copy); undefined until it has. */
  readonly repos: number | undefined;
  /** How it stands, in the words every list has for it: the administrator's own agents only. */
  readonly stands: ReturnType<typeof standsLabel> | null;
}

export interface EveryPerson {
  readonly login: string;
  readonly admin: boolean;
  readonly createdAt: number;
  /** How many repositories they own. */
  readonly repos: number;
}

/** One list's page: its rows, and the next page's key (null: the last). */
interface IndexList<T> {
  readonly rows: readonly T[];
  readonly next: string | null;
}

export interface EveryoneIndex {
  readonly agents: IndexList<EveryAgent>;
  readonly users: IndexList<EveryPerson>;
}

/** How each of the viewer's own agents `ids` stands, as the Agents list says it; none where that can't be read. */
async function ownStanding(
  s: Services,
  owner: number,
  ids: readonly number[],
): Promise<ReadonlyMap<number, EveryAgent["stands"]>> {
  if (ids.length === 0) return new Map();
  const read = await onTenant(s, "tenant agents by id", (a) =>
    Tenant.listingRows(a, { tenantId: owner }, ids, true),
  ).catch(() => null);
  const rows = read?.agents ?? [];
  const asked = askedBy(rows, owner);
  const inbox = await askedWords(s, asked.on, asked.messages).catch(
    () => NOTHING_ASKED,
  );
  const now = Date.now();
  return new Map(
    rows.map((r) => [
      r.accountId,
      standsLabel(
        Tenant.Standing.ofRow(
          answeredOf(r, owner, inbox) ? onceAnswered(r) : r,
          now,
        ),
        owner,
      ),
    ]),
  );
}

/**
 * A site administrator's "Everyone here": every agent after `agentsAfter` (an agentKey), retired ones left out, and
 * every person after `usersAfter`'s, the administrators marked.
 */
export async function everyoneIndex(
  s: Services,
  viewer: number,
  usersAfter: string | null,
  agentsAfter: string | null,
): Promise<EveryoneIndex> {
  const from = usersAfter === null ? "" : loginOfKey(usersAfter);
  s.budget.spend("directory agents, people and administrators");
  // One more than a page says whether there's another; the administrators among them, by login.
  const [agentRows, people, adminRows] = await batch(await s.directory(), [
    agentsPageQuery(agentsAfter ?? "", INDEX_PAGE),
    accountsPageQuery(from, INDEX_PAGE + 1, "User"),
    siteAdminsBetweenQuery(from, null, INDEX_PAGE),
  ] as const);
  const agentsShown = agentRows.slice(0, INDEX_PAGE);
  const lastAgent = agentsShown.at(-1);
  const admins = new Set(adminRows.map((a) => a.id));
  const shown = people.slice(0, INDEX_PAGE);
  const last = shown.at(-1);
  const stands = await ownStanding(
    s,
    viewer,
    agentsShown.flatMap((a) =>
      a.owner_id === viewer && a.revoked !== 1 ? [a.id] : [],
    ),
  );
  return {
    agents: {
      rows: agentsShown.map((a) => ({
        login: `${a.owner}/${a.name}`,
        revoked: a.revoked === 1,
        repos: a.repos ?? undefined,
        stands: stands.get(a.id) ?? null,
      })),
      next:
        agentRows.length > INDEX_PAGE && lastAgent !== undefined
          ? `${lastAgent.owner}/${lastAgent.name}`.toLowerCase()
          : null,
    },
    users: {
      rows: shown.map((a) => ({
        login: a.login,
        admin: admins.has(a.id),
        createdAt: a.created_at,
        repos: a.repos_count,
      })),
      next:
        people.length > INDEX_PAGE && last !== undefined
          ? `${String(last.id)}.${last.login.toLowerCase()}`
          : null,
    },
  };
}

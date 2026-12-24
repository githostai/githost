// Finding an agent by its name (githost#922): the agents whose name has what was typed, over the reader's own and those of every
// organization they're a member of (an agent: its owner's), each as the lists show it. Pages: Search and /agents/find.
//
// Who may be told of which. A name often says what the work is, so part of one finds an agent only for whoever may open its
// owner's list, and that's the owner's Tenant to say (people-box/suggest-people.ts tellable). A whole login, `owner/name`,
// finds the agent for anybody signed in, as opening its address does, and says no more than that it's there.
//
// Every owner is looked through in one read of the directory, so no match is missed. What the agents are doing is asked of
// at most MAX_OWNERS Tenants: the reader's own first, then whose names are nearest to what was typed. An organization past
// those that has a match is named (`also`), with nothing of what was found there: the reader's home Tenant says they're a
// member, and a removal reaches it a moment after it happens. Asked for by name, its own Tenant answers.
//
// Bounds, in subrequests: 9. The reader's organizations (1), or an agent's owner (1); the names (1); the Tenants
// (≤ MAX_OWNERS); who started those that never said anything (1); which of their issues' repositories the reader reads (1);
// and what their words point to (1, readStatusLinks).
import { failureLine } from "@githost/lib/failure-line";
import {
  agentsNamed,
  isAgentId,
  MAX_LOOKUP,
  namedByIds,
  type AgentNamed,
} from "@githost/directory/read";
import type { Listing } from "@githost/repo/tenant";
import * as Tenant from "@githost/repo/tenant";
import { MAX_OWNERS } from "@githost/rest/owners";
import { tellable } from "../people-box/suggest-people";
import type { Services } from "../services/request";
import { readStatusLinks } from "../status-links";
import type { RefsNow } from "../status-refs";
import { onTenant } from "./on-tenant";
import { viewerOwner } from "./people-index";
import { spokeOfListed } from "./spoke";
import { withIssuesRead, type Spoke } from "./spoke-words";
import { goalsRead } from "./tree";

/** The most a page lists. */
export const MOST_FOUND = 50;

/** What was typed, as a name: lower case, `box trial 9` as `box-trial-9`; undefined where no agent could have it in its name. */
export function nameTyped(text: string): string | undefined {
  const typed = text
    .trim()
    .replace(/^@/, "")
    .replace(/\s+/g, "-")
    .toLowerCase();
  return /^(?:[\w.-]+\/)?[\w.-]*$/.test(typed) &&
    typed !== "" &&
    typed.length <= 200
    ? typed
    : undefined;
}

/** One found, and whether the reader may start and fund it. */
export interface FoundAgent {
  readonly agent: Spoke;
  /** How it stands, as every page has it (lib's standing.ts); null where its owner has no row for it, or didn't say. */
  readonly stands: Tenant.Standing.Stands<number> | null;
  readonly owner: string;
  readonly mayAct: boolean;
}

export interface FoundAgents {
  readonly agents: readonly FoundAgent[];
  /** More matched than are listed. */
  readonly more: boolean;
  /** How many matched, of the owners that answered: what the page would list if it had no end. */
  readonly total: number;
  /** Organizations of the reader's with a match that weren't asked about it, by login. */
  readonly also: readonly string[];
  /** Owners that didn't answer: what they have isn't here. */
  readonly unread: readonly string[];
  readonly links: RefsNow;
}

export const NONE_FOUND: FoundAgents = {
  agents: [],
  more: false,
  total: 0,
  also: [],
  unread: [],
  links: new Map(),
};

/** Owners whose lists the reader may open, by id, and whether they own them. */
export async function listsOf(
  s: Services,
  me: string | undefined,
): Promise<ReadonlyMap<number, boolean>> {
  const viewer = s.viewerId;
  if (viewer === null) return new Map();
  if (isAgentId(viewer)) {
    const owner = await viewerOwner(s, me);
    return new Map(owner === null ? [] : [[owner.id, false]]);
  }
  const answer = await onTenant(s, "tenant view sources", (on) =>
    Tenant.viewSources(on, { tenantId: viewer }),
  );
  return new Map([
    [viewer, true],
    // With no role there, a repository's collaborator: an organization's list isn't theirs to open.
    ...(answer?.sources ?? [])
      .filter((x) => x.role !== null)
      .slice(0, MAX_LOOKUP - 1)
      .map((x): [number, boolean] => [x.sourceId, x.role === "owner"]),
  ]);
}

/** One the reader is told only the name of: another's agent, by its whole login. */
const nameAlone = (a: AgentNamed): Spoke => ({
  id: a.id,
  login: a.login,
  said: null,
  withheld: true,
  elsewhere: false,
  madeAt: null,
  creator: null,
  working: false,
  starting: false,
  waiting: false,
  asleep: false,
  asks: null,
  wroteBack: null,
  retired: a.retired,
  trouble: null,
  goal: null,
  withMe: null,
});

/** What agents' owners said of them: whom the reader may be told of, their rows, and the owners that didn't answer. */
interface OwnersSaid {
  readonly told: ReadonlySet<number>;
  readonly rows: ReadonlyMap<number, Listing.Listed>;
  readonly unread: readonly string[];
}

/** Ask each owner's Tenant, at once, about its agents, those of one owner together: a call each. */
export async function askOwners(
  s: Services,
  typed: string,
  theirs: readonly (readonly AgentNamed[])[],
): Promise<OwnersSaid> {
  const unread: string[] = [];
  const rows = new Map<number, Listing.Listed>();
  const told = new Set<number>();
  await Promise.all(
    theirs.map(async (found) => {
      try {
        const answer = await tellable(s, typed, found);
        for (const a of answer.agents) told.add(a.id);
        for (const r of answer.rows) rows.set(r.accountId, r);
      } catch (e) {
        console.error(
          failureLine(`find agents: owner ${String(found[0]?.ownerId)}`, e),
        );
        for (const a of found.slice(0, 1)) unread.push(a.owner);
      }
    }),
  );
  return { told, rows, unread };
}

/** `listed` as the lists show them, from what their owners said (3). */
export async function agentsShown(
  s: Services,
  listed: readonly AgentNamed[],
  { told, rows, unread }: OwnersSaid,
  mine: ReadonlyMap<number, boolean>,
): Promise<Pick<FoundAgents, "agents" | "unread" | "links">> {
  const loginOf = await makersOf(s, listed, rows);
  const spokes = listed.map((a) => {
    const row = rows.get(a.id);
    return row === undefined
      ? // Retired, and it never said anything: its owner has no row for it.
        { ...nameAlone(a), withheld: !told.has(a.id) }
      : spokeOfListed({ login: a.owner, type: a.ownerType }, row, loginOf);
  });
  const agents = withIssuesRead(
    spokes,
    await goalsRead(
      s,
      spokes.flatMap((a) =>
        a.said?.issue == null ? [] : [{ goal: `${a.said.issue.repo}#1` }],
      ),
    ),
  );
  const now = Date.now();
  return {
    agents: listed.flatMap((a, i): FoundAgent[] => {
      const agent = agents[i];
      const row = rows.get(a.id);
      return agent === undefined
        ? []
        : [
            {
              agent,
              stands:
                row === undefined ? null : Tenant.Standing.ofRow(row, now),
              owner: a.owner,
              mayAct: mine.get(a.ownerId) === true && !a.revoked,
            },
          ];
    }),
    unread,
    links: await readStatusLinks(
      s,
      agents.flatMap((a) => (a.said === null ? [] : [a.said])),
    ),
  };
}

/** The agents `text` finds by name, nearest first, for whoever is reading, whose login is `me`. At most `most`. */
export async function findAgents(
  s: Services,
  text: string,
  me: string | undefined,
  most: number = MOST_FOUND,
): Promise<FoundAgents> {
  const typed = nameTyped(text);
  if (typed === undefined) return NONE_FOUND;
  const slash = typed.indexOf("/");
  const part = typed.slice(slash + 1);
  const mine = await listsOf(s, me);
  s.budget.spend("directory agents named");
  const { within, exact } = await agentsNamed(await s.directory(), {
    owners: [...mine.keys()],
    part,
    whole: slash === -1 ? undefined : typed,
    each: most + 1,
  });
  const inList = within.filter(
    (a) => slash === -1 || a.owner.toLowerCase() === typed.slice(0, slash),
  );
  const byOwner = Map.groupBy(inList, (a) => a.ownerId);
  const nearest = [...byOwner.keys()];
  const own = nearest.filter((id) => id === s.viewerId);
  const owners = [...own, ...nearest.filter((id) => !own.includes(id))];
  const asked = owners.slice(0, MAX_OWNERS);
  const said = await askOwners(
    s,
    typed,
    asked.map((id) => byOwner.get(id) ?? []),
  );
  const { told } = said;
  const shown = inList.filter((a) => told.has(a.id));
  // Whole, it's found whoever's it is, and where its owner's list didn't answer.
  const all =
    exact === undefined || shown.some((a) => a.id === exact.id)
      ? shown
      : [exact, ...shown];
  const listed = all.slice(0, most);
  // An owner's whole count only where its list let the reader in, since a number says there's more, too.
  const total = [...byOwner.values()].reduce((n, theirs) => {
    const seen = theirs.filter((a) => told.has(a.id)).length;
    return n + (seen === theirs.length ? (theirs[0]?.ofOwner ?? 0) : seen);
  }, all.length - shown.length);
  return {
    ...(await agentsShown(s, listed, said, mine)),
    more: all.length > most,
    total,
    also: owners
      .slice(MAX_OWNERS)
      .flatMap((id) => (byOwner.get(id) ?? []).slice(0, 1))
      .map((a) => a.owner),
  };
}

/** Who started those that never said anything, which is all their row can say of them: one read, or none. */
async function makersOf(
  s: Services,
  listed: readonly AgentNamed[],
  rows: ReadonlyMap<number, Listing.Listed>,
): Promise<(id: number) => string> {
  const ids = new Set(
    listed.flatMap((a) => {
      const row = rows.get(a.id);
      return row === undefined || row.status !== null || row.creatorId === null
        ? []
        : [row.creatorId];
    }),
  );
  if (ids.size === 0) return () => "";
  s.budget.spend("directory names by id");
  const named = await namedByIds(await s.directory(), [...ids]);
  return (id) =>
    named.agents.get(id)?.login ?? named.accounts.get(id)?.login ?? "";
}

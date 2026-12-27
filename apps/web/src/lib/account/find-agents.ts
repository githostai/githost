// Finding an agent by its name (githost#922), or by what it was asked for (githost#1126): the agents whose name has what was
// typed, and those whose goal has its words, over the reader's own and those of every organization they're a member of (an
// agent: its owner's), each as the lists show it. Pages: Search and /agents/find.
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
// People remember what they asked for, and seldom which agent has it. A goal's words are its owner's Tenant's too, which
// answers with those this reader may read and nothing of the rest. The first MAX_OWNERS of the reader's owners are asked,
// their own first, whatever is typed, and any past those is named (`unasked`). `owner/` and words asks that one alone.
//
// An agent moves on and retires, and people ask weeks later whether they ever asked anybody (githost#1127). So the same call
// answers the goals agents had before, kept apart from those they have: each with what came of it, by the same rule on who
// may read it, and whoever they name comes with the one read of who was answered.
//
// Bounds, in subrequests: 15. The reader's organizations (1), or an agent's owner (1); the names (1); the Tenants of the
// owners a name was found at (≤ MAX_OWNERS); the Tenants asked for goals (≤ MAX_OWNERS), who those owners are where that's needed (1), and who they answered (1); who started those that never said anything (1); which of their issues' repositories the reader reads (1);
// and what their words point to (1, readStatusLinks).
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import {
  agentsNamed,
  isAgentId,
  MAX_LOOKUP,
  namedByIds,
  type Named,
  type AgentNamed,
  type DirectoryAgent,
} from "@githost/directory/read";
import type { Listing } from "@githost/repo/tenant";
import * as Tenant from "@githost/repo/tenant";
import * as Agents from "@githost/rest/agents";
import { MAX_OWNERS } from "@githost/rest/owners";
import { tellable } from "../people-box/suggest-people";
import type { Services } from "../services/request";
import { readStatusLinks } from "../status-links";
import { onTenant } from "./on-tenant";
import { viewerOwner } from "./people-index";
import { spokeOfListed } from "./spoke";
import { withIssuesRead, type Spoke } from "./spoke-words";
import { goalsRead } from "./tree";
import { goalWords, onlyRef, refKey, type RefsNow } from "../status-refs";

/** The most a page lists. */
export const MOST_FOUND = 50;
/** The most earlier jobs a page lists. */
const MOST_EARLIER = 30;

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

/** What an agent was asked for, as whoever answers for it reads it. */
export interface AskedFor {
  /** The goal's words, or the title of the issue it is, where the reader may read that. */
  readonly words: string;
  /** The issue the goal is, where it's one the reader may open. */
  readonly issue: { readonly repo: string; readonly number: number } | null;
  /** The reader set it. */
  readonly yours: boolean;
  /** Somebody called it done, or its agent says it is. */
  readonly done: "done" | "says_done" | null;
  readonly at: number;
}

/** A goal an agent had before the one it has, as whoever answers for the agent now reads it. */
export interface FoundJob {
  /** The agent that had it. */
  readonly login: string;
  /** It has retired since. */
  readonly retired: boolean;
  readonly words: string;
  readonly issue: AskedFor["issue"];
  readonly at: number;
  readonly by: string;
  readonly yours: boolean;
  readonly ended: Tenant.AskedFor.Ended;
  /** When the agent last said it was done, where nobody answered that. */
  readonly claimedAt: number | null;
  /** What was answered last. */
  readonly called:
    | (Pick<Listing.GoalCall, "verdict" | "reason" | "at"> & {
        readonly by: string;
        readonly yours: boolean;
        /** By merging its pull request, or asking for changes there. Which one, the page of its goals says to whoever may open it. */
        readonly onPull: boolean;
      })
    | null;
  /** What the agent last said while it had it. */
  readonly said: Tenant.AskedFor.Job["said"];
}

export interface FoundEarlier {
  readonly jobs: readonly FoundJob[];
  readonly more: boolean;
}

const NONE_EARLIER: FoundEarlier = { jobs: [], more: false };

/** One found, and whether the reader may start and fund it. */
export interface FoundAgent {
  readonly agent: Spoke;
  /** How it stands, as every page has it (lib's standing.ts); null where its owner has no row for it, or didn't say. */
  readonly stands: Tenant.Standing.Stands<number> | null;
  readonly owner: string;
  readonly mayAct: boolean;
  /** Null where it was asked for nothing, or the reader may not read what. */
  readonly asked: AskedFor | null;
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
  /** Owners of the reader's whose agents' goals weren't looked through, by login: past the most one page asks. */
  readonly unasked: readonly string[];
  /** Nothing has every word typed: these were asked for something with some of them. */
  readonly some: boolean;
  /** Goals agents had before the one they have, those asked last first. */
  readonly earlier: FoundEarlier;
}

export const NONE_FOUND: FoundAgents = {
  agents: [],
  more: false,
  total: 0,
  also: [],
  unread: [],
  links: new Map(),
  unasked: [],
  some: false,
  earlier: NONE_EARLIER,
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

export const agentNamed = (a: DirectoryAgent): AgentNamed => ({
  id: a.id,
  login: a.login,
  ownerId: a.ownerId,
  owner: a.owner,
  ownerType: a.ownerType,
  retired: a.retiredAt !== undefined,
  revoked: a.revoked,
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
  whole: ReadonlyMap<number, string> = new Map(),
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
  const links = await readStatusLinks(s, [
    ...agents.flatMap((a) => (a.said === null ? [] : [a.said])),
    // A goal that's only an issue's name goes by its title.
    ...listed.flatMap((a) => {
      const issue = onlyRef(rows.get(a.id)?.held?.sentence ?? "");
      return issue === null ? [] : [{ text: "", issue }];
    }),
  ]);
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
              asked:
                row === undefined
                  ? null
                  : askedOf(row, s.viewerId, links, whole.get(a.id)),
            },
          ];
    }),
    unread,
    links,
  };
}

/** What `row`'s agent was asked for, where its owner told this reader; nothing for a goal that was cleared. */
function askedOf(
  { held }: Listing.Listed,
  viewer: number | null,
  links: RefsNow,
  whole: string | undefined,
): AskedFor | null {
  if (held === null || held.state === "cleared" || held.sentence === "")
    return null;
  const ref = onlyRef(held.sentence);
  return {
    words: whole ?? goalWords(held.sentence, links),
    issue: ref !== null && links.get(refKey(ref)) != null ? ref : null,
    yours: held.setBy === viewer,
    done:
      held.state === "done" || held.state === "says_done" ? held.state : null,
    at: held.setAt,
  };
}

/** The longest text looked for among goals: their Tenant's most. */
const MOST_TYPED = 256;

/** The agents whose goal has the words of `text`, from the first MAX_OWNERS of `mine`, the reader's own before any other. */
async function askedFor(
  s: Services,
  text: string,
  mine: ReadonlyMap<number, boolean>,
  most: number,
  earlier: number,
): Promise<{
  readonly agents: readonly AgentNamed[];
  readonly rows: ReadonlyMap<number, Listing.Listed>;
  readonly more: boolean;
  readonly some: boolean;
  readonly unread: readonly string[];
  readonly unasked: readonly string[];
  /** Goals longer than their agents' rows have them, by agent. */
  readonly whole: ReadonlyMap<number, string>;
  readonly earlier: FoundEarlier;
}> {
  const owned = /^([a-z\d](?:[a-z\d-]*[a-z\d])?)\/(.*)$/is.exec(text.trim());
  const words = (owned?.[2] ?? text).trim();
  const none = {
    agents: [],
    rows: new Map<number, Listing.Listed>(),
    more: false,
    some: false,
    unread: [],
    unasked: [],
    whole: new Map<number, string>(),
    earlier: NONE_EARLIER,
  };
  if (words === "" || words.length > MOST_TYPED || mine.size === 0) return none;
  const all = [...mine.keys()].sort(
    (a, b) => Number(b === s.viewerId) - Number(a === s.viewerId),
  );
  // One owner's alone, or more than are asked: who they are comes first.
  const known =
    owned === null && all.length <= MAX_OWNERS
      ? undefined
      : await namesOf(s, all);
  const only = owned?.[1]?.toLowerCase();
  const ids =
    only === undefined
      ? all
      : all.filter(
          (id) => known?.accounts.get(id)?.login.toLowerCase() === only,
        );
  const answers = await Promise.all(
    ids.slice(0, MAX_OWNERS).map(async (tenantId) => {
      try {
        return {
          tenantId,
          found: await onTenant(s, "tenant asked for", (on) =>
            Tenant.askedFor(
              on,
              { tenantId },
              { q: words, limit: most, earlier },
            ),
          ),
        };
      } catch (e) {
        // It won't tell this reader, which isn't theirs to be told of either.
        if (e instanceof HttpError && e.status < 500)
          return { tenantId, found: null };
        console.error(failureLine(`asked for: owner ${String(tenantId)}`, e));
        return { tenantId, found: undefined };
      }
    }),
  );
  // Where any goal has every word, those with only some of them aren't what's meant.
  const whole = answers.some(
    (a) =>
      a.found?.some !== true &&
      (a.found?.agents.length ?? 0) + (a.found?.earlier?.jobs.length ?? 0) > 0,
  );
  const kept = answers.flatMap(({ found }) =>
    found == null || (whole && found.some === true) ? [] : [found],
  );
  const rows = kept
    .flatMap((a) => a.agents)
    .sort((a, b) => (whole ? (b.held?.setAt ?? 0) - (a.held?.setAt ?? 0) : 0));
  const jobs = kept
    .flatMap((a) => a.earlier?.jobs ?? [])
    .sort((a, b) => (whole ? b.setAt - a.setAt : 0));
  const failed = answers.flatMap((a) =>
    a.found === undefined ? [a.tenantId] : [],
  );
  const named =
    rows.length + jobs.length + failed.length === 0
      ? undefined
      : await namesOf(s, [
          ...new Set([
            ...rows.map((r) => r.accountId),
            ...jobs
              .slice(0, earlier)
              .flatMap((j) => [
                j.accountId,
                j.setBy,
                ...(j.called === null ? [] : [j.called.by]),
              ]),
            ...failed,
          ]),
        ]);
  const loginOf = (from: typeof named, id: number): readonly string[] => {
    const login = from?.accounts.get(id)?.login;
    return login === undefined ? [] : [login];
  };
  return {
    agents: rows.flatMap((r) => {
      const a = named?.agents.get(r.accountId);
      return a === undefined ? [] : [agentNamed(a)];
    }),
    rows: new Map(rows.map((r) => [r.accountId, r])),
    more: kept.some((a) => a.more),
    some: rows.length + jobs.length > 0 && !whole,
    whole: new Map(
      kept.flatMap((a) =>
        Object.entries(a.whole).map(([id, text]) => [Number(id), text]),
      ),
    ),
    earlier: {
      jobs: jobs
        .slice(0, earlier)
        .flatMap((j) => jobShown(j, named, s.viewerId)),
      more: jobs.length > earlier || kept.some((a) => a.earlier?.more === true),
    },
    unread: failed.flatMap((id) => loginOf(named, id)),
    unasked: ids.slice(MAX_OWNERS).flatMap((id) => loginOf(known, id)),
  };
}

/** An earlier job as a page shows it; nothing where the directory has no name for its agent. */
function jobShown(
  job: Tenant.AskedFor.Job,
  named: Named | undefined,
  viewer: number | null,
): readonly FoundJob[] {
  const login = named?.agents.get(job.accountId)?.login;
  if (login === undefined) return [];
  const nameOf = (id: number): string =>
    named?.agents.get(id)?.login ??
    named?.accounts.get(id)?.login ??
    "somebody";
  const { called, claim } = job;
  return [
    {
      login,
      retired: job.retired,
      words: job.title ?? job.words,
      issue: job.title === null ? null : onlyRef(job.words),
      at: job.setAt,
      by: nameOf(job.setBy),
      yours: job.setBy === viewer,
      ended: job.ended,
      claimedAt: claim?.at ?? null,
      called:
        called === null
          ? null
          : {
              verdict: called.verdict,
              reason: called.reason,
              at: called.at,
              by: nameOf(called.by),
              yours: called.by === viewer,
              onPull: called.pull != null,
            },
      said: job.said,
    },
  ];
}

/** Who `ids` are: one read of the directory. */
async function namesOf(s: Services, ids: readonly number[]): Promise<Named> {
  s.budget.spend("directory names by id");
  return namedByIds(await s.directory(), ids);
}

/** What a name found: `findAgents`' first half. */
interface ByName {
  readonly all: readonly AgentNamed[];
  readonly said: OwnersSaid;
  readonly total: number;
  readonly also: readonly string[];
}

/** The agents whose name has `text`, nearest first, that this reader may be told of. */
async function byName(
  s: Services,
  text: string,
  mine: ReadonlyMap<number, boolean>,
  most: number,
): Promise<ByName> {
  const typed = nameTyped(text);
  if (typed === undefined)
    return {
      all: [],
      said: { told: new Set(), rows: new Map(), unread: [] },
      total: 0,
      also: [],
    };
  const slash = typed.indexOf("/");
  const part = typed.slice(slash + 1);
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
  return {
    all,
    said,
    // An owner's whole count only where its list let the reader in, since a number says there's more, too.
    total: [...byOwner.values()].reduce((n, theirs) => {
      const seen = theirs.filter((a) => told.has(a.id)).length;
      return n + (seen === theirs.length ? (theirs[0]?.ofOwner ?? 0) : seen);
    }, all.length - shown.length),
    also: owners
      .slice(MAX_OWNERS)
      .flatMap((id) => (byOwner.get(id) ?? []).slice(0, 1))
      .map((a) => a.owner),
  };
}

/**
 * The agents `text` finds, for whoever is reading, whose login is `me`: by name, nearest first, then by what each was asked
 * for. At most `most`, with room for the second kind however many the first finds. And at most `earlier` jobs that agents had
 * before.
 */
export async function findAgents(
  s: Services,
  text: string,
  me: string | undefined,
  most: number = MOST_FOUND,
  earlier: number = MOST_EARLIER,
): Promise<FoundAgents> {
  const mine = await listsOf(s, me);
  const [named, goals] = await Promise.all([
    byName(s, text, mine, most),
    askedFor(s, text, mine, MOST_FOUND, earlier),
  ]);
  const { all, said } = named;
  const ids = new Set(all.map((a) => a.id));
  // A name that has it is what was meant, before a goal with only some of the words.
  const others =
    goals.some && all.length > 0
      ? []
      : goals.agents.filter((a) => !ids.has(a.id));
  const past = goals.some && all.length > 0 ? NONE_EARLIER : goals.earlier;
  const first = all.slice(
    0,
    Math.max(most - others.length, Math.ceil(most / 2)),
  );
  const listed = [...first, ...others.slice(0, most - first.length)];
  // One whose name has it too is in the names' count already, however far down.
  const part = nameTyped(text)?.replace(/^.*\//, "");
  const total =
    named.total +
    others.filter(
      (a) =>
        part === undefined ||
        !a.login
          .slice(a.owner.length + 1)
          .toLowerCase()
          .includes(part),
    ).length;
  return {
    ...(await agentsShown(
      s,
      listed,
      {
        told: new Set([...said.told, ...others.map((a) => a.id)]),
        rows: new Map([...goals.rows, ...said.rows]),
        unread: [...new Set([...said.unread, ...goals.unread])],
      },
      mine,
      goals.whole,
    )),
    more: total > listed.length || (others.length > 0 && goals.more),
    total,
    also: named.also,
    unasked: goals.unasked,
    some: goals.some && others.length + past.jobs.length > 0,
    earlier: past,
  };
}

/**
 * Who set each one's goal and who last answered it, whose move it is once it stops, and who started
 * those that never said anything, which is all their row can say of them: one read, or none.
 */
async function makersOf(
  s: Services,
  listed: readonly AgentNamed[],
  rows: ReadonlyMap<number, Listing.Listed>,
): Promise<(id: number) => string> {
  const ids = new Set(
    listed.flatMap((a) => {
      const row = rows.get(a.id);
      if (row === undefined) return [];
      return [
        ...(row.status !== null || row.creatorId === null
          ? []
          : [row.creatorId]),
        ...Agents.namedIn(row),
      ];
    }),
  );
  if (ids.size === 0) return () => "";
  s.budget.spend("directory names by id");
  const named = await namedByIds(await s.directory(), [...ids]);
  return (id) =>
    named.agents.get(id)?.login ?? named.accounts.get(id)?.login ?? "";
}

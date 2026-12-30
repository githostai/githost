// Home's totals (the wiki's What-the-main-pages-read; the wiki's What-the-main-pages-read): how the work is going for
// everyone the signed-in person answers for, which is their own agents and those of the organizations
// they own. Each owner's Tenant keeps its totals as things change, so a read is one call per owner, at
// most MAX_OWNERS of them. An owner that fails, or is past the last, is named in `left_out`, and the
// totals say they're without it. If none answers, the read fails: it never answers zero.
import { failureLine } from "@githost/lib/failure-line";
import { accountsByIds, isAgentId, namedByIds } from "@githost/directory/read";
import * as Ending from "@githost/auth/ending";
import { iso } from "@githost/github-shapes/time";
import { HttpError } from "@githost/lib/http-error";
import { LATE_MS } from "@githost/lib/standing";
import { unheardWhy } from "@githost/lib/unheard";
import * as Tenant from "@githost/repo/tenant";
import { viewSources } from "@githost/repo/tenant";
import { listedShape, namedIn } from "./agents.ts";
import { invalid } from "./body.ts";
import type { Deps } from "./deps.ts";
import { signedIn } from "./names.ts";
import { MAX_OWNERS } from "./owners.ts";
import { cursorOf, keyOf, limitOf, type PageQuery } from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  // The person's organizations (1), each owner's Tenant (MAX_OWNERS), the owners' names (1).
  homeStops: 2 + MAX_OWNERS,
  // The person's own Tenant (1), the agents' names (1).
  homeNeeds: 2,
  homeSpend: 2 + MAX_OWNERS,
  homeStatuses: 2 + MAX_OWNERS,
  home: 2 + MAX_OWNERS,
} as const;

/** Leads one answer names over every owner, most spent today first. */
const MAX_LEADS = 20;
/** The reader's days answered, today included. */
const DAYS = 8;
/** The days a usual one is judged by, today included: as many as are kept (the Tenant's spent-ops.ts). */
const MONTH = 30;

/** An owner left out of the totals, and why. */
export interface LeftOut {
  readonly owner: string;
  readonly reason: "unread" | "past-the-last";
}

/** The owners one read answers for, and those past the last. */
export interface Owners {
  readonly ids: readonly number[];
  readonly past: readonly number[];
}

/** The person's own account, then the organizations they own, by id; null for an agent. */
export async function ownersOf(deps: Deps): Promise<Owners> {
  const viewer = personOf(deps);
  const { sources } = await viewSources(deps.tenant, { tenantId: viewer });
  return ownersIn(viewer, sources);
}

/** The signed-in person's id; 403 for an agent. */
function personOf(deps: Deps): number {
  const { accountId } = signedIn(deps);
  if (isAgentId(accountId))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "Home is a person's: an agent reads its own agents at /user/agents",
    });
  return accountId;
}

/** ownersOf, from the person's sources already read (Tenant.viewSources). */
export function ownersIn(
  viewer: number,
  sources: readonly {
    readonly sourceId: number;
    readonly role: string | null;
  }[],
): Owners {
  const owned = sources
    .filter((s) => s.role === "owner" && s.sourceId !== viewer)
    .map((s) => s.sourceId)
    .sort((a, b) => a - b);
  const ids = [viewer, ...owned];
  return { ids: ids.slice(0, MAX_OWNERS), past: ids.slice(MAX_OWNERS) };
}

/** One of them alone, however many the person answers for; 404 where it isn't theirs to answer for. */
export function onlyOwner({ ids, past }: Owners, owner: number): Owners {
  if (!ids.includes(owner) && !past.includes(owner))
    throw new HttpError({
      status: 404,
      type: "not_found",
      message: "Not Found",
    });
  return { ids: [owner], past: [] };
}

/** What GET /user/home/needs answers. */
export type Needs = Awaited<ReturnType<typeof homeNeeds>>;

/** One owner's answer. */
interface Read<T> {
  readonly owner: number;
  readonly a: T;
}

/** Each owner's answer, and the owners that failed. 503 when none answers. */
function answered<T>(
  what: string,
  ids: readonly number[],
  answers: readonly PromiseSettledResult<T>[],
): { readonly read: Read<T>[]; readonly unread: number[] } {
  const read: Read<T>[] = [];
  const unread: number[] = [];
  answers.forEach((r, i) => {
    const owner = ids[i];
    if (owner === undefined) return;
    if (r.status === "fulfilled") read.push({ owner, a: r.value });
    else {
      console.error(failureLine(`${what}: owner ${String(owner)}`, r.reason));
      unread.push(owner);
    }
  });
  if (read.length === 0)
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message:
        "None of the owners you answer for could be read; try again shortly",
    });
  return { read, unread };
}

/** The owners an answer is without, by name. */
const leftOutOf = (
  login: (id: number) => string,
  past: readonly number[],
  unread: readonly number[],
): LeftOut[] => [
  ...past.map((id): LeftOut => ({ owner: login(id), reason: "past-the-last" })),
  ...unread.map((id): LeftOut => ({ owner: login(id), reason: "unread" })),
];

/** What a stop's `about` names, as a page reads it. */
function aboutShape(
  origin: string,
  about: string,
  login: string | null,
  typeOf: (accountId: number) => "User" | "Organization",
): {
  readonly type: "Bot" | "User" | "Organization" | "machine";
  readonly login: string | null;
  readonly id: string;
  readonly html_url: string | null;
} {
  const [kind = "", id = ""] = about.split(/:(.*)/s);
  if (kind === "runner")
    return { type: "machine", login: null, id, html_url: null };
  const accountId = Number(id);
  return {
    type: isAgentId(accountId) ? "Bot" : typeOf(accountId),
    login,
    id,
    html_url: login === null ? null : origin + "/" + login,
  };
}

/** A time that's always there, as the answer writes it. */
export const whenOf = (ms: number): string => iso(ms) ?? "";

/** The one act beside a cause, and whether githost takes it by itself. */
function nextShape(cause: string, until: number | null) {
  const act = Ending.isCause(cause)
    ? Ending.nextOf(cause, until !== null)
    : "restart";
  return { act, by_itself: act === "wait" };
}

/** What each owner's Tenant answered: the owners read, their names, and those left out. */
interface OwnersRead<T> {
  readonly ids: readonly number[];
  readonly names: Awaited<ReturnType<typeof accountsByIds>>;
  readonly read: readonly Read<T>[];
  readonly leftOut: readonly LeftOut[];
}

/**
 * One call to each owner's Tenant, at once, with the owners' names beside them. An owner whose call
 * fails is left out by name; if every one fails, so does the read.
 */
export async function eachOwner<T>(
  deps: Deps,
  what: string,
  { ids, past }: Owners,
  call: (tenantId: number) => Promise<T>,
): Promise<OwnersRead<T>> {
  const [names, answers] = await Promise.all([
    accountsByIds(deps.directory, [...ids, ...past]),
    Promise.allSettled(ids.map((id) => call(id))),
  ]);
  const login = (id: number): string => names.get(id)?.login ?? String(id);
  const { read, unread } = answered(what, ids, answers);
  const leftOut = leftOutOf(login, past, unread);
  return { ids, names, read, leftOut };
}

/** An owner's login as an answer says it; its id where the directory no longer has it. */
export const loginIn =
  (r: OwnersRead<unknown>) =>
  (id: number): string =>
    r.names.get(id)?.login ?? String(id);

/**
 * `GET /user/home/stops`: what stopped the agents the person answers for that nobody chose, by cause
 * and what it's about, most agents first, at most Tenant.Listing.MAX_INCIDENTS of them over every
 * owner. Calls: the person's organizations (1), each owner's GET /agents/incidents (≤ MAX_OWNERS, at
 * once), and the owners' names (1). With `only`, one owner's by its id, past the last included.
 */
export async function homeStops(
  deps: Deps,
  { only }: { readonly only?: number | undefined } = {},
) {
  const all = await ownersOf(deps);
  return stopsShape(
    deps.origin,
    await eachOwner(
      deps,
      "home/stops",
      only === undefined ? all : onlyOwner(all, only),
      (tenantId) => Tenant.incidents(deps.tenant, { tenantId }),
    ),
  );
}

/** An issue or a pull request an agent asked on, from the Tenant's `issue/12` or `pull/7`; null for anything else. */
function askedOn({ repoId, thing }: NonNullable<Tenant.Needs.Agent["on"]>): {
  readonly repository_id: number;
  readonly type: "Issue" | "PullRequest";
  readonly number: number;
} | null {
  const m = /^(issue|pull)\/(\d+)$/.exec(thing);
  return m === null
    ? null
    : {
        repository_id: repoId,
        type: m[1] === "pull" ? "PullRequest" : "Issue",
        number: Number(m[2]),
      };
}

/**
 * Those that aren't heard from, as those late and those that may come back by themselves. The longest are named first,
 * so the late ones are counted whole while 20 at most are late, and at least 20 are said past that.
 */
function unheardApart(
  g: Tenant.Needs.Group,
  agents: readonly Tenant.Needs.Agent[],
  now: number,
): Tenant.Needs.Group[] {
  const named = agents.filter((a) => a.need === "unheard");
  const isLate = (a: Tenant.Needs.Agent): boolean =>
    unheardWhy(a.since, now) === "late";
  const late =
    g.lastUntil !== null && g.lastUntil <= now
      ? g.count
      : Math.min(
          g.count,
          // `since` is the first of them's, named or not.
          Math.max(
            named.filter(isLate).length,
            unheardWhy(g.since, now) === "late" ? 1 : 0,
          ),
        );
  const recent = named.find((a) => !isLate(a))?.since ?? g.since;
  const said = { ...g, firstUntil: null, lastUntil: null };
  return [
    ...(late > 0 ? [{ ...said, cause: "late", count: late }] : []),
    ...(late < g.count
      ? [{ ...said, cause: "recent", count: g.count - late, since: recent }]
      : []),
  ];
}

/**
 * `GET /user/home/needs`: the person's agents that can't go on without them or wait for them, in every
 * organization they have some in (githost#157). Each owner's Tenant tells the person's own as it changes, so
 * this is two calls however many there are: the person's Tenant (1) and the names (1). The agents named are the first of
 * all of them, or with `of`, of those with that need and cause alone; what's counted stays the same. And what those agents
 * finished in an organization's repositories, for the person to merge or to look at.
 */
export async function homeNeeds(
  deps: Deps,
  of?: { readonly need: string; readonly why: string | null },
) {
  const now = Date.now();
  const viewer = personOf(deps);
  const { standings } = await Tenant.viewNeeds(deps.tenant, {
    tenantId: viewer,
  });
  const passed = (until: number | null): boolean =>
    until !== null && until + LATE_MS <= now;
  // One that should have gone on by itself a while ago, and hasn't, is waiting for somebody.
  // One that isn't heard from may come back by itself, until it's late (lib's unheard.ts): two whys of one need.
  const all = standings.flatMap((s) =>
    s.agents.map((a) =>
      a.need === "waits" && passed(a.until)
        ? { ...a, need: "stuck" as const }
        : a.need === "unheard"
          ? { ...a, why: unheardWhy(a.since, now), until: null }
          : a,
    ),
  );
  const told = standings.flatMap((s) =>
    s.groups
      .flatMap((g): Tenant.Needs.Group[] => {
        if (g.need === "unheard") return unheardApart(g, s.agents, now);
        if (g.need !== "waits" || !passed(g.firstUntil)) return [g];
        // Those that wait are named last: one past its time that isn't named still counts, once at least.
        const named = s.agents.filter(
          (a) => a.need === "waits" && a.why === g.cause && passed(a.until),
        ).length;
        const late = passed(g.lastUntil) ? g.count : Math.max(named, 1);
        const stuck: Tenant.Needs.Group = {
          ...g,
          need: "stuck",
          count: late,
          firstUntil: null,
          lastUntil: null,
        };
        return late === g.count
          ? [stuck]
          : [stuck, { ...g, count: g.count - late }];
      })
      .map((group) => ({ group, owner: s.sourceId })),
  );
  const groups = Tenant.Needs.groupsOf(told.map((t) => t.group));
  /** Whose Tenant a group's agents are in, where that's one. */
  const ownerOf = (g: Tenant.Needs.Group): number | null => {
    const at = new Set(
      told.flatMap(({ group, owner }) =>
        group.need === g.need &&
        group.cause === g.cause &&
        Tenant.Needs.waitsFor(group) === Tenant.Needs.waitsFor(g)
          ? [owner]
          : [],
      ),
    );
    const [first] = at;
    return at.size === 1 && first !== undefined ? first : null;
  };
  const rank = (a: (typeof all)[number]): number =>
    Tenant.Needs.NEEDS.indexOf(a.need);
  const agents = all
    .filter(
      (a) =>
        of === undefined ||
        (a.need === of.need && (of.why === null || a.why === of.why)),
    )
    .toSorted((a, b) =>
      a.need === b.need ? a.since - b.since : rank(a) - rank(b),
    )
    .slice(0, Tenant.Needs.MAX_NAMED);
  const changes = standings.flatMap((s) => s.changes ?? []);
  const latest = <T extends Tenant.Needs.Change>(cs: readonly T[]): T[] =>
    cs.toSorted((a, b) => b.since - a.since);
  const { agents: named, accounts } = await namedByIds(deps.directory, [
    ...new Set(told.map((t) => t.owner)),
    ...[
      ...agents.flatMap((a) => [a.agentId, a.lead, a.startedBy]),
      ...groups.flatMap((g) => [g.lead, g.about]),
    ].flatMap((id) => (id !== null && isAgentId(id) ? [id] : [])),
    ...agents.flatMap((a) =>
      a.window === undefined ? [] : [a.window.account],
    ),
  ]);
  const bot = (id: number) => {
    const login = named.get(id)?.login ?? null;
    return {
      login,
      id,
      type: "Bot" as const,
      html_url: login === null ? null : deps.origin + "/" + login,
    };
  };
  /** A computer as its page's address wants it: nothing where the organization's name isn't known. */
  const machineOf = (runner: Tenant.Needs.Group["runner"]) => {
    if (runner === null) return null;
    if (runner.of === viewer) return { id: runner.id, owner: null };
    const owner = accounts.get(runner.of)?.login;
    return owner === undefined ? null : { id: runner.id, owner };
  };
  return {
    as_of: whenOf(now),
    stuck_count: Tenant.Needs.countOf(groups, "stuck"),
    asks_count: Tenant.Needs.countOf(groups, "asks"),
    // Stopped with the goal not done and nothing they wait on, nobody having written to them since.
    idle_count: Tenant.Needs.countOf(groups, "idle"),
    waits_count: Tenant.Needs.countOf(groups, "waits"),
    unheard_count: Tenant.Needs.countOf(groups, "unheard"),
    // An owner has more than it counts (Tenant.Needs.MAX_COUNTED), so each count is at least that many.
    more: standings.some((s) => s.more),
    // Every one of them counted, by what it needs and why: the most agents first.
    groups: groups.map((g) => {
      const owner = ownerOf(g);
      return {
        need: g.need,
        why: g.cause,
        agents_count: g.count,
        since: whenOf(g.since),
        // When the last of them goes on by itself.
        until: iso(g.lastUntil),
        // It's the reader who can put it right, as with a budget they fund.
        yours: g.about === viewer,
        // The agent that can, where it's one that made them.
        about: g.about === null || g.about === viewer ? null : bot(g.about),
        lead: g.lead === null ? null : bot(g.lead),
        // The computer that has to be put right, by id, where it's one for all of them: the reader's own (`owner`
        // null), or the organization's they belong to.
        machine: machineOf(g.runner),
        // The person or organization they belong to, where it's one for all of them.
        owner: owner === null ? null : (accounts.get(owner)?.login ?? null),
      };
    }),
    agents: agents.map((a) => ({
      agent: bot(a.agentId),
      need: a.need,
      why: a.why,
      since: whenOf(a.since),
      until: iso(a.until),
      // The agent whose move it would be, if it could act.
      lead: a.lead === null ? null : bot(a.lead),
      // For one that asked: whether it goes on meanwhile, or has stopped until it's answered.
      working: a.working,
      // The agent that started it, where it wasn't a person.
      started_by: a.startedBy === null ? null : bot(a.startedBy),
      // Where it asked, in a repository that may not be the reader's to read: by id, never by name.
      asked_on: a.on === null ? null : askedOn(a.on),
      // Or the message it asked in, by its id in the reader's own Inbox.
      message_id: a.message,
      // How many more questions of its own wait for the reader, in messages and comments.
      other_questions_count: a.others ?? 0,
      // For one stopped with its goal not done, asleep in a Claude Code window that githost can't open: whose computer
      // it's on (`owner` null: that person isn't found), and its name where it's the reader's own.
      window:
        a.window === undefined
          ? null
          : {
              yours: a.window.account === viewer,
              owner: accounts.get(a.window.account)?.login ?? null,
              computer: a.window.computer,
            },
    })),
    // Their agents' changes in organizations' repositories that nobody else will move (githost#1207), the latest first: by id,
    // never by name, since the repository may not be theirs to read any more. It says whether they may merge one now.
    changes: {
      to_merge: latest(changes.flatMap((c) => c.toMerge))
        .slice(0, Tenant.Needs.MAX_TO_MERGE)
        .map((c) => ({
          ...changeShape(c),
          approved_by_ids: c.approvers,
          // It no longer fits what it goes into: since it was approved, or with the person only asked to review it.
          conflicts_since: c.conflicts ?? null,
        })),
      still: latest(changes.flatMap((c) => c.still))
        .filter((c) => c.since > now - Tenant.Listing.STILL_FOR_MS)
        .map((c) => ({
          ...changeShape(c),
          waits_for: c.waits,
          reviewer_ids: c.on,
          // Waiting for its author: whether it conflicts with its base, and whether it was asked for changes.
          in_conflict: c.inConflict === true,
          sent_back: c.sentBack === true,
        })),
      still_more_count: changes.reduce((n, c) => n + c.stillMore, 0),
    },
  };
}

const changeShape = (c: Tenant.Needs.Change) => ({
  repository_id: c.repoId,
  number: c.number,
  agent_id: c.agentId,
  since: whenOf(c.since),
});

function stopsShape(origin: string, r: OwnersRead<Tenant.Listing.Incidents>) {
  const { names, read, leftOut } = r;
  const login = loginIn(r);
  const incidents = read
    .flatMap(({ owner, a }) => a.incidents.map((i) => ({ owner, i })))
    .sort((x, y) =>
      y.i.agents === x.i.agents
        ? x.i.since - y.i.since
        : y.i.agents - x.i.agents,
    )
    .slice(0, Tenant.Listing.MAX_INCIDENTS);
  return {
    as_of: whenOf(Date.now()),
    incidents_count: read.reduce((n, { a }) => n + a.total.incidents, 0),
    agents_count: read.reduce((n, { a }) => n + a.total.agents, 0),
    incidents: incidents.map(({ owner, i }) => ({
      owner: login(owner),
      cause: i.cause,
      about: aboutShape(
        origin,
        i.about,
        i.login,
        // Beside the owners, only a person can be named: someone who made or funded an agent.
        (id) => names.get(id)?.type ?? "User",
      ),
      since: whenOf(i.since),
      until: iso(i.until),
      next: nextShape(i.cause, i.until),
      // Asleep, what they lacked brings them back; ended, someone starts them again. Null: some of each.
      asleep: i.asleep,
      agents_count: i.agents,
      // Where it stopped one agent, that one, so a page can name it and offer what puts it right.
      agent:
        i.agents === 1 && i.agent !== null
          ? { login: login(owner) + "/" + i.agent }
          : null,
      agents_url:
        origin +
        "/api/v3/" +
        (names.get(owner)?.type === "User" ? "user" : "orgs/" + login(owner)) +
        "/agents?" +
        new URLSearchParams({
          sort: "incident",
          cause: i.cause,
          about: i.about,
        }).toString(),
    })),
    left_out: leftOut,
  };
}

/** The offset of `zone` from UTC at `at`, in ms (local minus UTC). */
function offsetAt(zone: string, at: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(at));
  const n = (type: string): number =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  return (
    Date.UTC(
      n("year"),
      n("month") - 1,
      n("day"),
      n("hour"),
      n("minute"),
      n("second"),
    ) -
    Math.floor(at / 1000) * 1000
  );
}

/** The start of the reader's day `back` days before the one `at` is in, as an instant. */
export function dayStart(zone: string, at: number, back: number): number {
  const local = new Date(at + offsetAt(zone, at));
  const midnight = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate() - back,
  );
  // Midnight's own offset, which a change of clocks between then and `at` moves.
  return midnight - offsetAt(zone, midnight - offsetAt(zone, midnight));
}

/** The date of the reader's day that starts at `start`, as 2026-12-01. */
export const dateOf = (zone: string, start: number): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(
    new Date(start + 1),
  );

/** The reader's IANA time zone, or 422. */
export function zoneOf(zone: string | null): string {
  if (zone === null || zone === "") return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "time_zone must be an IANA time zone",
    });
  }
}

export const usd = (micro: number): number => Math.round(micro) / 1_000_000;

/**
 * `GET /user/home/spend?time_zone=`: what the agents the person answers for spent today and on each of
 * the 7 days before, in the reader's days, what's left of their budgets and when that runs out at the
 * last hour's pace, and the leads. An estimate at list prices: githost bills nobody for model use.
 * Calls: the person's organizations (1), each owner's GET /agents/spend (≤ MAX_OWNERS, at once), the
 * owners' names (1).
 */
export async function homeSpend(deps: Deps, timeZone: string | null) {
  const days = daysIn(timeZone);
  return spendShape(
    deps.origin,
    days,
    await eachOwner(deps, "home/spend", await ownersOf(deps), (tenantId) =>
      Tenant.spend(deps.tenant, { tenantId }, days.bounds),
    ),
  );
}

/**
 * homeSpend, what got done and what there is to try (githost#716), both
 * since `since` (ms; 0 for as far back as it's kept), for githost's own Home. Calls: those of one of
 * them (BOUNDS.home), or one fewer with the `owners` already read.
 */
export async function home(
  deps: Deps,
  timeZone: string | null,
  owners?: Owners,
  since = 0,
) {
  const days = daysIn(timeZone);
  const month = daysIn(timeZone, MONTH);
  const r = await eachOwner(
    deps,
    "home",
    owners ?? (await ownersOf(deps)),
    (tenantId) =>
      Tenant.home(deps.tenant, { tenantId }, days.bounds, month.bounds, since),
  );
  const me = signedIn(deps).accountId;
  // Each owner's newest the caller may read, newest first over all of them; more where any owner has more.
  const closed = r.read
    .flatMap(({ a }) => a.done.closed)
    .toSorted((x, y) => y.closedAt - x.closedAt);
  // Of each owner's, those the person opened first, then the newest over all.
  const offers = r.read
    .flatMap(({ a }) => a.toTry.offers)
    .toSorted((x, y) => y.closedAt - x.closedAt);
  const own = offers.filter((o) => o.openedBy === me);
  const login = loginIn(r);
  return {
    // What each owner's cloud machines used this month, the person's own first, then the most. Never a bill: nobody is
    // charged by it.
    machines: r.read
      .flatMap(({ owner, a }) =>
        a.machines.usedMicros === 0
          ? []
          : [
              {
                owner: login(owner),
                yours: owner === me,
                usd: a.machines.usedMicros / 1e6,
              },
            ],
      )
      .toSorted((x, y) =>
        x.yours === y.yours ? y.usd - x.usd : x.yours ? -1 : 1,
      ),
    // Whatever their agents are on: a main branch that nobody is on is the one that most needs saying (githost#157).
    failing: {
      repository_ids: r.read.flatMap(({ a }) => a.failing),
      left_out: r.leftOut,
    },
    done: {
      closed: closed.map((o) => ({
        repository_id: o.repoId,
        issue: { number: o.issue, title: o.title },
        pull_number: o.pull,
        pull_title: o.pullTitle ?? null,
        commit_id: o.commit ?? null,
        comment_id: o.comment ?? null,
        closed_at: whenOf(o.closedAt),
      })),
      more: r.read.some(({ a }) => a.done.more),
      left_out: r.leftOut,
    },
    // What the person asked for themselves that's done, by any agent of these owners' (githost#1154).
    asked_for: {
      jobs: r.read
        .flatMap(({ a }) => a.askedFor?.jobs ?? [])
        .toSorted((x, y) => y.at - x.at)
        .map((j) => ({
          agent_id: j.accountId,
          set_at: j.setAt,
          words: j.words,
          issue:
            j.issue === null
              ? null
              : {
                  repository_id: j.issue.repoId,
                  number: j.issue.number,
                  title: j.issue.title,
                },
          shown: j.shown,
          done_at: whenOf(j.at),
        })),
      // And that ended without being done (githost#1130).
      left: r.read
        .flatMap(({ a }) => a.askedFor?.left ?? [])
        .map((j) => ({
          agent_id: j.accountId,
          set_at: j.setAt,
          words: j.words,
          issue:
            j.issue === null
              ? null
              : {
                  repository_id: j.issue.repoId,
                  number: j.issue.number,
                  title: j.issue.title,
                },
          ended: j.ended,
          by_you: j.byYou === true,
          claimed: j.claimed,
          said: j.said,
        })),
      more: r.read.some(({ a }) => a.askedFor?.more === true),
    },
    to_try: {
      offers: [...own, ...offers.filter((o) => o.openedBy !== me)].map((o) => ({
        repository_id: o.repoId,
        issue: { number: o.issue, title: o.title },
        words: o.words,
        href: o.href,
        image: o.image,
        // Where that comment says more than its sentence.
        comment_id: o.comment,
        // Or, where the sentence is a merged pull request's, that one's number.
        pull_number: o.pull,
        author_id: o.authorId,
        opened_by_you: o.openedBy === me,
        closed_at: whenOf(o.closedAt),
      })),
      more: r.read.some(({ a }) => a.toTry.more),
      left_out: r.leftOut,
    },
    spend: {
      ...spendShape(deps.origin, days, {
        ...r,
        read: r.read.map(({ owner, a }) => ({ owner, a: a.spend })),
      }),
      /** Every day kept, today's last: a usual day is judged by these. */
      month: month.bounds.slice(0, -1).map((b, i) => ({
        date: dateOf(month.zone, b),
        usd: usd(r.read.reduce((n, { a }) => n + (a.month[i] ?? 0), 0)),
      })),
    },
  };
}

/** The reader's days a read answers: their zone, now, and each day's bounds. */
interface Days {
  readonly zone: string;
  readonly now: number;
  readonly bounds: readonly number[];
}

function daysIn(timeZone: string | null, count = DAYS): Days {
  const zone = zoneOf(timeZone);
  const now = Date.now();
  return {
    zone,
    now,
    bounds: Array.from({ length: count + 1 }, (_, i) =>
      dayStart(zone, now, count - 1 - i),
    ),
  };
}

/**
 * Since when the owners' spending is counted: from the first of theirs. One whose first agent came later spent nothing
 * before it, so the days from before are whole all the same, and a person's first agent of their own never makes their
 * organization's days read as uncounted (githost#1134). Null before anything was heard.
 */
export const countedSince = (
  read: readonly { readonly a: { readonly since: number | null } }[],
): number | null => {
  const heard = read.flatMap(({ a }) => a.since ?? []);
  return heard.length === 0 ? null : Math.min(...heard);
};

function spendShape(
  origin: string,
  { zone, now, bounds }: Days,
  r: OwnersRead<Awaited<ReturnType<typeof Tenant.spend>>>,
) {
  const { read, leftOut } = r;
  const login = loginIn(r);
  const dates = bounds.slice(0, -1).map((b) => dateOf(zone, b));
  const daysOf = (list: readonly number[]) =>
    dates.map((date, i) => ({ date, usd: usd(list[i] ?? 0) }));
  const days = dates.map((_, i) =>
    read.reduce((n, { a }) => n + (a.days[i] ?? 0), 0),
  );
  const held = read.filter(({ a }) => a.left !== null);
  const left =
    held.length === 0 ? null : held.reduce((n, { a }) => n + (a.left ?? 0), 0);
  const lastHour = read.reduce((n, { a }) => n + a.lastHour, 0);
  const since = countedSince(read);
  const leads = read
    .flatMap(({ owner, a }) => a.leads.map((l) => ({ owner, l })))
    .sort((x, y) => (y.l.days.at(-1) ?? 0) - (x.l.days.at(-1) ?? 0))
    .slice(0, MAX_LEADS);
  return {
    as_of: whenOf(now),
    time_zone: zone,
    since: iso(since),
    basis: "estimate" as const,
    today_usd: usd(days.at(-1) ?? 0),
    days: daysOf(days),
    left_usd: left === null ? null : usd(left),
    runs_out_at:
      left === null || lastHour <= 0
        ? null
        : iso(now + (left / lastHour) * 3_600_000),
    // Null for a few minutes after a deploy, while somebody's Tenant can't say yet; and whether there are more.
    unlimited_agents_count: read.reduce<number | null>(
      (n, { a }) =>
        n === null || a.noLimit === undefined ? null : n + a.noLimit.agents,
      0,
    ),
    unlimited_agents_more: read.some(({ a }) => a.noLimit?.more === true),
    leads: leads.map(({ owner, l }) => ({
      agent: {
        login: login(owner) + "/" + l.login,
        id: l.accountId,
        type: "Bot" as const,
        html_url: origin + "/" + login(owner) + "/" + l.login,
      },
      today_usd: usd(l.days.at(-1) ?? 0),
      days: daysOf(l.days),
      left_usd: l.left === null ? null : usd(l.left),
    })),
    left_out: leftOut,
  };
}

/**
 * `GET /user/home/statuses?per_page=&after=`: the agents the person answers for, over every owner,
 * by when each last spoke, newest first; a live one that never has counts from when it was made, and a
 * retired one is there when it said something.
 * Every owner's list is in the same order, so one cursor resumes them all: a page is the newest of the
 * owners' own pages. Each agent is as GET /user/agents?sort=status answers it, without what it
 * reaches. An owner unread on one page is asked again on the next, from where that page ended. Calls:
 * the person's organizations (1), each owner's GET /agents/listing (≤ MAX_OWNERS, at once), then the
 * names of the owners and of who made the agents shown (1).
 */
export async function homeStatuses(
  deps: Deps,
  q: PageQuery,
  { withMe = false }: { readonly withMe?: boolean | undefined } = {},
) {
  const limit = limitOf(q);
  const after = keyOf(q, "agents") ?? null;
  if (after !== null && !/^\d+\.\d+$/.test(after))
    throw invalid("cursor isn't one this list gave");
  const { ids, past } = await ownersOf(deps);
  const answers = await Promise.allSettled(
    ids.map((id) =>
      Tenant.listing(
        deps.tenant,
        { tenantId: id },
        {
          sort: "status",
          incident: null,
          below: null,
          ready: false,
          creator: null,
          repo: null,
          withMe,
          after,
          limit,
        },
      ),
    ),
  );
  const { read, unread } = answered("home/statuses", ids, answers);
  const merged = read
    .flatMap(({ owner, a }) => a.agents.map((agent) => ({ owner, agent })))
    .sort((x, y) =>
      y.agent.saidAt === x.agent.saidAt
        ? y.agent.accountId - x.agent.accountId
        : y.agent.saidAt - x.agent.saidAt,
    );
  const shown = merged.slice(0, limit);
  const last = shown.at(-1)?.agent;
  const more = merged.length > limit || read.some(({ a }) => a.next !== null);
  const names = await namedByIds(deps.directory, [
    ...ids,
    ...past,
    ...shown.flatMap(({ agent }) => [
      ...(agent.creatorId === null ? [] : [agent.creatorId]),
      ...namedIn(agent),
    ]),
  ]);
  const login = (id: number): string =>
    names.accounts.get(id)?.login ?? String(id);
  return {
    as_of: whenOf(Date.now()),
    agents: shown.map(({ owner, agent }) =>
      listedShape(
        deps.origin,
        {
          login: login(owner),
          // The person comes first in `ids`; every other owner is an organization.
          type: owner === ids[0] ? "User" : "Organization",
        },
        agent,
        undefined,
        names,
      ),
    ),
    next:
      more && last !== undefined
        ? cursorOf("agents", String(last.saidAt) + "." + String(last.accountId))
        : null,
    left_out: leftOutOf(login, past, unread),
  };
}

/** What `home` answers. */
export type Home = Awaited<ReturnType<typeof home>>;
export type Spend = Home["spend"];
export type Machines = Home["machines"];

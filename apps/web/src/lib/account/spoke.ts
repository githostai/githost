// /agents: what each agent last said, newest first, over everyone the viewer answers for or one
// owner's (@githost/rest's homeStatuses and its sort=status listings). A read that fails says so:
// it's never an empty team.
//
// Bounds, in subrequests: everyone's, 6 for the statuses and 6 for the stops (the person's
// organizations, up to 4 owners, the names); one owner's, 4 for the statuses and no stops.
import { failureLine } from "@githost/lib/failure-line";
import type { Named } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { Listing } from "@githost/repo/tenant";
import * as Agents from "@githost/rest/agents";
import * as Home from "@githost/rest/home";
import type { Services } from "../services/request";
import { goalsRead } from "./tree";
import { isHeldStart, isQuestion, withIssuesRead } from "./spoke-words";
import type {
  HeldGoal,
  Spoke,
  SpokeIssue,
  Trouble,
  WithMe,
} from "./spoke-words";

/** Statuses a page shows. */
export const SPOKE_PAGE = 50;

/** Whose: everyone the viewer answers for, their own, or an organization's. */
export type Whose =
  | { readonly kind: "all" }
  | { readonly kind: "own" }
  | { readonly kind: "org"; readonly org: string };

export interface SpokePage {
  readonly rows: readonly Spoke[];
  /** The cursor of the next page; null on the last. */
  readonly next: string | null;
  /** Owners this page is without, and why. */
  readonly leftOut: readonly Home.LeftOut[];
}

type Row = ReturnType<typeof Agents.listedShape>;

/** A read of @githost/rest's, counted at the most it makes. */
function spend(s: Services, what: string, calls: number): void {
  for (let i = 0; i < calls; i++) s.budget.spend(what);
}

const ms = (at: string | null): number | null =>
  at === null ? null : Date.parse(at);

function issueOf(i: NonNullable<Row["status"]>["issue"]): SpokeIssue | null {
  return i === null ? null : { repo: i.repository, number: i.number };
}

/** Why it isn't working. A stop someone made is theirs, whatever its session last did. */
function troubleOf(a: Row): Trouble | null {
  const s = a.suspended;
  if (a.stopped?.reason === "unavailable") return { kind: "unavailable" };
  if (s !== null && s.cause === "suspended")
    return {
      kind: "chosen",
      by: s.by,
      why: s.reason,
      since: ms(s.at),
      top: s.top,
    };
  if (a.stopped !== null)
    return {
      kind: "fault",
      cause: "creator-left",
      since: null,
      until: null,
      asleep: false,
    };
  if (a.stopped_by !== null)
    return {
      kind: "fault",
      cause: a.stopped_by.cause,
      since: ms(a.stopped_by.since),
      until: ms(a.stopped_by.until),
      asleep: a.run?.status === "waiting",
    };
  if (a.offline !== null)
    return {
      kind: "away",
      computer: a.offline.computer,
      since: ms(a.offline.since),
    };
  if (s !== null)
    return {
      kind: "fault",
      cause: s.cause,
      since: ms(s.at),
      until: null,
      asleep: false,
    };
  if (a.unreachable !== null)
    return { kind: "unheard", since: ms(a.unreachable.since) };
  return null;
}

const messageOf = (m: {
  readonly body: string;
  readonly cut: boolean;
  readonly at: string | null;
}) => ({ text: m.body, cut: m.cut, at: ms(m.at) ?? 0 });

/** The viewer's own conversation with it, where the page asked. */
function withMeOf(a: Row): WithMe | null {
  const w = a.with_me;
  if (w === undefined) return null;
  return {
    readers: w.readers,
    last:
      w.last === null
        ? null
        : { ...messageOf(w.last), heardAt: ms(w.last.heard_at) },
    next: w.next === null ? null : messageOf(w.next),
    asked: w.asked === null ? null : { ...messageOf(w.asked), id: w.asked.id },
  };
}

/** Its goal, while it has one: a cleared goal is none. */
function goalOf(a: Row): HeldGoal | null {
  const g = a.held_goal;
  if (g === null || g.state === "cleared") return null;
  return {
    state: g.state,
    sentence: g.sentence,
    setBy: g.set_by,
    setAt: ms(g.set_at) ?? 0,
    version: g.version,
    claimedAt: ms(g.claim?.at ?? null),
    shows: g.claim?.evidence ?? [],
    idleSince: ms(g.idle_since),
    teamWorks: g.team_working ?? null,
    lastCall:
      g.last_call === null
        ? null
        : { ...g.last_call, at: ms(g.last_call.at) ?? 0 },
    mayCall: g.may_call,
  };
}

export function spokeOf(a: Row): Spoke {
  const trouble = troubleOf(a);
  // Its computer away, it's between turns as any other: what it asked can be answered, and it reads that when it's back.
  const clear = trouble === null || trouble.kind === "away";
  // A start is queued too: waiting for a place is its machine's word.
  const waiting =
    trouble === null &&
    a.run?.status === "queued" &&
    a.machine?.state === "Queued";
  // Held on a codespace or computer, whoever is told which (githost#763), or on a question open in its session
  // (githost#760): it isn't at work.
  const held =
    a.waiting_for !== null &&
    (isHeldStart(a.waiting_for) || isQuestion(a.waiting_for));
  return {
    id: a.id,
    login: a.login,
    said:
      a.status === null || a.status.body === ""
        ? null
        : {
            text: a.status.body,
            at: ms(a.status.at) ?? 0,
            issue: issueOf(a.status.issue),
          },
    withheld: a.status_withheld,
    elsewhere: a.status_elsewhere,
    madeAt: ms(a.created_at),
    creator: a.creator?.login ?? null,
    working:
      trouble === null &&
      !waiting &&
      !held &&
      (a.run?.status === "in_progress" || a.run?.status === "queued"),
    starting:
      trouble === null && !waiting && !held && a.run?.status === "queued",
    waiting,
    asleep: clear && a.run?.status === "waiting",
    asks:
      clear && a.waiting_for !== null
        ? "reason" in a.waiting_for
          ? {
              id: a.waiting_for.id,
              since: ms(a.waiting_for.since) ?? 0,
              on: a.waiting_for.on,
              repoId: null,
              thing: a.waiting_for.reason,
              machine:
                a.waiting_for.machine === null
                  ? null
                  : {
                      name: a.waiting_for.machine.name,
                      displayName: a.waiting_for.machine.display_name,
                    },
              lasts: a.waiting_for.lasts,
              words: a.waiting_for.asked,
            }
          : {
              id: a.waiting_for.id,
              since: ms(a.waiting_for.since) ?? 0,
              on: a.waiting_for.on,
              repoId: a.waiting_for.repository_id,
              thing: a.waiting_for.thing,
              machine: null,
            }
        : null,
    wroteBack:
      clear && a.wrote_back !== null
        ? { id: a.wrote_back.id, at: ms(a.wrote_back.at) ?? 0 }
        : null,
    onGithost: a.machine !== null,
    retired: a.retired_at !== null,
    // An answer from the version before doesn't say (githost#931).
    window: clear ? (a.window ?? undefined) : undefined,
    trying:
      trouble === null && a.trying != null
        ? { cause: a.trying.cause, until: ms(a.trying.until) }
        : undefined,
    trouble,
    goal: goalOf(a),
    withMe: withMeOf(a),
  };
}

/** No names looked up: spokeOfListed names a row's people from the page's own read instead. */
const UNNAMED: Named = { accounts: new Map(), agents: new Map() };

/**
 * A Tenant listing row, as a page that read it itself holds it, as /agents' row: through the same
 * mapping (@githost/rest's listedShape, then spokeOf), so the two lists say the same and can't drift.
 * `loginOf` names its creator and whoever set or answered its goal, from the page's own names read.
 * Its status's issue is kept: leave it out where the viewer doesn't read its repository.
 */
export function spokeOfListed(
  owner: { readonly login: string; readonly type: "User" | "Organization" },
  a: Listing.Listed,
  loginOf: (id: number) => string,
): Spoke {
  const spoke = spokeOf(Agents.listedShape("", owner, a, undefined, UNNAMED));
  const h = a.held;
  const goal = spoke.goal;
  return {
    ...spoke,
    creator: a.creatorId === null ? null : loginOf(a.creatorId),
    goal:
      goal === null || h === null
        ? goal
        : {
            ...goal,
            setBy: loginOf(h.setBy),
            lastCall:
              goal.lastCall === null || h.lastCall === null
                ? goal.lastCall
                : { ...goal.lastCall, by: loginOf(h.lastCall.by) },
          },
  };
}

/**
 * The page with each status's issue only where the viewer reads its repository: whoever reads an
 * agent's statuses doesn't always read every repository they name (one read, or none).
 */
async function readsIssues(s: Services, page: SpokePage): Promise<SpokePage> {
  return {
    ...page,
    rows: withIssuesRead(
      page.rows,
      await goalsRead(
        s,
        page.rows.flatMap((r) =>
          r.said?.issue == null ? [] : [{ goal: `${r.said.issue.repo}#1` }],
        ),
      ),
    ),
  };
}

/** A page of what agents said; null where the read failed. A cursor refused reads from the newest. */
export async function readSpoke(
  s: Services,
  whose: Whose,
  cursor: string | undefined,
): Promise<SpokePage | null> {
  const ask = (after: string | undefined): Promise<SpokePage> =>
    s.withSeal(async (on) => {
      const deps = await s.rest(on);
      const q = { cursor: after, limit: SPOKE_PAGE };
      if (whose.kind === "all") {
        spend(s, "home statuses", Home.BOUNDS.homeStatuses);
        const p = await Home.homeStatuses(deps, q, { withMe: true });
        return {
          rows: p.agents.map(spokeOf),
          next: p.next,
          leftOut: p.left_out,
        };
      }
      const by = {
        sort: "status",
        incident: null,
        below: null,
        readyForYou: false,
        creator: null,
        withMe: true,
      } as const;
      spend(s, "agents by status", Agents.BOUNDS.listOrgListing);
      const p =
        whose.kind === "own"
          ? await Agents.listOwnListing(deps, by, q)
          : await Agents.listOrgListing(deps, whose.org, by, q);
      return { rows: p.items.map(spokeOf), next: p.next, leftOut: [] };
    });
  try {
    return await readsIssues(
      s,
      await ask(cursor).catch((e: unknown) => {
        if (
          cursor !== undefined &&
          e instanceof HttpError &&
          (e.status === 400 || e.status === 422)
        )
          return ask(undefined);
        throw e;
      }),
    );
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) throw e;
    console.error(failureLine("agents: statuses", e));
    return null;
  }
}

/** A stop nobody chose, and how many agents it holds. */
export interface Stopped {
  readonly owner: string;
  readonly cause: string;
  readonly agents: number;
  readonly until: number | null;
  /** Whether they're asleep or ended; null where some are each. */
  readonly asleep: boolean | null;
}

export interface StoppedNow {
  readonly stops: readonly Stopped[];
  /** Agents stopped in all, those past the stops listed included. */
  readonly agents: number;
  /** Owners whose stops couldn't be read, though others' could. */
  readonly unread: readonly string[];
}

/**
 * Every stop that still stands and nobody chose, most agents first: over the owners one read answers
 * for, or `only` one owner's, by its id. "unread" where the read failed.
 */
export async function readStopped(
  s: Services,
  only?: number,
): Promise<StoppedNow | "unread"> {
  try {
    return await s.withSeal(async (on) => {
      spend(s, "home stops", Home.BOUNDS.homeStops);
      const r = await Home.homeStops(await s.rest(on), { only });
      return {
        agents: r.agents_count,
        unread: r.left_out
          .filter((l) => l.reason === "unread")
          .map((l) => l.owner),
        stops: r.incidents.map((i) => ({
          owner: i.owner,
          cause: i.cause,
          agents: i.agents_count,
          until: ms(i.until),
          asleep: i.asleep,
        })),
      };
    });
  } catch (e) {
    console.error(failureLine("agents: stops", e));
    return "unread";
  }
}

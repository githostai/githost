// Home's reads: what's ready for the viewer, from their own Inbox (./ready.ts, githost#386); where
// "since" counts from, the visit before this one, from the Inbox too; what the
// agents they answer for said last (./agents.ts), which of them need somebody and what they spent
// (@githost/rest/home); the top of the order their work is in (./order.ts); and the people and
// repositories these name, from the directory in one batch each.
//
// Each section's read stands alone: one that fails leaves its section saying so (githost#135), and
// the rest of Home still shows. Only a spent subrequest budget fails the page, since that's a bug.
//
// Bounds, in subrequests, 23 (the viewer's own computers, 1, ./behind.ts, are beside the rest; and 1 for a site administrator: whether a security fix is waiting) and the shell's 2: 5 first (what's ready, 3, the visit, and whose agents
// they answer for); then for the same owners, at most HOME_OWNERS, their
// agents' newest words and their totals (3 and 3), beside the owners' names (1) and which of the viewer's need somebody (2); then which Projects
// the named issues are on (at most ORDER_REPOS) and the orders shown (at most ORDERS_SHOWN), 4
// together, beside the people (1), which of the repositories the agents and the asks name the
// viewer reads (1), what the agents they lead asked them, in their words (1, only when one did),
// and the titles of what their goals name (1, only when one does). Somebody
// with no agents has 4 more, their own pull requests and repositories (./mine.ts), so never with the orders.

import { failureLine } from "@githost/lib/failure-line";
import * as ReadsClient from "@githost/repo/reads";
import { lessOver, toCheck } from "./answer";
import { SubrequestBudgetExceeded } from "../budget";
import { listRunners } from "../account/runners";
import { behindOf, type Behind } from "./behind";
import { agentsSaid, readsOf, type AgentSaid } from "./agents";
import {
  goalAnswered,
  goalNamed,
  doneSince,
  goalRefs,
  saidRefs,
  ledAsLeft,
  waitsSince,
  LEFT_SHOWN_MS,
  leftOf,
  openedReadable,
  pushedReadable,
  toMergeReadable,
  unaskedReadable,
  type Led,
} from "./led";
import { orderRepos, readOrders, type Orders } from "./order";
import { issuesReadable } from "./whose";
import { failingOf, type Failing } from "./failing";
import { readReady, type News } from "./ready";
import { visitSince } from "../inbox/read";
import { sinceWhen, type Back } from "./back";
import { people, type People } from "../repo/collab";
import { onOf } from "../account/ask-words.ts";
import { askedWords, NOTHING_ASKED } from "../account/asked-there.ts";
import { currentZone } from "../format";
import type { StuckTold } from "@githost/lib/stuck-words";
import { readStatusLinks } from "../status-links.ts";
import { goalWords, onlyRef, refKey } from "../status-refs.ts";
import { readVersion } from "../instance-version";
import * as HomeRest from "@githost/rest/home";
import {
  doneBeside,
  doneOf,
  askedBeside,
  jobsBeside,
  jobsOf,
  leftJobsOf,
  type LeftJob,
  type Done,
  type DoneJob,
} from "./done.ts";
import { toTryOf, type ToTry } from "./to-try.ts";
import {
  answeredInMessage,
  placesAsked,
  waitingOf,
  type WaitingRow,
} from "./waiting.ts";
import { stillOf, type Still } from "./still.ts";
import { withTheirs } from "./theirs.ts";
import type { Services } from "../services/request";

/** A read that failed, where the viewer should have had it: its section says so (githost#135). */
export const UNREAD = Symbol("unread");
export type Unread = typeof UNREAD;

/** `p`, or UNREAD where it failed. A spent budget isn't a failed read: it's a bug, and fails the page. */
export async function orUnread<T>(p: Promise<T>): Promise<T | Unread> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof SubrequestBudgetExceeded) throw e;
    console.error(failureLine("home: a read failed", e));
    return UNREAD;
  }
}

export interface Home {
  /**
   * What the agents the viewer answers for spent, in the viewer's days (@githost/rest/home): UNREAD where it
   * failed, null for an agent or a stranger, who answer for none. An owner that failed alone is in its `left_out`.
   */
  readonly totals: HomeRest.Home | Unread | null;
  /**
   * Which of the viewer's agents need somebody, in every organization they have some in (githost#157); UNREAD where
   * it failed, null for an agent or a stranger.
   */
  readonly needs: HomeRest.Needs | Unread | null;
  /** Everything that waits for the viewer, of what was read: their agents, and what their Inbox holds (./waiting.ts). */
  readonly waiting: readonly WaitingRow[];
  /** Agents' changes in their repositories that nobody has moved for an hour (./still.ts). */
  readonly still: Still;
  /** How many more of their agents wait: only the first of them are named to Home (githost#1124). */
  readonly waitingUnnamed: number;
  /** More may wait than those: the rest are on Notifications. */
  readonly waitingMore: boolean;
  /** On how many issues and pull requests something is unread for them, a mention or anything on one assigned to them, where nobody says they wait for an answer. */
  readonly mentioned: number;
  /** The newest of those, in the words that mention them. */
  readonly news: readonly News[];
  /** Everything asked of them was read, so nobody who waits is missing. */
  readonly waitingWhole: boolean;
  /** The logins of the accounts the viewer answers for: their own and the organizations they own. Their agents are the viewer's. */
  readonly owners: readonly string[];
  /** What waits for them in their Inbox couldn't be read, or not all of it: Home says so, never that nothing does. */
  readonly waitingUnread: boolean;
  /** Where "since" counts from: the start of their visit before this one; undefined on a first, UNREAD where it failed. */
  readonly seen: number | undefined | Unread;
  /** What the agents the viewer answers for said last, whoever spoke last first. */
  readonly agents: readonly AgentSaid[];
  /** The agents that answer to the viewer directly (./led.ts): a few, and whether there are more. */
  readonly led: Led & {
    /** The repositories their asks name that the viewer reads, by id: where each asked them. */
    readonly askedIn: ReadonlyMap<number, string>;
  };
  /** A read of the viewer's agents they're entitled to failed: Home says so, never that they're silent. */
  readonly agentsUnread: boolean;
  /** Agents may have spoken before this that Home didn't read (./agents.ts readBackTo); null where every one was read. */
  readonly readBackTo: number | null;
  /** The top of the order the work is in, or why there's none (./order.ts); UNREAD where it failed. */
  readonly orders: Orders | Unread;
  /** Their repositories, and those the work is in, whose default branch is failing (./failing.ts); UNREAD where it failed. */
  readonly failing: readonly Failing[] | Unread;
  /** What the viewer's agents finished since that they can use now (./to-try.ts), a few. */
  readonly toTry: readonly ToTry[];
  /** What's done of all the viewer asked for themselves, the last week's too, past what Home lists. */
  readonly yoursDone: readonly (Done | DoneJob)[];
  /** And what they asked for that ended without being done. */
  readonly yoursLeft: readonly LeftJob[];
  /** What else got done since, newest first: issues closed in repositories the viewer reads now, and what they asked for themselves: a few (./done.ts). */
  readonly done: readonly (Done | DoneJob)[];
  /** How many more got done than `done` and `toTry` show: 0 for none, null where there are some and nobody counted them. */
  readonly doneLeft: number | null;
  /** How much got done since, what's ready to use included, and whether there's more than was read. */
  readonly finished: {
    readonly count: number;
    /** Of those, how many were no issue, but something the viewer asked an agent for. */
    readonly jobs: number;
    readonly more: boolean;
  };
  /** The newest release fixing a security fault this githost has, for a site administrator; null for anyone else, or none, or unread. */
  readonly fix: string | null;
  /** The worst that a step stuck in this githost may mean to people, for a site administrator; null as `fix` is. */
  readonly stuck: StuckTold | null;
  /** Their computers with a githost-runner nobody should stay on; null for none, or unread, or an agent. */
  readonly behind: Behind | null;
  /** Names the agents' ids (and the rest Home read). */
  readonly who: People;
}

/** Which of the viewer's agents need somebody: their own Tenant, which every other tells, and the names. */
function needsOf(s: Services): Promise<HomeRest.Needs> {
  return s.withSeal(async (on) => {
    s.budget.spend("tenant needs");
    s.budget.spend("directory names of what needs them");
    return HomeRest.homeNeeds(await s.rest(on));
  });
}

/** What the owners' agents spent, in the viewer's days, and what got done: a call to each owner, and their names. */
function totalsOf(
  s: Services,
  owners: HomeRest.Owners,
  since: number,
): Promise<HomeRest.Home> {
  return s.withSeal(async (on) => {
    for (const id of owners.ids) s.budget.spend(`tenant home ${String(id)}`);
    s.budget.spend("directory owners' names");
    return HomeRest.home(
      await s.rest(on),
      currentZone() ?? null,
      owners,
      since,
    );
  });
}

/** The viewer's computers that shouldn't stay as they are. The newest githost-runner comes with what the header reads. */
async function readBehind(
  s: Services,
  viewer: string | null,
): Promise<Behind | null> {
  if (s.viewerId === null) return null;
  const { runner } = await s.signInInfo();
  if (runner === null || runner.needed === null) return null;
  return behindOf(
    await listRunners(s, { id: s.viewerId, login: viewer ?? "" }),
    runner,
    Date.now(),
  );
}

/** Home's reads: see the bounds above. */
export async function readHome(
  s: Services,
  viewer: string | null,
  admin: boolean,
  back: Back,
  /** Somebody opened it: false where the open page asks for itself again, which is nobody looking. */
  opened: boolean,
  /** This githost's own address, as the reader has it. */
  origin: string,
): Promise<Home> {
  const teams = readsOf(s);
  // A page left open all night asks again for itself, and still "since you last looked" is since they did (githost#746).
  const visit = opened ? orUnread(visitSince(s)) : Promise.resolve(undefined);
  /** When Home tells from: 0 where that's simply where things stand. */
  const from = visit.then(
    (v) =>
      sinceWhen(
        back,
        v === UNREAD ? undefined : v,
        currentZone(),
        Date.now(),
      ) ?? 0,
  );
  const [ready, seen, saying, totals, needs, version, behind] =
    await Promise.all([
      orUnread(readReady(s, viewer)),
      visit,
      // Whose agents (1), then their words, HOME_OWNERS at most; its own failures are its `unread`.
      teams.then((t) => agentsSaid(s, t, viewer)),
      // And beside the words, once the visit says where "since" is, one call to each owner and their
      // names: what they spent, and what a merge got done since.
      Promise.all([teams, from]).then(([t, since]) =>
        t.owners === null
          ? t.unread
            ? UNREAD
            : null
          : orUnread(totalsOf(s, t.owners, since)),
      ),
      teams.then((t) =>
        t.owners === null ? (t.unread ? UNREAD : null) : orUnread(needsOf(s)),
      ),
      // An administrator's alone (1): whether a security fix is waiting, and whether anything is stuck.
      admin ? orUnread(readVersion(s)) : null,
      // A person's alone (1): an agent has no computers.
      teams.then((t) =>
        t.owners === null ? null : orUnread(readBehind(s, viewer)),
      ),
    ]);
  const told = saying.agents;
  /** What waits for the viewer to merge, and what stands still: in their own repositories, and of their agents' in organizations'. */
  const changes = withTheirs(
    saying,
    needs === null || needs === UNREAD ? undefined : needs.changes,
  );
  const named = orderRepos(told);
  const answering = (await teams).owners;
  const owners =
    answering === null ? [] : [...answering.ids, ...answering.past];
  const lines = ready === UNREAD ? [] : ready.lines;
  const offers =
    totals === null || totals === UNREAD ? [] : totals.to_try.offers;
  // Where their agents asked them in a comment: those they lead, and those that somebody else started.
  const places = [
    ...[...saying.led.agents, ...saying.led.asked].flatMap(
      (a) => onOf(a.ask?.repoId ?? null, a.ask?.thing ?? null) ?? [],
    ),
    ...(needs === null || needs === UNREAD ? [] : placesAsked(needs)),
  ].filter(
    (on, k, all) =>
      all.findIndex(
        (x) =>
          x.repoId === on.repoId &&
          x.type === on.type &&
          x.number === on.number,
      ) === k,
  );
  /** The pull requests whose merge finished what's offered: whoever merged one themselves needn't be told of it first (githost#1085). */
  const closings =
    totals === null || totals === UNREAD ? [] : totals.done.closed;
  const askedFor =
    totals === null || totals === UNREAD ? [] : totals.asked_for.jobs;
  const askedLeft =
    totals === null || totals === UNREAD ? [] : totals.asked_for.left;
  const mergeOf = (o: (typeof offers)[number]): number | null =>
    o.pull_number ??
    closings.find(
      (c) =>
        c.repository_id === o.repository_id &&
        c.issue.number === o.issue.number,
    )?.pull_number ??
    null;
  const sent =
    needs === null || needs === UNREAD
      ? []
      : needs.agents.flatMap((a) => a.message_id ?? []);
  const [orders, who, readable, { asked, messages, answered }, links] =
    await Promise.all([
      orUnread(readOrders(s, named)),
      people(s, [
        ...owners,
        ...told.map((a) => a.agentId),
        ...offers.map((o) => o.author_id),
        ...askedFor.map((j) => j.agent_id),
        ...askedLeft.map((j) => j.agent_id),
        ...saying.led.finished.map((a) => a.agentId),
        ...saying.led.sentBack.map((a) => a.agentId),
        ...saying.led.asked.map((a) => a.agentId),
        ...changes.toMerge.flatMap((p) => [p.accountId, ...p.approvers]),
        ...changes.still.pulls.flatMap((p) => [p.accountId, ...p.on]),
        ...saying.led.away.flatMap((c) => [
          ...c.agents,
          ...(c.name === null && c.of !== null ? [c.of] : []),
        ]),
      ]),
      // The repositories the work is in: those the agents' words name, then those of what's ready. One
      // read says which the viewer reads, and whether each one's default
      // branch passes.
      orUnread(
        readableRepos(s, [
          ...new Set([
            // First, since the read takes only so many: which of theirs are failing, on anybody's mind or not.
            ...(totals === null || totals === UNREAD
              ? []
              : totals.failing.repository_ids),
            // What waits for them to merge it.
            ...changes.toMerge.map((p) => p.repoId),
            ...changes.still.pulls.map((p) => p.repoId),
            ...told.flatMap((a) => a.said?.issue?.repoId ?? []),
            // What one that has said nothing opened: its row says so in place of words.
            ...[...saying.led.agents, ...saying.led.asked].flatMap(
              (a) => a.opened?.repoId ?? [],
            ),
            // What one left open with nobody asked to look at it.
            ...saying.led.agents.flatMap((a) => a.unasked?.repoId ?? []),
            // Where one that says it's done, and gave nothing that shows it, last pushed.
            ...saying.led.agents.flatMap((a) => a.pushed?.repoId ?? []),
            // Where one they sent back has pushed since.
            ...saying.led.sentBack.flatMap((a) => a.pushed?.repoId ?? []),
            // Where an agent asked them in a comment: its row says where.
            ...saying.led.agents.flatMap((a) => a.ask?.repoId ?? []),
            ...places.map((on) => on.repoId),
            ...lines.flatMap((l) => l.repoId ?? []),
            ...(totals === null || totals === UNREAD
              ? []
              : totals.done.closed.map((c) => c.repository_id)),
            ...askedFor.flatMap((j) => j.issue?.repository_id ?? []),
            ...offers.map((o) => o.repository_id),
          ]),
        ]),
      ),
      // What those agents asked them, in their words, and what they've answered since: 1, and none where none did.
      // Without it, a row still says where it asked.
      askedWords(s, places, sent).catch(() => NOTHING_ASKED),
      // The titles of the issues their goals are, and of what they gave as showing one is done, whether what their
      // words name is done since, and what a merge left the viewer to do (githost#1084): 1, and none for none.
      readStatusLinks(
        s,
        [
          ...goalRefs([
            ...saying.led.agents,
            ...saying.led.finished,
            ...saying.led.sentBack,
            ...saying.led.asked,
          ]),
          ...saidRefs([
            ...saying.led.agents,
            ...saying.led.sentBack,
            ...saying.led.asked,
          ]),
          // What the rest that wait were asked for may be an issue, which its title says.
          ...[...saying.led.askedFor.values()].flatMap(
            ({ sentence }) => onlyRef(sentence) ?? [],
          ),
        ].map((issue) => ({ text: "", issue })),
        {
          leftSince: Date.now() - LEFT_SHOWN_MS,
          ids: [
            // Whether it can be merged now is its repository's to say.
            ...[...changes.toMerge, ...changes.still.pulls].map(
              ({ repoId, number }) => ({ repoId, number }),
            ),
            ...offers.flatMap((o) => {
              const number = mergeOf(o);
              return number === null
                ? []
                : [{ repoId: o.repository_id, number }];
            }),
            // What a row says its agent opened may be closed since.
            ...[...saying.led.agents, ...saying.led.asked].flatMap((a) =>
              a.said !== null || a.opened === null
                ? []
                : [{ repoId: a.opened.repoId, number: a.opened.number }],
            ),
            // And what one left open may be merged or answered since.
            ...saying.led.agents.flatMap((a) =>
              a.unasked === null
                ? []
                : [{ repoId: a.unasked.repoId, number: a.unasked.number }],
            ),
          ],
        },
      ),
    ]);
  // Unread, no issue is named: the words still show.
  const names =
    readable === UNREAD ? new Map<number, string>() : readable.names;

  const closed =
    totals === null || totals === UNREAD
      ? []
      : doneOf(totals.done.closed, names);
  const agentLogin = (id: number): string | undefined => {
    const { type, login } = who(id);
    return type === "Bot" ? login : undefined;
  };
  const theirs = jobsOf(askedFor, names, agentLogin, origin);
  const alone = jobsBeside(theirs, closed);
  // The last week's come too, for the list of all they asked for (./yours.ts): only what's since is news.
  const since = await from;
  const jobs = alone.filter((j) => j.at > since);
  const moreJobs =
    totals !== null &&
    totals !== UNREAD &&
    totals.asked_for.more &&
    alone.length === jobs.length;
  const done = askedBeside(closed, theirs);
  const toTry = toTryOf(
    offers,
    names,
    (id) => who(id).login,
    (o, repo) => {
      const number = mergeOf(o);
      return (
        number !== null &&
        links.get(refKey({ repo, number }))?.mergedByYou === true
      );
    },
  );
  // Listed too where a merge finished it, so whoever counts the list has the number the page says (githost#1086).
  const offeredAlone = toTry.filter(
    (t) => !done.some((d) => t.repo === d.repo && t.number === d.number),
  );
  const inMessage = new Map(
    needs === null || needs === UNREAD
      ? []
      : needs.agents.flatMap((a) => {
          const at = answeredInMessage(a, answered);
          return at === null ? [] : [[a.agent.id, at] as const];
        }),
  );
  const led = issuesReadable(saying.led.agents, names)
    .map((a) =>
      ledAsLeft(a, asked, s.viewerId, inMessage.get(a.agentId) ?? null),
    )
    // First, so a merge it has yet to hear of is named and says what it leaves as any other does.
    .map((a) => goalAnswered(a, links, s.viewerId, origin))
    .map((a) => ({
      ...goalNamed(a, links),
      since: doneSince(a.said, links),
      left: leftOf(a, links),
      opened: openedReadable(a.opened, names, links),
      unasked: unaskedReadable(a.unasked, names, links),
      pushed: pushedReadable(a.pushed, names),
    }));
  const finished = issuesReadable(saying.led.finished, names).map((a) => ({
    ...goalNamed(a, links),
    left: leftOf(a, links),
  }));
  const sentBack = issuesReadable(saying.led.sentBack, names).map((a) => ({
    ...goalNamed(a, links),
    since: doneSince(a.said, links),
    pushed: pushedReadable(a.pushed, names),
  }));
  const asking = issuesReadable(saying.led.asked, names)
    .map((a) =>
      goalAnswered(
        ledAsLeft(a, asked, s.viewerId, inMessage.get(a.agentId) ?? null),
        links,
        s.viewerId,
        origin,
      ),
    )
    // One that still waits for the viewer has its row among those that do.
    .filter((a) => waitsSince(a) === null && a.goal?.state !== "done")
    .map((a) => ({
      ...goalNamed(a, links),
      since: doneSince(a.said, links),
      opened: openedReadable(a.opened, names, links),
    }));
  const needing =
    needs === null || needs === UNREAD
      ? needs
      : lessOver(
          needs,
          new Set(
            // Nor is anything wrong with one that left its work for them to look at: that's what it waits for. Nor with a
            // lead whose helpers are at work: "left off" was taken for abandoned (githost#1164).
            led.flatMap((a) =>
              a.goal?.over === undefined &&
              a.unasked === null &&
              a.team !== "working"
                ? []
                : [a.agentId],
            ),
          ),
        );
  const waiting = waitingOf({
    led: led.map((a) => ({ ...a, login: who(a.agentId).login })),
    toMerge: toMergeReadable(changes.toMerge, names, links, Date.now()).map(
      (p) => ({
        ...p,
        who: who(p.accountId).login,
        by: p.approvers.map((id) => who(id).login),
      }),
    ),
    sentBack: new Set(sentBack.map((a) => who(a.agentId).login)),
    needs: needing === UNREAD ? null : needing,
    ready: lines,
    asked,
    said: new Map(
      told.flatMap((a) => (a.said === null ? [] : [[a.agentId, a.said]])),
    ),
    messages,
    answered,
    askedFor: new Map(
      [...saying.led.askedFor].map(([id, { sentence, byYou, setAt }]) => {
        const words = goalWords(sentence, links);
        return [
          id,
          {
            sentence: words,
            ...(words === sentence ? {} : { titled: true as const }),
            byYou,
            ...(setAt === undefined ? {} : { setAt }),
          },
        ] as const;
      }),
    ),
    names,
    links,
    origin,
    self: s.viewerId,
    reader: viewer ?? "",
  });
  return {
    totals,
    needs: needing,
    waiting,
    still: stillOf(changes.still, {
      names,
      links,
      login: (id) => who(id).login,
      waiting,
    }),
    waitingUnnamed:
      needs === null || needs === UNREAD
        ? 0
        : Math.max(
            0,
            needs.asks_count -
              needs.agents.filter((a) => a.need === "asks").length,
          ) + toCheck(needs).unnamed,
    waitingMore: ready !== UNREAD && ready.more,
    mentioned: ready === UNREAD ? 0 : ready.mentioned,
    news: ready === UNREAD ? [] : ready.news,
    waitingWhole: ready !== UNREAD && ready.whole,
    owners: owners.map((id) => who(id).login),
    waitingUnread: ready === UNREAD || ready.partial,
    seen,
    agents: issuesReadable(told, names),
    led: {
      ...saying.led,
      agents: led,
      finished,
      sentBack,
      asked: asking,
      askedIn: names,
    },
    agentsUnread: saying.unread,
    readBackTo: saying.readBackTo,
    orders,
    failing: readable === UNREAD ? UNREAD : readable.failing,
    toTry,
    yoursDone: [...done.filter((d) => d.asked !== undefined), ...alone],
    yoursLeft: leftJobsOf(askedLeft, agentLogin),
    ...doneBeside(
      done,
      jobs,
      toTry,
      totals !== null && totals !== UNREAD && (totals.done.more || moreJobs),
    ),
    finished: {
      count: offeredAlone.length + done.length + jobs.length,
      jobs: jobs.length,
      more:
        totals !== null &&
        totals !== UNREAD &&
        (totals.done.more || totals.to_try.more || moreJobs),
    },
    fix:
      version === null || version === UNREAD
        ? null
        : (version.newer.find((r) => r.urgent)?.version ?? null),
    stuck: version === null || version === UNREAD ? null : version.stuck,
    behind: behind === UNREAD ? null : behind,
    who,
  };
}

/**
 * Of `ids` (the first MAX_READABLE), the repositories the viewer reads now, each by its `owner/name`,
 * and those whose default branch is failing: one readable read, none for none.
 */
export async function readableRepos(
  s: Services,
  ids: readonly number[],
): Promise<{
  readonly names: ReadonlyMap<number, string>;
  readonly failing: readonly Failing[];
}> {
  if (ids.length === 0) return { names: new Map(), failing: [] };
  const found = await s.withSeal(async (on) => {
    s.budget.spend("repo reads readable");
    const { reads } = await s.rest(on);
    return ReadsClient.readable(reads, {
      names: [],
      ids: ids.slice(0, ReadsClient.MAX_READABLE),
    });
  });
  return {
    names: new Map(
      found.found.map((f) => [
        f.repo.repoId,
        `${f.repo.ownerLogin}/${f.repo.name}`,
      ]),
    ),
    failing: failingOf(found.found.map((f) => f.repo)),
  };
}

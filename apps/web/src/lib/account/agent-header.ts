// What an agent's header says (components/agents/AgentHeader.astro), the same on every page under its
// tabs: its own page's and one of its sessions'. From what the page read; it asks nothing itself.
import type { MachineNamed } from "../machine-view";
import {
  agentPath,
  ownCodespacePath,
  sessionAtPath,
  sessionsPath,
} from "../format.ts";
import { PROFILE_TABS } from "../nav.ts";
import * as Ending from "@githost/auth/ending";
import { onMachine } from "@githost/auth/machine";
import type * as Session from "@githost/auth/session";
import type { AgentSession, Budget, Runner } from "../sessions";
import {
  didntStartWords,
  asksNobody,
  saysToAll,
  heldView,
  heldOnWords,
  heldWords,
  neverTaken,
  type HeldWords,
} from "@githost/lib/held-words";
import {
  agentState,
  atRest,
  fundedRecently,
  needsAWay,
  offOf,
  restingSince,
  triesSooner,
  workingSince,
  type AgentState,
  MONTHLY,
  UNAVAILABLE,
} from "./agent-state.ts";
import type { AgentKeys } from "./agent-keys";
import {
  isOffline,
  type AwayComputer,
  type ClosedWindow,
  type LostComputer,
} from "./away-computer.ts";
import { WAKING_MS } from "./after-answer.ts";
import {
  restOnceDone,
  type RestClause,
  type RestShown,
  type SaidThere,
} from "./rest-words.ts";
import type {
  AgentHalt,
  AgentProfile,
  AgentRetired,
  ProfileSessions,
} from "./profile";
import type { Stands } from "@githost/lib/standing";
import { standsHere } from "./stands.ts";
import { wokenWhen } from "./woken-from.ts";

/** What the header needs of the agent, from auth's page read and its keys. */
export interface HeaderFacts extends Pick<
  AgentProfile,
  | "agent"
  | "name"
  | "revoked"
  | "siteAdmin"
  | "creator"
  | "chain"
  | "personRevoked"
  | "may"
  | "uses"
  | "written"
> {
  readonly goal: Pick<
    NonNullable<AgentProfile["goal"]>,
    "state" | "stateAt" | "setBy"
  > | null;
  /** Whether the viewer is told of its goal: false, `goal` is null and says nothing. */
  readonly goalKnown: boolean;
  /** It has never had a session here, one since let go included; false where that isn't the viewer's to know. */
  readonly neverRan: boolean;
  /**
   * Nothing shows it was ever at work, here or anywhere else (auth's `begun`): the first message from someone who
   * may start it does. False where that isn't the viewer's to know.
   */
  readonly unbegun: boolean;
  /** Its next start begins a new conversation, since somebody took it over since its last (auth's `afresh`). */
  readonly afresh: boolean;
  /** The person it answered to is no longer in the organization it's in, so it stopped; null otherwise. */
  readonly stopped: object | null;
  readonly halt: Pick<AgentHalt, "at" | "by"> | null;
  /** It's stopped, and the viewer isn't told by whom or why: only that it isn't available. */
  readonly unavailable: boolean;
  readonly retired: Pick<AgentRetired, "at"> | null;
  /** Why it rests with its goal unmet, for whoever reads its sessions; null for none known. */
  readonly resting: RestShown | null;
  /** A start held on its person, from its sessions' list (auth's `held`, as its home's row says it); null for none. */
  readonly machineHeld: Session.ListHeld | null;
  /** The next of the timers it set itself, from the same list; null for none. */
  readonly timer: Session.List["timer"];
  /** The subagents at work in its session, from the same list, for whoever reads its conversation; null for none. */
  readonly tasks: Session.List["tasks"];
  /** Its computer went offline under it, from the same list; null for none. */
  readonly lost: LostComputer | null;
  /** The Claude Code window it's asleep in, from the same list; null where it isn't in one, or githost doesn't say. */
  readonly window: ClosedWindow | null;
  /** The computer it's on is offline, from the same list; null where it isn't, or githost couldn't ask. */
  readonly offline: AwayComputer | null;
  readonly sessions: Pick<
    ProfileSessions,
    "sessions" | "compact" | "live" | "budget" | "yourLogin" | "waitsToStart"
  > | null;
}

/** The header's props, and what its page weighs its own acts by. */
export interface AgentHead {
  /** How it is and what it needs, as everywhere else (lib's standing.ts): the word in its header. Null where the viewer isn't told: never
   * that it has no session. */
  readonly stands: Stands<string> | null;
  /** Why it's resting, said beside "Resting" only: a turn under way has moved past it. */
  readonly resting: RestShown | null;
  /**
   * What it asked somebody in the turn it's still working on: whom, when and where. Its state goes on saying that it
   * works. Null where it asks nobody, and between turns, when the state says it waits for them.
   */
  readonly asksNow: {
    readonly login: string;
    readonly since: number;
    readonly asked: RestClause & {
      readonly message: string | null;
      readonly said: SaidThere | null;
    };
  } | null;
  /**
   * Whoever it asked wrote back, and it hasn't gone on: who, by login, and when. Said whatever holds it now. `unread`
   * where the page knows that it hasn't read that: having read it, it may still not have gone on (githost#157).
   */
  readonly wroteBack: {
    readonly login: string;
    readonly at: number;
    readonly unread: boolean;
  } | null;
  /**
   * The word that has it rest, or wait, with its goal open and nobody needed: when, and whether it was the viewer's
   * (githost#1067). Whoever set the goal is whose word counts; another reader is told only that it was written to.
   */
  readonly word: { readonly at: number; readonly yours: boolean } | null;
  /** A review it waited for is in, and it hasn't gone on: what the review said, and on what. Said whatever holds it now. */
  readonly reviewed: Extract<RestShown, { kind: "waiting" }>["reviewed"];
  readonly login: string;
  readonly short: string;
  readonly name: string | null;
  readonly state: AgentState;
  readonly viewer: string;
  readonly creator: string | null;
  readonly person: string | null;
  readonly org: string | null;
  readonly budget: Budget | null;
  readonly live: AgentSession | undefined;
  readonly newest: AgentSession | undefined;
  readonly uses: AgentKeys;
  /** Whether its next start runs on the viewer's own Claude login; undefined where its sessions aren't theirs to read. */
  readonly nextOnYourLogin: boolean | undefined;
  /** Its start waits on its computer, or gave up waiting: said in place of Working (heldOf). */
  readonly held: HeldShown | null;
  /** Its computer, where that has gone offline: what's written waits for that (waitsFor). */
  readonly offline: AwayComputer | null;
  /** The next of its own timers, where it can still come to it (timerOf). */
  readonly timer: TimerShown | null;
  /** What its subagents are on now (tasksOf); null for none. */
  readonly tasks: TasksShown | null;
  readonly owner: string;
  readonly labels: readonly { readonly text: string }[];
  readonly canAct: boolean;
  /**
   * What they write starts it if it has never been at work, and again after its session was ended: they may start it,
   * and not only as an administrator, whose message starts nothing (githost#813, githost#902).
   */
  readonly startsByWriting: boolean;
  /**
   * What they write wakes it when it's asleep: it answers to them, or has a budget of its own to wake on (the Inbox's
   * onlyOthers). An organization's other owners' words wait for its next turn where neither is so (githost#902).
   */
  readonly wakesByWriting: boolean;
  /** Fund… is offered: they add money to it, or, an agent, give it some of the budget they spend from. */
  readonly canFund: boolean;
  /** What they fund it with comes out of the budget they spend from (auth's `may.give`). */
  readonly fundsFromOwn: boolean;
  /** Whoever it answered to is no longer in its organization: nothing starts it until an owner takes it over. */
  readonly personLeft: boolean;
  /** Its next start begins a new conversation, since somebody took it over since its last. */
  readonly afresh: boolean;
  readonly halted: boolean;
  /** Stopped, for a viewer who isn't told more. */
  readonly unavailable: boolean;
  readonly revoked: boolean;
  readonly retired: boolean;
  readonly stateKnown: boolean;
  readonly mayRevoke: boolean;
  /** Retire… in More: for good, as auth's own check says (its person, its chain, its organization's owners, an administrator). */
  readonly mayRetire: boolean;
  readonly personRevoked: boolean;
  readonly mayRestore: boolean;
  /** They may only as a site administrator: the page asks why, and its owner is told. */
  readonly revokeAsAdmin: boolean;
  readonly restoreAsAdmin: boolean;
  readonly goalAt: string | null;
  /** When the state stops being so by itself (Waking, Starting), so an open page reads itself again; null for never. */
  readonly until: number | null;
}

/**
 * Who makes a restored agent's token when whoever restored it doesn't: an owner of its organization, or
 * its person, and nobody while its person's account is revoked.
 */
export function tokenMaker(
  head: Pick<AgentHead, "org" | "person" | "personRevoked">,
): string {
  if (head.org !== null) return `An owner of ${head.org} can make it one.`;
  if (head.person === null) return "Its person can make it one.";
  return head.personRevoked
    ? `Nobody can make it one while ${head.person}'s account is revoked.`
    : `${head.person} can make it one.`;
}

/** What restoring it gives whoever is asked to confirm it: its new token, or none. */
export function restoreGives(
  head: Pick<AgentHead, "org" | "person" | "personRevoked" | "viewer">,
): string {
  const shown = "It gets a new token, shown once";
  if (head.org !== null)
    return `${shown}, if you own ${head.org}. If you restore it as a site administrator, it comes back without one. ${tokenMaker(head)}`;
  return head.viewer === head.person
    ? `${shown}.`
    : `It comes back without a token. ${tokenMaker(head)}`;
}

/** The causes a start is refused for at once, each time, until a person changes what refuses it. */
const REFUSED: ReadonlySet<string> = new Set([
  "not-theirs",
  "no-key",
  "no-plugin",
  "no-githost",
]);

/**
 * Asleep with a wake asked for and not yet taken: Waking, since it can still fail. Once its runner takes
 * it, its session is starting, and it reads Working (agent-state.ts). Null: it isn't being woken.
 */
function waking(
  live: AgentSession | undefined,
  budget: Budget | null,
  now: number,
  sentAt: number | null,
): AgentState | null {
  if (live === undefined || live.state !== "asleep") return null;
  // Nothing wakes it until its account's limit for the month lifts (githost#739).
  if (live.asleepWhy !== null && MONTHLY.has(live.asleepWhy.cause)) return null;
  // Nor until somebody puts right what refused its last start: what was written since found the same (githost#835).
  if (live.asleepWhy !== null && REFUSED.has(live.asleepWhy.cause)) return null;
  // On a person's own machine with no runner, nothing githost does wakes it: what's sent waits there.
  if (onMachine(live.runner)) return null;
  // A message sent to it since it fell asleep wakes it, whether or not the wake is recorded yet: right
  // after you've written to it, it never reads as resting. Its session keeps the wake before this one, which
  // says nothing about this sleep (githost#200).
  const wokenAt =
    live.wokenAt !== null && live.wokenAt >= live.since
      ? live.wokenAt
      : sentAt !== null && sentAt >= live.since
        ? sentAt
        : null;
  if (
    wokenAt === null ||
    budget?.exhausted === true ||
    wokenWhen({ ...live, wokenAt }) !== "waking" ||
    now - wokenAt >= WAKING_MS
  )
    return null;
  return {
    state: "starting",
    label: "Waking",
    at: wokenAt,
    live: true,
    by: null,
    why: null,
    session: live.id,
    next: "none",
  };
}

/** When a page saying githost tries again is due another read: at the try, then once it's too late to be coming. */
const triedBy = (until: number | null, now: number): number | null =>
  until === null || until > now ? until : until + Ending.AGAIN_LATE_MS;

/**
 * The header of the agent `a` for `viewer`. What the viewer may do is auth's to say (`may`, each act's
 * own check); whether there's anything to do it to is weighed here. `fundedAt`: the viewer just funded
 * it, and its session was resumed (agent-state.ts).
 */
export function headerOf(
  a: HeaderFacts,
  viewer: {
    readonly id: number | null;
    readonly login: string;
  },
  at: {
    readonly fundedAt: number | null;
    readonly now: number;
    /** When the newest message to it that it hasn't read was sent: a wake the page knows of itself. */
    readonly sentAt?: number | null | undefined;
    /** Messages it hasn't read yet, by whom and when: one from whoever its idle goal waits for is the word it needed. */
    readonly unread?:
      | readonly { readonly from: string; readonly at: number }[]
      | undefined;
    /** Whether an agent below it is at work; absent where the page didn't read them. */
    readonly teamWorks?: boolean | undefined;
    /** It hasn't read the goal it has now; absent where the page doesn't know. */
    readonly goalUnread?: boolean | undefined;
  },
  /** Its owner's runners, as the page already read them (none where it didn't): whether its computer is off,
   * or full, and whose it is. */
  runners: readonly HeaderRunner[],
): AgentHead {
  const login = a.agent.login;
  const resting =
    a.goal?.state === "says_done" ? restOnceDone(a.resting) : a.resting;
  const short = a.agent.name;
  const isSelf = viewer.id === a.agent.id;
  const retired = a.retired !== null;
  const gone = retired || a.revoked;
  const { sessions, may, halt } = a;
  const personLeft = !gone && a.stopped !== null;
  const unavailable = !gone && a.unavailable;
  const live = sessions?.live;
  const budget = sessions?.budget ?? null;
  const newest = sessions?.sessions[0];
  const state =
    !gone && halt === null && !personLeft && a.lost === null
      ? waking(live, budget, at.now, at.sentAt ?? null)
      : null;
  const acts = sessions !== null && !isSelf && !retired;
  const own = agentState({
    compact: sessions?.compact ?? {
      state: "none",
      since: null,
      session: null,
    },
    newest,
    budget,
    gone: retired ? "Retired" : a.revoked ? "Revoked" : null,
    fundedAt: at.fundedAt,
    now: at.now,
    off: offOf(live, runners),
    lastOn:
      runners.find((r) => r.id === newest?.runner && r.kind === "local")
        ?.name ?? null,
    offMine: runners.some(
      (r) => r.id === live?.runner && r.owner === viewer.login,
    ),
    lost: a.lost,
    window: a.window === null ? null : { who: short, ...a.window },
    // With a goal and no session ever, it hasn't started: never "Not running", as if it had been (githost#583).
    unstarted: a.goal !== null && a.neverRan,
  });
  const held =
    gone || halt !== null || personLeft
      ? null
      : (heldOf(
          live,
          newest,
          runners,
          viewer.login,
          a.machineHeld?.lasts === true,
        ) ??
        // Its computer went offline without a word: `lost` says so, and whether it moves elsewhere.
        (a.lost !== null && a.machineHeld?.reason === "offline"
          ? null
          : askedOf(
              live,
              a.machineHeld,
              viewer.id,
              a.chain.at(-1) ?? a.creator,
            )));
  // Stopped (githost#146) is the agent's own state, whatever its machine is doing: "Stopped by <who> ·
  // <when>", and nothing else, until it's started again; revoked or retired since, that's what it is.
  const shown: AgentState =
    state ??
    (!gone && (halt !== null || personLeft)
      ? {
          state: "none",
          label: "Stopped",
          at: halt?.at ?? null,
          live: false,
          by: halt?.by ?? null,
          why: null,
          session: null,
          next: "none",
        }
      : unavailable
        ? {
            state: "none",
            label: UNAVAILABLE,
            at: null,
            live: false,
            by: null,
            why: null,
            session: null,
            next: "none",
          }
        : a.unbegun && !gone
          ? { ...own, unbegun: true as const }
          : own);
  const { goal } = a;
  const person = a.chain.at(-1) ?? a.creator;
  const written =
    goal !== null &&
    (at.unread ?? []).some(
      ({ from, at: wroteAt }) =>
        wroteAt >= goal.stateAt && (from === goal.setBy || from === person),
    );
  const stateKnown =
    sessions !== null || gone || halt !== null || personLeft || unavailable;
  const stands = !stateKnown
    ? null
    : standsHere(
        {
          retired: a.retired,
          revoked: a.revoked,
          unavailable,
          halt,
          personLeft,
          goal:
            goal === null
              ? a.goalKnown
                ? null
                : undefined
              : {
                  state: goal.state,
                  setBy: goal.setBy,
                  since: goal.stateAt,
                },
          resting,
          sessions:
            sessions === null
              ? null
              : { live, newest, budget, waitsToStart: sessions.waitsToStart },
          neverRan: a.neverRan || a.unbegun,
          lost: a.lost,
          held,
          wakingSince:
            state?.at ??
            // Funded, it's on its way up until a turn has begun since.
            (fundedRecently(at.fundedAt, at.now) &&
            ((live === undefined ? null : workingSince(live)) ?? 0) <
              (at.fundedAt ?? 0)
              ? at.fundedAt
              : null),
          // As its row has it: only from whoever set the goal, or heads its chain.
          writtenSince: written || a.written !== null ? true : undefined,
          teamWorks: at.teamWorks,
          unread: at.goalUnread,
          person,
          viewer: viewer.login,
        },
        at.now,
      );
  const head = {
    stands,
    login,
    short,
    name:
      a.name !== null && a.name !== login && a.name !== short ? a.name : null,
    state: {
      ...shown,
      ...(held !== null
        ? { held: { didnt: held.didnt } }
        : a.offline !== null
          ? { offline: { called: a.offline.called, elsewhere: true } }
          : {}),
    },
    viewer: viewer.login,
    creator: a.creator,
    person: a.chain.at(-1) ?? a.creator,
    org: a.agent.ownerType === "Organization" ? a.agent.owner : null,
    budget,
    live,
    newest,
    uses: a.uses,
    nextOnYourLogin: sessions?.yourLogin,
    held,
    offline: a.offline,
    timer: gone || halt !== null || personLeft ? null : timerOf(a.timer, shown),
    tasks: tasksOf(a.tasks, login, live, shown),
    owner: a.agent.owner,
    labels: a.siteAdmin ? [{ text: "Administrator" }] : [],
    // Whoever may steer it may do all four today, so one flag.
    canAct: acts && (may.goal || may.start || may.wake || may.stop),
    startsByWriting: acts && may.start && !may.startAsAdmin,
    wakesByWriting:
      a.chain.includes(viewer.login) || (budget?.budget ?? null) !== null,
    canFund: acts && (may.fund || may.give),
    fundsFromOwn: acts && !may.fund && may.give,
    halted: halt !== null || personLeft,
    personLeft,
    afresh: a.afresh,
    unavailable,
    revoked: a.revoked,
    retired,
    stateKnown,
    mayRevoke: !isSelf && !gone && may.revoke,
    // Revoked too: retiring it is how its person gets what it left without letting it run again (githost#846).
    mayRetire: !isSelf && !retired && may.retire,
    // Said to those who may revoke it: to the rest, it's revoked.
    personRevoked: a.personRevoked && may.revoke,
    // Revoked and not retired: Restore… for its person, an owner of its organization or a site
    // administrator (only an administrator where one revoked it), as auth's own check says.
    mayRestore: !isSelf && !retired && a.revoked && may.restore,
    revokeAsAdmin: may.revokeAsAdmin,
    restoreAsAdmin: may.restoreAsAdmin,
    // Its goal, known, is changed under its goal line on the overview (GoalForms), asleep or not.
    goalAt:
      a.goal !== null && may.goal && !isSelf
        ? `${agentPath(login)}?goal=1#goal`
        : null,
  };
  // Said only between turns, asleep or still up, and the header saying so ("Resting", never
  // Waking or a stop): a turn under way has moved past the rest it last said.
  const rested =
    sessions?.compact.state === "asleep" || restingSince(live) !== null;
  // On a computer that's off, too: what it asked, or waits for, is as true there.
  const off = head.state.state === "asleep" && head.state.next === "none";
  // With no session, what it asked in a message still waits for them (githost#1017).
  const asksWithNone = live === undefined && stands?.is === "asking";
  const between =
    asksWithNone ||
    ((atRest(head.state) || (off && head.state.limited !== true)) &&
      head.state.trying !== true &&
      head.state.lost === undefined &&
      rested);
  const until =
    head.state.lost !== undefined
      ? head.state.lost.movesAt
      : head.state.trying === true
        ? triedBy(head.state.until ?? null, at.now)
        : head.state.at === null
          ? null
          : (state ?? null) !== null
            ? head.state.at + WAKING_MS
            : null;
  const back =
    rested && head.state.live && resting?.kind === "waiting"
      ? resting.wroteBack
      : null;
  // Having said since that its goal is done, it has gone on from that review: a review that sends it back takes the claim
  // away (githost#981).
  const reviewed =
    rested &&
    head.state.live &&
    resting?.kind === "waiting" &&
    a.goal?.state !== "says_done"
      ? resting.reviewed
      : null;
  const wroteBack =
    back === null
      ? null
      : {
          ...back,
          unread: at.unread?.some((m) => m.from === back.login) === true,
        };
  // Beside what it waits for of the viewer, or that they wrote back, it would say the same twice.
  const word =
    a.written !== null &&
    a.written.at !== null &&
    wroteBack === null &&
    stands !== null &&
    (stands.is === "resting" || stands.is === "waiting") &&
    stands.who !== viewer.login
      ? { at: a.written.at, yours: a.goal?.setBy === viewer.login }
      : null;
  if (!between)
    return {
      ...head,
      resting: null,
      asksNow: asksNowOf(resting, head.state, live),
      wroteBack,
      word,
      reviewed,
      until,
    };
  // It said whose answer it can't go on without: that, never "Resting".
  const asking = resting?.kind === "waiting" ? resting.asking : null;
  return {
    ...head,
    resting,
    asksNow: null,
    wroteBack,
    word,
    reviewed,
    until,
    state:
      asking === null
        ? // Their words or their review wait for it, so it isn't resting, and nothing says it's at work on them.
          wroteBack === null && reviewed === null
          ? head.state
          : { ...head.state, state: "waiting", label: undefined, at: null }
        : {
            ...head.state,
            state: "asking",
            label: `Waiting for ${asking === viewer.login ? "you" : asking}`,
            // Since it asked, whatever its session has done meanwhile.
            at: resting?.since ?? head.state.at,
          },
  };
}

/**
 * What it has asked in the turn it's in. Only what it asked since that turn began: whoever it asked before may have
 * answered in the agent's own window, which githost doesn't hear of, and that answer is what began this turn.
 */
function asksNowOf(
  resting: RestShown | null,
  state: AgentState,
  live: AgentSession | undefined,
): AgentHead["asksNow"] {
  const turn = live === undefined ? null : workingSince(live);
  if (
    turn === null ||
    !state.live ||
    state.state !== "running" ||
    state.question !== undefined ||
    resting?.kind !== "waiting" ||
    resting.asking === null ||
    resting.asked === null ||
    resting.asked.since < turn
  )
    return null;
  const { since, ...asked } = resting.asked;
  return { login: resting.asking, since, asked };
}

/** What an agent's subagents are on now, as its header and its program's page say it (githost#884). */
export interface TasksShown {
  readonly count: number;
  /** Those at work the longest, each with where its conversation has it started. */
  readonly longest: readonly {
    readonly words: string;
    readonly at: number;
    readonly href: string;
  }[];
  /** How many more there are. */
  readonly more: number;
}

/** The subagents `login`'s session has at work, while it's up and its state says nothing else is the matter. */
export function tasksOf(
  tasks: Session.List["tasks"],
  login: string,
  live: Pick<AgentSession, "id"> | undefined,
  state: Pick<AgentState, "live" | "state">,
): TasksShown | null {
  if (
    tasks === null ||
    live === undefined ||
    !state.live ||
    !(state.state === "running" || atRest(state))
  )
    return null;
  const { count, longest } = tasks;
  return {
    count,
    longest: longest.map(({ words, at }) => ({
      words,
      at,
      href: sessionAtPath(login, live.id, at, "helper"),
    })),
    more: count - longest.length,
  };
}

/** An agent's own next timer, as its header says it (githost#861). */
export interface TimerShown {
  readonly at: number;
  /** Resting, it's brought back then. Working, or in a window githost can't wake, the timer is only set. */
  readonly wakes: boolean;
  /** "every hour", or "repeating" where nothing says it in words; null for one that comes once. */
  readonly every: string | null;
  /** What it's to do then, in its own words; null where they aren't the viewer's to read. */
  readonly words: string | null;
  /** How many more it has. */
  readonly more: number;
}

/** Claude Code says a schedule in words, or as the cron itself where it has none for it ("40 5-23/2 * * *"). */
const inWords = (every: string): string =>
  /^[\d*]/.test(every)
    ? "repeating"
    : every.charAt(0).toLowerCase() + every.slice(1);

/** The timer an agent in this state shows: none once it has no session, since nothing comes of one then. */
export function timerOf(
  timer: Session.List["timer"],
  state: Pick<AgentState, "live" | "state">,
): TimerShown | null {
  if (timer === null || !state.live) return null;
  const { dueAt, words, repeats, every, wakes, more } = timer;
  return {
    at: dueAt,
    wakes: wakes && state.state !== "running" && state.state !== "starting",
    every: repeats ? inWords(every) : null,
    words: words === null || words.trim() === "" ? null : words,
    more,
  };
}

/**
 * When it reads what's written to it now, or what that waits for: said by its box, before anyone expects an
 * answer, in the words a list's box has (spoke-words.ts whenRead). Null where the page doesn't know, or says
 * why it isn't working beside it. `canMove` false: waiting for its computer, there's nowhere else it could go.
 */
export function waitsFor(
  h: Pick<
    AgentHead,
    | "halted"
    | "personLeft"
    | "unavailable"
    | "budget"
    | "startsByWriting"
    | "wakesByWriting"
    | "short"
    | "state"
    | "stateKnown"
    | "held"
    | "offline"
    | "wroteBack"
    | "viewer"
    | "person"
  >,
  canMove = true,
  /** Where its first words start it (where.ts startsWhere); null where the page doesn't know. */
  startsOn: string | null = null,
  /** What its reader sent before was refused a start, for a reason that may still stand: sending tries, and promises nothing. */
  refused = false,
): string | null {
  if (h.personLeft)
    return `${h.short} reads this once somebody has taken ${h.short} over and started it.`;
  if (h.halted) return `${h.short} reads it when it's started again.`;
  if (h.unavailable) return `${h.short} isn't available now, so it waits.`;
  // Said before they send: a start spends its budget (githost#813). Its first start may have failed, and this tries again.
  if (h.state.unbegun === true) {
    if (!h.startsByWriting)
      return `${h.short} hasn't started yet. It reads this once it's started.`;
    if (h.state.noWay === true)
      return `${needsAWay(h.short)} Send this, and ${h.short} starts by itself once that's set up.`;
    return h.budget?.exhausted === true
      ? `${h.short} hasn't started yet, and its budget is spent. It reads this once it's funded and started.`
      : refused
        ? `${h.short} hasn't started yet. Sending this tries again.`
        : `${h.short} hasn't started yet. Sending this starts it${startsOn === null ? "" : ` ${startsOn}`}.`;
  }
  // A start held for a machine: on no step yet, and it reads what's sent as it starts.
  if (h.held !== null)
    return h.held.didnt
      ? `${h.short} reads this when it's started again.`
      : h.held.offOn !== undefined
        ? `${h.short} reads this once ${h.held.offOn} is back.`
        : `${h.short} reads this once it starts.`;
  if (h.state.went !== undefined)
    return `${h.short} reads this once it's started again.`;
  if (h.state.windowEnded === true)
    return `${h.short}'s session has ended. It reads this once somebody types in its Claude Code window, or starts it.`;
  // Out of budget and out of Claude usage look alike; only one of them waits for money (githost#470).
  if (h.state.state === "exhausted")
    return h.state.next !== "wait"
      ? `${h.short} reads it once it's funded.`
      : h.viewer === h.person
        ? // What its person writes has it try once, whatever date Claude gave (auth's personAskedSince).
          `Once you send this, ${h.short} tries Claude again. If its usage isn't back yet, it reads this when it is.`
        : `${h.short} reads it once its Claude usage is back.`;
  if (h.state.next === "renew")
    return `${h.short} reads this once it's renewed.`;
  if (h.state.unheard !== undefined)
    return `${h.short} isn't getting messages now, so it waits.`;
  if (h.state.question !== undefined && !h.state.question.asleep)
    // Waiting for a sign-in, it asked nobody anything: what's written waits for the sign-in too (githost#639).
    return `${h.short} reads this once ${h.state.question.signIn ? (h.state.question.mine ? "you've signed in to Claude on its computer" : "somebody has signed in to Claude on its computer") : h.state.question.mine ? "you've answered its question" : "its question is answered"}.`;
  if (h.state.lost !== undefined)
    return `${h.short} reads this when ${h.state.lost.called} is back${canMove ? ", or when it starts somewhere else" : ""}.`;
  if (h.state.trying === true) return triesSooner(h.short);
  if (h.state.sendWaits === true)
    return `${h.short} reads this once it's started again.`;
  if (!h.stateKnown || h.state.why !== null) return null;
  // Somebody ended its session: a message starts it again, and it spends from then on, so it's said before they send (githost#902).
  if (h.state.state === "none" && h.state.by !== null)
    return !h.startsByWriting
      ? `${h.short} reads this once it's started again.`
      : h.budget?.exhausted === true
        ? `${h.short}'s budget is spent. It reads this once it's funded and started again.`
        : refused
          ? `${h.short}'s session has ended. Sending this tries to start it again.`
          : `${h.short}'s session has ended. Sending this starts it again.`;
  // Asleep, woken and not started, or at work as githost last heard: its computer isn't there to read it (githost#926).
  if (h.offline !== null)
    return `${isOffline(h.offline, `${h.short}'s`)}. ${h.short} reads this once ${h.offline.called} is back${canMove ? ", or when it starts somewhere else" : ""}.`;
  // Answered, and not yet read: this goes with it.
  if (h.state.state === "waiting" && h.wroteBack?.unread === true)
    return `${h.short} hasn't read that answer yet. It reads this with it.`;
  if (h.state.begins === true)
    return `${h.short} is starting. It reads this once it has.`;
  if (h.state.state === "running")
    return `${h.short} reads this after the step it's on.`;
  if (h.state.state === "starting")
    return `${h.short} is waking. It reads this as it starts.`;
  return h.state.state === "done"
    ? `${h.short} is resting. ${h.wakesByWriting ? "This brings it back." : "It reads this in its next turn."}`
    : null;
}

/** Its tabs, on a page of its own under them: one of its sessions, or its messages. */
export const tabsUnder = (
  login: string,
  current: "overview" | "sessions" | null,
) => [
  ...PROFILE_TABS.map((t) => ({
    label: t.label,
    href:
      t.key === "overview"
        ? agentPath(login)
        : `${agentPath(login)}?tab=${t.key}`,
    icon: t.icon,
    current: t.key === current,
    count: null,
  })),
  {
    label: "Sessions",
    href: sessionsPath(login),
    icon: "history" as const,
    current: current === "sessions",
    count: null,
  },
];

/** What the header reads of a runner: whether it's on, how full, and whose. */
export type HeaderRunner = Pick<
  Runner,
  "id" | "name" | "kind" | "online" | "capacity" | "owner" | "cannotStart"
> & {
  readonly sessions: readonly unknown[];
};

/** A start that waits on its computer, or gave up waiting, in settings-pages' words (lib/where.ts). */
export interface HeldShown {
  readonly words: HeldWords;
  /** It waits on the viewer: their own computer is off. */
  readonly yours: boolean;
  /** Whom it waits for, by login: null where that's nobody the viewer is told of. */
  readonly who: string | null;
  /**
   * What has it start: `somebody` putting right what holds it, `itself`, for room or a setup that ends, or `access`,
   * which its codespace's repository's owners took back and only they give.
   */
  readonly waitsOn: "somebody" | "itself" | "access";
  /** It gave up: no computer took it within 15 minutes. */
  readonly didnt: boolean;
  /** The codespace its line names, linked where the next step is taken: its own page, on its terminal. */
  readonly place?: { readonly name: string; readonly href: string } | undefined;
  /** A limit for the month keeps the codespace asleep: the page asks which, and who can raise it. */
  readonly limited?: true | undefined;
  /** The viewer's own codespace it waits in, which is locked: pressing for it puts it back as it was. */
  readonly putBack?: MachineNamed | undefined;
  /** It's asleep on this computer, which is off, and goes on there: what's sent is read once it's back. */
  readonly offOn?: string | undefined;
  /** It waits however long that takes, so there's a way to call it off (githost/githost#1156). */
  readonly lasts?: true | undefined;
  /** It waits for room where its conversation is: whoever may start it can have it on githost now, without that. */
  readonly elsewhere?: "githost" | undefined;
}

/**
 * Whether its start waits on a computer that's off, full or where no agent can start now, from the runners the page already read
 * (githost#666): its live session starting, not yet taken, on one of its owner's computers. Or whether its last
 * start gave up, never taken (repo's runner queue, `never-taken`). A codespace's held start comes from its
 * person's ask instead (askedOf). `lasts`: that hold says its start waits however long it takes.
 */
export function heldOf(
  live: AgentSession | undefined,
  newest: AgentSession | undefined,
  runners: readonly HeaderRunner[],
  viewer: string,
  lasts = false,
): HeldShown | null {
  if (live !== undefined) {
    // Starting, not taken yet: `queued` is another wait, for a place among its owner's agents.
    if (live.state !== "starting") return null;
    const r = runners.find((x) => x.id === live.runner);
    if (r === undefined || r.kind !== "local") return null;
    const mine = r.owner === viewer;
    if (!r.online)
      return {
        words: heldWords({
          on: "computer",
          name: r.name,
          waits: "offline",
          mine,
          lasts,
        }),
        yours: mine,
        who: r.owner,
        waitsOn: "somebody",
        didnt: false,
        ...(lasts ? { lasts } : {}),
      };
    if (r.cannotStart !== null)
      return {
        words: heldWords({
          on: "computer",
          name: r.name,
          waits: r.cannotStart,
          mine,
        }),
        yours: mine,
        who: r.owner,
        waitsOn: "somebody",
        didnt: false,
      };
    if (r.sessions.length >= r.capacity)
      return {
        words: heldWords({
          on: "computer",
          name: r.name,
          waits: "full",
          running: r.sessions.length,
          capacity: r.capacity,
          back: live.resumes !== null,
        }),
        yours: false,
        who: null,
        waitsOn: "itself",
        didnt: false,
        ...(live.resumes === null ? {} : { elsewhere: "githost" }),
      };
    return null;
  }
  // Its last start failed, and the reason is repo's: no computer took it (sessions.ts shownState, endedDetail).
  if (
    newest === undefined ||
    newest.state !== "ended" ||
    newest.endedWhy?.startsWith("failed") !== true
  )
    return null;
  const ended = Ending.endedOf(
    newest.endedWhy,
    newest.endedBy,
    null,
    newest.place,
    newest.stopCause,
  );
  if (!neverTaken(ended?.detail ?? null)) return null;
  const r = runners.find((x) => x.id === newest.runner);
  return {
    words: didntStartWords(
      r?.name ?? "its computer",
      r !== undefined && r.owner === viewer,
    ),
    yours: false,
    who: null,
    waitsOn: "somebody",
    didnt: true,
  };
}

/**
 * A start held on its person, from the hold its sessions' list carries (githost/program#474): their codespace
 * not ready for it, or their computer off where the page has no runners to read. To that person, settings-pages'
 * words, with what to do; auth names the machine to them alone. To anyone else above it, only that it waits on
 * them: the machine and why are theirs. An organization's computer auth names to them all, and it's nobody's in
 * particular (githost#763). One that's full waits for room, which is nobody's to give, as a setup's end is.
 */
export function askedOf(
  live: AgentSession | undefined,
  held: Session.ListHeld | null,
  viewerId: number | null,
  person: string | null,
): HeldShown | null {
  if (live === undefined || held === null) return null;
  const mine = held.person === viewerId;
  const machine = mine || held.on === "computer" ? held.machine : null;
  const words = heldOnWords({
    on: held.on,
    reason: held.reason,
    name: machine?.displayName ?? null,
    person,
    mine,
    asleep: live.state === "asleep",
    lasts: held.lasts,
  });
  const nobodys = asksNobody(held.reason);
  const waitsOn = saysToAll(held.reason)
    ? "itself"
    : nobodys
      ? "access"
      : "somebody";
  // An organization's computer waits for nobody in particular, so for nobody by name.
  const who = !nobodys && (mine || machine === null) ? person : null;
  if (machine === null)
    return { words, yours: false, who, waitsOn, didnt: false };
  const name = machine.displayName;
  return {
    words,
    yours: mine && !nobodys,
    who,
    waitsOn,
    didnt: false,
    ...(held.reason === "offline" && live.state === "asleep"
      ? { offOn: name }
      : {}),
    ...(held.reason === "limit" ? { limited: true } : {}),
    ...(mine && held.reason === "locked" ? { putBack: machine } : {}),
    ...(held.on === "codespace" && !asksNobody(held.reason)
      ? {
          place: {
            name,
            href: ownCodespacePath(machine.name) + heldView(held.reason),
          },
        }
      : {}),
  };
}

// What an agent's header says (components/agents/AgentHeader.astro), the same on every page under its
// tabs: its own page's and one of its sessions'. From what the page read; it asks nothing itself.
import { agentPath, sessionsPath } from "../format.ts";
import { PROFILE_TABS } from "../nav.ts";
import type { AgentSession, Budget } from "../sessions";
import {
  agentState,
  offOf,
  REACH,
  restingSince,
  type AgentState,
} from "./agent-state.ts";
import type { AgentKeys } from "./agent-keys";
import type { RestShown } from "./rest-words";
import type { AgentHalt, AgentProfile, ProfileSessions } from "./profile";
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
> {
  readonly goal: object | null;
  readonly halt: Pick<AgentHalt, "at" | "by"> | null;
  /** It's stopped, and the viewer isn't told by whom or why: only that it isn't available. */
  readonly unavailable: boolean;
  readonly retired: object | null;
  /** Why it rests with its goal unmet, for whoever reads its sessions; null for none known. */
  readonly resting: RestShown | null;
  readonly sessions: Pick<
    ProfileSessions,
    "sessions" | "compact" | "live" | "budget" | "yourLogin"
  > | null;
}

/** The header's props, and what its page weighs its own acts by. */
export interface AgentHead {
  /** Why it's resting, said beside "Done for now" only: a turn under way has moved past it. */
  readonly resting: RestShown | null;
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
  readonly owner: string;
  readonly labels: readonly { readonly text: string }[];
  readonly canAct: boolean;
  /** Fund… is offered: they add money to it, or, an agent, give it some of the budget they spend from. */
  readonly canFund: boolean;
  /** What they fund it with comes out of the budget they spend from (auth's `may.give`). */
  readonly fundsFromOwn: boolean;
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
  readonly goalAt: string | null;
  /** When the state stops being so by itself (Waking, Starting), so an open page reads itself again; null for never. */
  readonly until: number | null;
}

/** How long a wake nothing has taken still reads as Waking, before Wake is offered again. */
const WAKING_MS = 2 * 60_000;

/**
 * Asleep with a wake asked for and not yet taken: Waking, since it can still fail. Once its runner takes
 * it, its session is starting, and it reads Working (agent-state.ts). Null: it isn't being woken.
 */
function waking(
  live: AgentSession | undefined,
  budget: Budget | null,
  now: number,
): AgentState | null {
  if (
    live === undefined ||
    live.state !== "asleep" ||
    live.wokenAt === null ||
    budget?.exhausted === true ||
    wokenWhen(live) !== "waking" ||
    now - live.wokenAt >= WAKING_MS
  )
    return null;
  return {
    state: "starting",
    label: "Waking",
    at: live.wokenAt,
    live: true,
    by: null,
    why: null,
    session: live.id,
    next: "none",
  };
}

/**
 * Its session was ended by someone, and one of those it answers to has written to it since: auth
 * starts it again for that (session-ops.ts wakeCanceled), so it reads Starting, with nothing to press,
 * for as long as being reached takes at worst. Past that it didn't start, and the state says so again.
 */
function starting(
  ended: AgentState,
  budget: Budget | null,
  toldAt: number | null,
  now: number,
): AgentState | null {
  if (
    ended.label !== "Session ended" ||
    ended.live ||
    ended.by === null ||
    ended.at === null ||
    budget?.exhausted === true ||
    toldAt === null ||
    toldAt <= ended.at ||
    now - toldAt >= REACH.worstMs
  )
    return null;
  return {
    state: "starting",
    label: "Starting",
    at: toldAt,
    live: true,
    by: null,
    why: null,
    session: null,
    next: "none",
  };
}

/**
 * The header of the agent `a` for `viewer`. What the viewer may do is auth's to say (`may`, each act's
 * own check); whether there's anything to do it to is weighed here. `fundedAt`: the viewer just funded
 * it, and its session was resumed (agent-state.ts). `toldAt`: when someone it answers to last wrote to
 * it what it hasn't heard, where the page reads that.
 */
export function headerOf(
  a: HeaderFacts,
  viewer: { readonly id: number | null; readonly login: string },
  at: {
    readonly fundedAt: number | null;
    readonly toldAt?: number | null;
    readonly now: number;
  },
  /** Its owner's runners, as the page already read them (none where it didn't): whether its computer is off. */
  runners: Parameters<typeof offOf>[1],
): AgentHead {
  const login = a.agent.login;
  const short = a.agent.name;
  const isSelf = viewer.id === a.agent.id;
  const retired = a.retired !== null;
  const gone = retired || a.revoked;
  const { sessions, may, halt } = a;
  const unavailable = !gone && a.unavailable;
  const live = sessions?.live;
  const budget = sessions?.budget ?? null;
  const newest = sessions?.sessions[0];
  const state = !gone && halt === null ? waking(live, budget, at.now) : null;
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
  });
  const standing = starting(own, budget, at.toldAt ?? null, at.now) ?? own;
  const head = {
    login,
    short,
    name:
      a.name !== null && a.name !== login && a.name !== short ? a.name : null,
    // Stopped (githost#146) is the agent's own state, whatever its machine is doing: "Stopped by <who> ·
    // <when>", and nothing else, until it's started again; revoked or retired since, that's what it is.
    state:
      state ??
      (!gone && halt !== null
        ? {
            state: "none",
            label: "Stopped",
            at: halt.at,
            live: false,
            by: halt.by,
            why: null,
            session: null,
            next: "none",
          }
        : unavailable
          ? {
              state: "none",
              label: "Not available",
              at: null,
              live: false,
              by: null,
              why: null,
              session: null,
              next: "none",
            }
          : standing),
    viewer: viewer.login,
    creator: a.creator,
    person: a.chain.at(-1) ?? a.creator,
    org: a.agent.ownerType === "Organization" ? a.agent.owner : null,
    budget,
    live,
    newest,
    uses: a.uses,
    nextOnYourLogin: sessions?.yourLogin,
    owner: a.agent.owner,
    labels: a.siteAdmin ? [{ text: "Administrator" }] : [],
    // Whoever may steer it may do all four today, so one flag.
    canAct: acts && (may.goal || may.start || may.wake || may.stop),
    canFund: acts && (may.fund || may.give),
    fundsFromOwn: acts && !may.fund && may.give,
    halted: halt !== null,
    unavailable,
    revoked: a.revoked,
    retired,
    stateKnown: sessions !== null || gone || halt !== null || unavailable,
    mayRevoke: !isSelf && !gone && may.revoke,
    mayRetire: !isSelf && !gone && may.retire,
    // Said to those who may revoke it: to the rest, it's revoked.
    personRevoked: a.personRevoked && may.revoke,
    // Revoked and not retired: Restore… for its person, an owner of its organization or a site
    // administrator (only an administrator where one revoked it), as auth's own check says.
    mayRestore: !isSelf && !retired && a.revoked && may.restore,
    // Its goal, known, is changed under its goal line on the overview (GoalForms), asleep or not.
    goalAt:
      a.goal !== null && may.goal && !isSelf
        ? `${agentPath(login)}?goal=1#goal`
        : null,
  };
  // Said only between turns, asleep or still up, and the header saying so ("Done for now", never
  // Waking or a stop): a turn under way has moved past the rest it last said.
  const between =
    head.state.state === "done" &&
    (sessions?.compact.state === "asleep" || restingSince(live) !== null);
  const until =
    head.state.at === null
      ? null
      : head.state === state
        ? head.state.at + WAKING_MS
        : head.state === standing && standing !== own
          ? head.state.at + REACH.worstMs
          : null;
  if (!between) return { ...head, resting: null, until };
  // It said whose answer it can't go on without: that, never "Done for now".
  const asking = a.resting?.kind === "waiting" ? a.resting.asking : null;
  return {
    ...head,
    resting: a.resting,
    until,
    state:
      asking === null
        ? head.state
        : {
            ...head.state,
            state: "asking",
            label: `Waiting for ${asking === viewer.login ? "you" : asking}`,
            // Since it asked, whatever its session has done meanwhile.
            at: a.resting?.since ?? head.state.at,
          },
  };
}

/**
 * When it reads what's written to it now, or what that waits for: said by its box, before anyone expects an
 * answer, in the words a list's box has (spoke-words.ts whenRead). Null where the page doesn't know, or says
 * why it isn't working beside it.
 */
export function waitsFor(
  h: Pick<
    AgentHead,
    "halted" | "unavailable" | "short" | "state" | "stateKnown"
  >,
): string | null {
  if (h.halted) return `${h.short} reads it when it's started again.`;
  if (h.unavailable) return `${h.short} isn't available now, so it waits.`;
  if (h.state.state === "exhausted")
    return `${h.short} reads it once it's funded.`;
  if (h.state.unheard !== undefined)
    return `${h.short} isn't getting messages now, so it waits.`;
  if (!h.stateKnown || h.state.why !== null) return null;
  if (h.state.state === "running")
    return `${h.short} reads this after the step it's on.`;
  if (h.state.state === "starting")
    return `${h.short} is waking. It reads this as it starts.`;
  return h.state.state === "done"
    ? `${h.short} is done for now. This brings it back.`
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
